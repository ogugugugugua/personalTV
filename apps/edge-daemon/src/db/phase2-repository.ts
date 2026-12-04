import type Database from 'better-sqlite3';
import {
  AdminConfigSchema,
  CampaignDraftInputSchema,
  createDefaultAdminConfig,
  InboxSubmissionInputSchema,
  InboxUpdateInputSchema,
  type AdminConfig,
  type CampaignDraftInput,
  type CampaignEpisodeRecord,
  type CampaignPreflightEpisodeResult,
  type CampaignPreflightResult,
  type CampaignPreflightWindowConflict,
  type CampaignRevisionRecord,
  type CampaignState,
  type ConfigDiffEntry,
  type InboxRecord,
  type InboxStatus,
  type InboxSubmissionInput,
  type InboxUpdateInput,
  type LicenseState,
  type NightId,
} from '@laodou/contracts';
import {
  computeCampaignPrimaryEndNightId,
  parseNightIdToEpochDay,
  resolveCampaignNightView,
  type CampaignNightView,
  type ShelfQuota,
} from '@laodou/domain';

export class Phase2ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Phase2ValidationError';
  }
}

export class Phase2NotFoundError extends Phase2ValidationError {
  constructor(message: string) {
    super(message);
    this.name = 'Phase2NotFoundError';
  }
}

export class Phase2ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Phase2ConflictError';
  }
}

export interface PublishedCampaignScheduleEntry {
  campaign: CampaignRevisionRecord;
  view: CampaignNightView;
}

export interface PublishedCampaignsScheduleSummary {
  currentNightId: NightId;
  currentLocalMinutes: number;
  shelfQuota: ShelfQuota;
  activeCampaign: PublishedCampaignScheduleEntry | null;
  publishedCampaigns: PublishedCampaignScheduleEntry[];
}

const INBOX_COLUMNS = `submission_id, raw_url, user_note, user_voice_path, sender_label,
  target_campaign_draft_id, status, item_id, pinned, received_at_ms, updated_at_ms`;

const CONFIG_REVISION_COLUMNS = `revision, config_json, diff_summary_json, applied_at_ms,
  is_active, rollback_from_revision`;

const CAMPAIGN_REVISION_COLUMNS = `campaign_id, revision, state, title, first_night_id,
  edit_version, published_at_ms, created_at_ms`;

const CAMPAIGN_EPISODE_COLUMNS = `campaign_id, revision, episode_no, item_id, expected_content_hash,
  short_title, question_text, evidence_json, recap_json`;

export interface ConfigRevisionRecord {
  revision: number;
  config: AdminConfig;
  diffSummary: ConfigDiffEntry[];
  appliedAtMs: number;
  isActive: boolean;
  rollbackFromRevision: number | null;
}

export interface InboxSubmitResult {
  deduplicated: boolean;
  record: InboxRecord;
}

interface RawInboxRow {
  submission_id: string;
  raw_url: string;
  user_note: string | null;
  user_voice_path: string | null;
  sender_label: string;
  target_campaign_draft_id: string | null;
  status: InboxStatus;
  item_id: string | null;
  pinned: number;
  received_at_ms: number;
  updated_at_ms: number;
}

interface RawConfigRow {
  revision: number;
  config_json: string;
  diff_summary_json: string;
  applied_at_ms: number;
  is_active: number;
  rollback_from_revision: number | null;
}

interface RawCampaignRow {
  campaign_id: string;
  revision: number;
  state: CampaignState;
  title: string;
  first_night_id: string;
  edit_version: number;
  published_at_ms: number | null;
  created_at_ms: number;
}

interface RawCampaignEpisodeRow {
  campaign_id: string;
  revision: number;
  episode_no: number;
  item_id: string | null;
  expected_content_hash: string;
  short_title: string;
  question_text: string;
  evidence_json: string;
  recap_json: string | null;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/** Flatten object leaves for deterministic field-level config Diff previews. */
export function computeConfigDiff(
  oldVal: unknown,
  newVal: unknown,
  prefix = '',
  out: ConfigDiffEntry[] = [],
): ConfigDiffEntry[] {
  if (isPlainRecord(oldVal) && isPlainRecord(newVal)) {
    const keys = new Set([...Object.keys(oldVal), ...Object.keys(newVal)]);
    for (const key of [...keys].sort()) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      computeConfigDiff(oldVal[key], newVal[key], nextPrefix, out);
    }
    return out;
  }

  if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
    out.push({
      path: prefix || '<root>',
      oldValue: oldVal,
      newValue: newVal,
    });
  }
  return out;
}

function mapInboxRow(row: RawInboxRow): InboxRecord {
  return {
    submissionId: row.submission_id,
    rawUrl: row.raw_url,
    userNote: row.user_note,
    userVoicePath: row.user_voice_path,
    senderLabel: row.sender_label,
    targetCampaignDraftId: row.target_campaign_draft_id,
    status: row.status,
    itemId: row.item_id,
    pinned: row.pinned === 1,
    receivedAtMs: row.received_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function mapConfigRow(row: RawConfigRow): ConfigRevisionRecord {
  return {
    revision: row.revision,
    config: JSON.parse(row.config_json) as AdminConfig,
    diffSummary: JSON.parse(row.diff_summary_json) as ConfigDiffEntry[],
    appliedAtMs: row.applied_at_ms,
    isActive: row.is_active === 1,
    rollbackFromRevision: row.rollback_from_revision,
  };
}

function mapEpisodeRow(row: RawCampaignEpisodeRow): CampaignEpisodeRecord {
  const parsedEvidence = JSON.parse(row.evidence_json) as unknown;
  const parsedRecap = row.recap_json !== null ? (JSON.parse(row.recap_json) as unknown) : null;
  return {
    campaignId: row.campaign_id,
    revision: row.revision,
    episodeNo: row.episode_no,
    itemId: row.item_id,
    expectedContentHash: row.expected_content_hash,
    shortTitle: row.short_title,
    questionText: row.question_text,
    evidence: Array.isArray(parsedEvidence) ? (parsedEvidence as string[]) : [],
    recapText: typeof parsedRecap === 'string' ? parsedRecap : null,
  };
}

/**
 * Persistence coordinator for Phase 2 tables added in Migration 002:
 * `inbox`, `config_revisions`, `campaign_revisions`, and `campaign_episodes`.
 * Enforces Scheme A anti-surveillance (zero per-campaign/episode view stats).
 */
export class Phase2Repository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  /** Idempotently ingest a submission using `submissionId`; conflicts if reused with different payload. */
  submitInbox(input: InboxSubmissionInput, nowMs: number): InboxSubmitResult {
    const parsed = InboxSubmissionInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new Phase2ValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
      );
    }
    const valid = parsed.data;
    const normNote = valid.userNote ?? null;
    const normVoice = valid.userVoicePath ?? null;
    const normDraftId = valid.targetCampaignDraftId ?? null;
    const normPinned = valid.pinned === true ? 1 : 0;

    const tx = this.db.transaction((): InboxSubmitResult => {
      const existing = this.db
        .prepare(`SELECT ${INBOX_COLUMNS} FROM inbox WHERE submission_id = ?`)
        .get(valid.submissionId) as RawInboxRow | undefined;

      if (existing) {
        const samePayload =
          existing.raw_url === valid.rawUrl &&
          existing.sender_label === valid.senderLabel &&
          existing.user_note === normNote &&
          existing.user_voice_path === normVoice &&
          existing.target_campaign_draft_id === normDraftId &&
          existing.pinned === normPinned;

        if (!samePayload) {
          throw new Phase2ConflictError(
            `submissionId "${valid.submissionId}" already exists with conflicting payload`,
          );
        }
        return {
          deduplicated: true,
          record: mapInboxRow(existing),
        };
      }

      this.db
        .prepare(
          `INSERT INTO inbox (
             submission_id, raw_url, user_note, user_voice_path, sender_label,
             target_campaign_draft_id, status, item_id, pinned, received_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, 'received', NULL, ?, ?, ?)`,
        )
        .run(
          valid.submissionId,
          valid.rawUrl,
          normNote,
          normVoice,
          valid.senderLabel,
          normDraftId,
          normPinned,
          nowMs,
          nowMs,
        );

      const inserted = this.db
        .prepare(`SELECT ${INBOX_COLUMNS} FROM inbox WHERE submission_id = ?`)
        .get(valid.submissionId) as RawInboxRow;
      return {
        deduplicated: false,
        record: mapInboxRow(inserted),
      };
    });

    return tx.immediate();
  }

  getInboxItem(submissionId: string): InboxRecord | null {
    const row = this.db
      .prepare(`SELECT ${INBOX_COLUMNS} FROM inbox WHERE submission_id = ?`)
      .get(submissionId) as RawInboxRow | undefined;
    return row ? mapInboxRow(row) : null;
  }

  listInbox(options?: { status?: InboxStatus; limit?: number }): InboxRecord[] {
    const rawLimit = options?.limit ?? 100;
    const clampedLimit = Math.max(1, Math.min(200, Math.floor(rawLimit)));

    if (options?.status !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT ${INBOX_COLUMNS}
           FROM inbox
           WHERE status = ?
           ORDER BY pinned DESC, received_at_ms DESC, submission_id ASC
           LIMIT ?`,
        )
        .all(options.status, clampedLimit) as RawInboxRow[];
      return rows.map(mapInboxRow);
    }

    const rows = this.db
      .prepare(
        `SELECT ${INBOX_COLUMNS}
         FROM inbox
         ORDER BY pinned DESC, received_at_ms DESC, submission_id ASC
         LIMIT ?`,
      )
      .all(clampedLimit) as RawInboxRow[];
    return rows.map(mapInboxRow);
  }

  updateInboxItem(submissionId: string, patchInput: InboxUpdateInput, nowMs: number): InboxRecord {
    const parsed = InboxUpdateInputSchema.safeParse(patchInput);
    if (!parsed.success) {
      throw new Phase2ValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
      );
    }
    const patch = parsed.data;

    const tx = this.db.transaction((): InboxRecord => {
      const existing = this.db
        .prepare(`SELECT ${INBOX_COLUMNS} FROM inbox WHERE submission_id = ?`)
        .get(submissionId) as RawInboxRow | undefined;
      if (!existing) {
        throw new Phase2NotFoundError(`Unknown inbox submissionId "${submissionId}"`);
      }

      if (typeof patch.itemId === 'string') {
        const itemExists = this.db
          .prepare('SELECT 1 FROM items WHERE item_id = ?')
          .get(patch.itemId);
        if (!itemExists) {
          throw new Phase2ValidationError(`Unknown itemId "${patch.itemId}"`);
        }
      }

      const nextStatus = patch.status ?? existing.status;
      const nextItemId = patch.itemId !== undefined ? patch.itemId : existing.item_id;
      const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;

      this.db
        .prepare(
          `UPDATE inbox
           SET status = ?, item_id = ?, pinned = ?, updated_at_ms = ?
           WHERE submission_id = ?`,
        )
        .run(nextStatus, nextItemId, nextPinned, nowMs, submissionId);

      const updated = this.db
        .prepare(`SELECT ${INBOX_COLUMNS} FROM inbox WHERE submission_id = ?`)
        .get(submissionId) as RawInboxRow;
      return mapInboxRow(updated);
    });

    return tx.immediate();
  }

  linkInboxToItem(submissionId: string, itemId: string, status: InboxStatus, nowMs: number): InboxRecord {
    return this.updateInboxItem(submissionId, { itemId, status }, nowMs);
  }

  /** Return active config revision, lazily initializing revision 1 with defaults on first read. */
  getActiveConfig(nowMs = Date.now()): ConfigRevisionRecord {
    const existing = this.db
      .prepare(`SELECT ${CONFIG_REVISION_COLUMNS} FROM config_revisions WHERE is_active = 1 LIMIT 1`)
      .get() as RawConfigRow | undefined;
    if (existing) {
      return mapConfigRow(existing);
    }

    const tx = this.db.transaction((): ConfigRevisionRecord => {
      const recheck = this.db
        .prepare(`SELECT ${CONFIG_REVISION_COLUMNS} FROM config_revisions WHERE is_active = 1 LIMIT 1`)
        .get() as RawConfigRow | undefined;
      if (recheck) {
        return mapConfigRow(recheck);
      }
      const defCfg = createDefaultAdminConfig();
      const res = this.db
        .prepare(
          `INSERT INTO config_revisions (
             config_json, diff_summary_json, applied_at_ms, is_active, rollback_from_revision
           ) VALUES (?, '[]', ?, 1, NULL)`,
        )
        .run(JSON.stringify(defCfg), nowMs);
      const inserted = this.db
        .prepare(`SELECT ${CONFIG_REVISION_COLUMNS} FROM config_revisions WHERE revision = ?`)
        .get(res.lastInsertRowid) as RawConfigRow;
      return mapConfigRow(inserted);
    });

    return tx.immediate();
  }

  listConfigRevisions(limit = 20): ConfigRevisionRecord[] {
    const clampedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${CONFIG_REVISION_COLUMNS}
         FROM config_revisions
         ORDER BY revision DESC
         LIMIT ?`,
      )
      .all(clampedLimit) as RawConfigRow[];
    return rows.map(mapConfigRow);
  }

  publishConfigRevision(
    nextConfigInput: AdminConfig,
    expectedRevision: number,
    nowMs: number,
  ): ConfigRevisionRecord {
    const parsed = AdminConfigSchema.safeParse(nextConfigInput);
    if (!parsed.success) {
      throw new Phase2ValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
      );
    }
    const nextConfig = parsed.data;

    const tx = this.db.transaction((): ConfigRevisionRecord => {
      const current = this.getActiveConfig(nowMs);
      if (current.revision !== expectedRevision) {
        throw new Phase2ConflictError(
          `Stale config revision: expected ${expectedRevision}, active is ${current.revision}`,
        );
      }

      const diff = computeConfigDiff(current.config, nextConfig);
      this.db.prepare('UPDATE config_revisions SET is_active = 0 WHERE is_active = 1').run();
      const res = this.db
        .prepare(
          `INSERT INTO config_revisions (
             config_json, diff_summary_json, applied_at_ms, is_active, rollback_from_revision
           ) VALUES (?, ?, ?, 1, NULL)`,
        )
        .run(JSON.stringify(nextConfig), JSON.stringify(diff), nowMs);

      const inserted = this.db
        .prepare(`SELECT ${CONFIG_REVISION_COLUMNS} FROM config_revisions WHERE revision = ?`)
        .get(res.lastInsertRowid) as RawConfigRow;
      return mapConfigRow(inserted);
    });

    return tx.immediate();
  }

  rollbackConfigRevision(
    targetRevision: number,
    expectedRevision: number,
    nowMs: number,
  ): ConfigRevisionRecord {
    const tx = this.db.transaction((): ConfigRevisionRecord => {
      const current = this.getActiveConfig(nowMs);
      if (current.revision !== expectedRevision) {
        throw new Phase2ConflictError(
          `Stale config revision on rollback: expected ${expectedRevision}, active is ${current.revision}`,
        );
      }

      const targetRow = this.db
        .prepare(`SELECT ${CONFIG_REVISION_COLUMNS} FROM config_revisions WHERE revision = ?`)
        .get(targetRevision) as RawConfigRow | undefined;
      if (!targetRow) {
        throw new Phase2NotFoundError(`Target config revision ${targetRevision} does not exist`);
      }

      const targetParsed = AdminConfigSchema.parse(JSON.parse(targetRow.config_json));
      const diff = computeConfigDiff(current.config, targetParsed);
      this.db.prepare('UPDATE config_revisions SET is_active = 0 WHERE is_active = 1').run();
      const res = this.db
        .prepare(
          `INSERT INTO config_revisions (
             config_json, diff_summary_json, applied_at_ms, is_active, rollback_from_revision
           ) VALUES (?, ?, ?, 1, ?)`,
        )
        .run(JSON.stringify(targetParsed), JSON.stringify(diff), nowMs, targetRevision);

      const inserted = this.db
        .prepare(`SELECT ${CONFIG_REVISION_COLUMNS} FROM config_revisions WHERE revision = ?`)
        .get(res.lastInsertRowid) as RawConfigRow;
      return mapConfigRow(inserted);
    });

    return tx.immediate();
  }

  private loadCampaignRevisionRow(
    campaignId: string,
    revision: number,
  ): CampaignRevisionRecord | null {
    const revRow = this.db
      .prepare(
        `SELECT ${CAMPAIGN_REVISION_COLUMNS}
         FROM campaign_revisions
         WHERE campaign_id = ? AND revision = ?`,
      )
      .get(campaignId, revision) as RawCampaignRow | undefined;
    if (!revRow) return null;

    const epRows = this.db
      .prepare(
        `SELECT ${CAMPAIGN_EPISODE_COLUMNS}
         FROM campaign_episodes
         WHERE campaign_id = ? AND revision = ?
         ORDER BY episode_no ASC`,
      )
      .all(campaignId, revision) as RawCampaignEpisodeRow[];

    return {
      campaignId: revRow.campaign_id,
      revision: revRow.revision,
      state: revRow.state,
      title: revRow.title,
      firstNightId: revRow.first_night_id,
      editVersion: revRow.edit_version,
      publishedAtMs: revRow.published_at_ms,
      createdAtMs: revRow.created_at_ms,
      episodes: epRows.map(mapEpisodeRow),
    };
  }

  /**
   * Create a new campaign draft revision or update an existing `draft` revision
   * with strict `edit_version` optimistic locking.
   */
  saveCampaignDraft(input: CampaignDraftInput, nowMs: number): CampaignRevisionRecord {
    const parsed = CampaignDraftInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new Phase2ValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
      );
    }
    const valid = parsed.data;
    try {
      parseNightIdToEpochDay(valid.firstNightId);
    } catch (err) {
      throw new Phase2ValidationError(
        err instanceof Error ? err.message : `Invalid firstNightId "${valid.firstNightId}"`,
      );
    }

    const tx = this.db.transaction((): CampaignRevisionRecord => {
      let targetRevision = valid.revision;
      let nextEditVersion = 1;

      if (targetRevision === undefined) {
        if (valid.expectedEditVersion !== undefined && valid.expectedEditVersion !== 0) {
          throw new Phase2ConflictError(
            `expectedEditVersion must be 0 or omitted when creating a new campaign revision`,
          );
        }
        const maxRow = this.db
          .prepare('SELECT MAX(revision) AS max_rev FROM campaign_revisions WHERE campaign_id = ?')
          .get(valid.campaignId) as { max_rev: number | null };
        targetRevision = (maxRow.max_rev ?? 0) + 1;

        this.db
          .prepare(
            `INSERT INTO campaign_revisions (
               campaign_id, revision, state, title, first_night_id, edit_version, published_at_ms, created_at_ms
             ) VALUES (?, ?, 'draft', ?, ?, 1, NULL, ?)`,
          )
          .run(valid.campaignId, targetRevision, valid.title, valid.firstNightId, nowMs);
      } else {
        const existing = this.db
          .prepare(
            `SELECT ${CAMPAIGN_REVISION_COLUMNS}
             FROM campaign_revisions
             WHERE campaign_id = ? AND revision = ?`,
          )
          .get(valid.campaignId, targetRevision) as RawCampaignRow | undefined;
        if (!existing) {
          throw new Phase2NotFoundError(
            `Campaign (${valid.campaignId}, revision=${targetRevision}) does not exist`,
          );
        }
        if (existing.state !== 'draft') {
          throw new Phase2ConflictError(
            `Cannot edit non-draft campaign revision (${valid.campaignId}, rev=${targetRevision}, state=${existing.state}); create a new revision instead`,
          );
        }
        if (existing.edit_version !== valid.expectedEditVersion) {
          throw new Phase2ConflictError(
            `Stale editVersion on campaign (${valid.campaignId}, rev=${targetRevision}): expected ${String(valid.expectedEditVersion)}, actual ${existing.edit_version}`,
          );
        }

        nextEditVersion = existing.edit_version + 1;
        this.db
          .prepare(
            `UPDATE campaign_revisions
             SET title = ?, first_night_id = ?, edit_version = ?
             WHERE campaign_id = ? AND revision = ?`,
          )
          .run(valid.title, valid.firstNightId, nextEditVersion, valid.campaignId, targetRevision);

        this.db
          .prepare('DELETE FROM campaign_episodes WHERE campaign_id = ? AND revision = ?')
          .run(valid.campaignId, targetRevision);
      }

      const itemCheckStmt = this.db.prepare('SELECT 1 FROM items WHERE item_id = ?');
      const insertEp = this.db.prepare(
        `INSERT INTO campaign_episodes (
           campaign_id, revision, episode_no, item_id, expected_content_hash,
           short_title, question_text, evidence_json, recap_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const ep of valid.episodes) {
        if (!itemCheckStmt.get(ep.itemId)) {
          throw new Phase2ValidationError(
            `Episode ${ep.episodeNo} references unknown itemId "${ep.itemId}"`,
          );
        }
        insertEp.run(
          valid.campaignId,
          targetRevision,
          ep.episodeNo,
          ep.itemId,
          ep.expectedContentHash,
          ep.shortTitle,
          ep.questionText,
          JSON.stringify(ep.evidence),
          ep.recapText !== undefined && ep.recapText !== null ? JSON.stringify(ep.recapText) : null,
        );
      }

      return this.loadCampaignRevisionRow(valid.campaignId, targetRevision)!;
    });

    return tx.immediate();
  }

  /**
   * Publish a `draft` campaign revision atomically:
   * 1. Enforces `edit_version` optimistic lock.
   * 2. Verifies 3–5 continuous episodes, every item exists + ready + `offline_authorized` + SHA-256 match.
   * 3. Rejects primary-shelf date window overlap against any OTHER published campaign.
   * 4. Marks prior published revision of the same `campaignId` as `'superseded'` and publishes this revision.
   */
  publishCampaignRevision(
    campaignId: string,
    revision: number,
    expectedEditVersion: number,
    nowMs: number,
  ): CampaignRevisionRecord {
    const tx = this.db.transaction((): CampaignRevisionRecord => {
      const current = this.loadCampaignRevisionRow(campaignId, revision);
      if (!current) {
        throw new Phase2NotFoundError(`Campaign (${campaignId}, rev=${revision}) not found`);
      }
      if (current.state !== 'draft') {
        throw new Phase2ConflictError(
          `Only draft revisions can be published (current state: ${current.state})`,
        );
      }
      if (current.editVersion !== expectedEditVersion) {
        throw new Phase2ConflictError(
          `Stale editVersion on publish: expected ${expectedEditVersion}, actual ${current.editVersion}`,
        );
      }

      if (current.episodes.length < 3 || current.episodes.length > 5) {
        throw new Phase2ValidationError(
          `Campaign must contain 3 to 5 episodes, got ${current.episodes.length}`,
        );
      }

      const itemQuery = this.db.prepare(
        `SELECT i.item_id, i.asset_sha256, i.ready_state, s.license_state
         FROM items i
         JOIN sources s ON s.source_key = i.source_key
         WHERE i.item_id = ?`,
      );
      for (let i = 0; i < current.episodes.length; i += 1) {
        const ep = current.episodes[i]!;
        if (ep.episodeNo !== i + 1 || ep.itemId === null) {
          throw new Phase2ValidationError(
            `Campaign episode ${i + 1} is missing or non-continuous (itemId=${String(ep.itemId)})`,
          );
        }
        const row = itemQuery.get(ep.itemId) as
          | { item_id: string; asset_sha256: string; ready_state: string; license_state: LicenseState }
          | undefined;
        if (!row) {
          throw new Phase2ValidationError(
            `Episode ${ep.episodeNo} references missing item "${ep.itemId}"`,
          );
        }
        if (row.ready_state !== 'ready' || row.license_state !== 'offline_authorized') {
          throw new Phase2ValidationError(
            `Episode ${ep.episodeNo} item "${ep.itemId}" is not ready/offline_authorized`,
          );
        }
        if (row.asset_sha256 !== ep.expectedContentHash) {
          throw new Phase2ValidationError(
            `Episode ${ep.episodeNo} expectedContentHash mismatch for "${ep.itemId}"`,
          );
        }
      }

      const thisStart = parseNightIdToEpochDay(current.firstNightId);
      const thisEnd = parseNightIdToEpochDay(
        computeCampaignPrimaryEndNightId(current.firstNightId, current.episodes.length),
      );

      const otherPublished = this.db
        .prepare(
          `SELECT r.campaign_id, r.revision, r.first_night_id, COUNT(e.episode_no) AS ep_count
           FROM campaign_revisions r
           JOIN campaign_episodes e ON e.campaign_id = r.campaign_id AND e.revision = r.revision
           WHERE r.state = 'published' AND r.campaign_id != ?
           GROUP BY r.campaign_id, r.revision`,
        )
        .all(campaignId) as Array<{
        campaign_id: string;
        revision: number;
        first_night_id: string;
        ep_count: number;
      }>;

      for (const other of otherPublished) {
        const otherStart = parseNightIdToEpochDay(other.first_night_id);
        const otherEnd = parseNightIdToEpochDay(
          computeCampaignPrimaryEndNightId(other.first_night_id, other.ep_count),
        );
        const disjoint = otherEnd < thisStart || otherStart > thisEnd;
        if (!disjoint) {
          throw new Phase2ConflictError(
            `Primary shelf window overlaps published campaign "${other.campaign_id}" (${other.first_night_id})`,
          );
        }
      }

      this.db
        .prepare(
          `UPDATE campaign_revisions
           SET state = 'superseded'
           WHERE campaign_id = ? AND state = 'published'`,
        )
        .run(campaignId);

      this.db
        .prepare(
          `UPDATE campaign_revisions
           SET state = 'published', published_at_ms = ?, edit_version = edit_version + 1
           WHERE campaign_id = ? AND revision = ?`,
        )
        .run(nowMs, campaignId, revision);

      return this.loadCampaignRevisionRow(campaignId, revision)!;
    });

    return tx.immediate();
  }

  withdrawCampaignRevision(
    campaignId: string,
    revision: number,
    expectedEditVersion: number,
  ): CampaignRevisionRecord {
    const tx = this.db.transaction((): CampaignRevisionRecord => {
      const existing = this.db
        .prepare(
          `SELECT ${CAMPAIGN_REVISION_COLUMNS}
           FROM campaign_revisions
           WHERE campaign_id = ? AND revision = ?`,
        )
        .get(campaignId, revision) as RawCampaignRow | undefined;
      if (!existing) {
        throw new Phase2NotFoundError(`Campaign (${campaignId}, rev=${revision}) not found`);
      }
      if (existing.state !== 'draft' && existing.state !== 'published') {
        throw new Phase2ConflictError(`Cannot withdraw campaign in state "${existing.state}"`);
      }
      if (existing.edit_version !== expectedEditVersion) {
        throw new Phase2ConflictError(
          `Stale editVersion on withdraw: expected ${expectedEditVersion}, actual ${existing.edit_version}`,
        );
      }

      this.db
        .prepare(
          `UPDATE campaign_revisions
           SET state = 'withdrawn', edit_version = edit_version + 1
           WHERE campaign_id = ? AND revision = ?`,
        )
        .run(campaignId, revision);

      return this.loadCampaignRevisionRow(campaignId, revision)!;
    });

    return tx.immediate();
  }

  getCampaignRevision(campaignId: string, revision: number): CampaignRevisionRecord | null {
    return this.loadCampaignRevisionRow(campaignId, revision);
  }

  /** Scheme A anti-surveillance campaign listing: zero view/click counters exposed. */
  listCampaigns(options?: { state?: CampaignState }): CampaignRevisionRecord[] {
    const rows =
      options?.state !== undefined
        ? (this.db
            .prepare(
              `SELECT campaign_id, revision
               FROM campaign_revisions
               WHERE state = ?
               ORDER BY created_at_ms DESC, revision DESC`,
            )
            .all(options.state) as Array<{ campaign_id: string; revision: number }>)
        : (this.db
            .prepare(
              `SELECT campaign_id, revision
               FROM campaign_revisions
               ORDER BY created_at_ms DESC, revision DESC`,
            )
            .all() as Array<{ campaign_id: string; revision: number }>);

    return rows
      .map((r) => this.loadCampaignRevisionRow(r.campaign_id, r.revision))
      .filter((r): r is CampaignRevisionRecord => r !== null);
  }

  resolveCampaignPlayability(campaign: CampaignRevisionRecord) {
    const itemStmt = this.db.prepare(
      `SELECT i.asset_sha256, i.ready_state, s.license_state
       FROM items i
       JOIN sources s ON s.source_key = i.source_key
       WHERE i.item_id = ?`,
    );

    return campaign.episodes.map((ep) => {
      let playable = false;
      if (ep.itemId !== null) {
        const row = itemStmt.get(ep.itemId) as
          | { asset_sha256: string; ready_state: string; license_state: LicenseState }
          | undefined;
        playable =
          row !== undefined &&
          row.ready_state === 'ready' &&
          row.license_state === 'offline_authorized' &&
          row.asset_sha256 === ep.expectedContentHash;
      }
      return {
        episodeNo: ep.episodeNo,
        itemId: ep.itemId,
        shortTitle: ep.shortTitle,
        questionText: ep.questionText,
        playable,
      };
    });
  }

  getCampaignScheduleView(
    campaignId: string,
    revision: number,
    clock: { nightId: NightId; localMinutes: number },
  ): CampaignNightView | null {
    const campaign = this.loadCampaignRevisionRow(campaignId, revision);
    if (!campaign) return null;
    return resolveCampaignNightView({
      campaignState: campaign.state,
      firstNightId: campaign.firstNightId,
      episodes: this.resolveCampaignPlayability(campaign),
      currentNightId: clock.nightId,
      currentLocalMinutes: clock.localMinutes,
    });
  }

  getPublishedCampaignsSchedule(clock: {
    nightId: NightId;
    localMinutes: number;
  }): PublishedCampaignsScheduleSummary {
    const publishedRows = this.db
      .prepare(
        `SELECT campaign_id, revision
         FROM campaign_revisions
         WHERE state = 'published'
         ORDER BY first_night_id DESC, revision DESC`,
      )
      .all() as Array<{ campaign_id: string; revision: number }>;

    const publishedCampaigns: PublishedCampaignScheduleEntry[] = [];
    for (const row of publishedRows) {
      const campaign = this.loadCampaignRevisionRow(row.campaign_id, row.revision);
      if (!campaign) continue;
      const view = resolveCampaignNightView({
        campaignState: campaign.state,
        firstNightId: campaign.firstNightId,
        episodes: this.resolveCampaignPlayability(campaign),
        currentNightId: clock.nightId,
        currentLocalMinutes: clock.localMinutes,
      });
      publishedCampaigns.push({ campaign, view });
    }

    const activePrimary = publishedCampaigns.find(
      (entry) => entry.view.isActive && !entry.view.inCatchUpWindow,
    );
    const activeCatchUp = publishedCampaigns.find(
      (entry) => entry.view.isActive && entry.view.inCatchUpWindow,
    );
    const activeCampaign = activePrimary ?? activeCatchUp ?? null;

    return {
      currentNightId: clock.nightId,
      currentLocalMinutes: clock.localMinutes,
      shelfQuota: activeCampaign
        ? activeCampaign.view.shelfQuota
        : {
            familiarSlots: 3,
            bridgeSlots: 2,
            noveltySlots: 1,
            campaignSlots: 0,
          },
      activeCampaign,
      publishedCampaigns,
    };
  }

  /** Inspect campaign readiness without mutating state: episodes, hashes, licenses, and window conflicts. */
  preflightCampaignRevision(campaignId: string, revision: number): CampaignPreflightResult | null {
    const campaign = this.loadCampaignRevisionRow(campaignId, revision);
    if (!campaign) return null;

    const issues: string[] = [];
    if (campaign.state !== 'draft') {
      issues.push(`Only draft revisions can be published (current state: ${campaign.state})`);
    }
    if (campaign.episodes.length < 3 || campaign.episodes.length > 5) {
      issues.push(`Campaign must contain 3 to 5 episodes, got ${campaign.episodes.length}`);
    }

    const itemStmt = this.db.prepare(
      `SELECT i.item_id, i.asset_sha256, i.ready_state, s.license_state
       FROM items i
       JOIN sources s ON s.source_key = i.source_key
       WHERE i.item_id = ?`,
    );

    const episodeResults: CampaignPreflightEpisodeResult[] = campaign.episodes.map((ep, idx) => {
      const epIssues: string[] = [];
      if (ep.episodeNo !== idx + 1) {
        epIssues.push(`Expected continuous episode number ${idx + 1}, got ${ep.episodeNo}`);
      }
      if (ep.itemId === null) {
        epIssues.push(`Episode ${ep.episodeNo} has no linked item (deleted or unassigned)`);
      } else {
        const row = itemStmt.get(ep.itemId) as
          | { item_id: string; asset_sha256: string; ready_state: string; license_state: LicenseState }
          | undefined;
        if (!row) {
          epIssues.push(`Referenced item "${ep.itemId}" does not exist`);
        } else {
          if (row.ready_state !== 'ready') {
            epIssues.push(`Item "${ep.itemId}" ready_state is "${row.ready_state}", expected "ready"`);
          }
          if (row.license_state !== 'offline_authorized') {
            epIssues.push(
              `Item "${ep.itemId}" license_state is "${row.license_state}", expected "offline_authorized"`,
            );
          }
          if (row.asset_sha256 !== ep.expectedContentHash) {
            epIssues.push(
              `Item "${ep.itemId}" SHA-256 mismatch (expected ${ep.expectedContentHash}, actual ${row.asset_sha256})`,
            );
          }
        }
      }
      issues.push(...epIssues);
      return {
        episodeNo: ep.episodeNo,
        itemId: ep.itemId,
        expectedContentHash: ep.expectedContentHash,
        ready: epIssues.length === 0,
        issues: epIssues,
      };
    });

    const windowConflicts: CampaignPreflightWindowConflict[] = [];
    if (campaign.episodes.length > 0) {
      const thisStart = parseNightIdToEpochDay(campaign.firstNightId);
      const thisEnd = parseNightIdToEpochDay(
        computeCampaignPrimaryEndNightId(campaign.firstNightId, campaign.episodes.length),
      );
      const otherPublished = this.db
        .prepare(
          `SELECT r.campaign_id, r.revision, r.title, r.first_night_id, COUNT(e.episode_no) AS ep_count
           FROM campaign_revisions r
           JOIN campaign_episodes e ON e.campaign_id = r.campaign_id AND e.revision = r.revision
           WHERE r.state = 'published' AND r.campaign_id != ?
           GROUP BY r.campaign_id, r.revision`,
        )
        .all(campaignId) as Array<{
        campaign_id: string;
        revision: number;
        title: string;
        first_night_id: string;
        ep_count: number;
      }>;

      for (const other of otherPublished) {
        const otherPrimaryEnd = computeCampaignPrimaryEndNightId(
          other.first_night_id,
          other.ep_count,
        );
        const otherStart = parseNightIdToEpochDay(other.first_night_id);
        const otherEnd = parseNightIdToEpochDay(otherPrimaryEnd);
        const disjoint = otherEnd < thisStart || otherStart > thisEnd;
        if (!disjoint) {
          windowConflicts.push({
            campaignId: other.campaign_id,
            revision: other.revision,
            title: other.title,
            firstNightId: other.first_night_id,
            primaryEndNightId: otherPrimaryEnd,
          });
          issues.push(
            `Primary shelf window overlaps published campaign "${other.campaign_id}" (${other.first_night_id}..${otherPrimaryEnd})`,
          );
        }
      }
    }

    return {
      campaignId: campaign.campaignId,
      revision: campaign.revision,
      state: campaign.state,
      editVersion: campaign.editVersion,
      readyToPublish: issues.length === 0,
      issues,
      episodes: episodeResults,
      windowConflicts,
    };
  }
}
