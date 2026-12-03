import type Database from 'better-sqlite3';
import type {
  CatalogItemSnapshot,
  ContinueWatchingEntry,
  CurrentPlaybackSnapshot,
  LicenseState,
  PlayIntent,
  ReportObservation,
  RpcErrorCode,
  StartMode,
} from '@laodou/contracts';
import { computeNightId } from '@laodou/domain';

export interface SourceRecord {
  sourceKey: string;
  displayName: string;
  licenseState: LicenseState;
  permissionNote: string;
  createdAtMs: number;
}

export interface AppStateRow {
  currentPlaybackId: string | null;
  currentItemId: string | null;
  playIntent: PlayIntent;
  manualOwnership: boolean;
  resumePositionMs: number;
  lastSuccessfulPlayMs: number | null;
  updatedAtMs: number;
}

export interface SelectTxResult {
  ok: true;
  playbackId: string;
  daemonEpoch: string;
  revision: number;
  deduplicated: boolean;
}

export interface SelectTxError {
  ok: false;
  code: RpcErrorCode;
  message: string;
}

export interface ReportTxResult {
  accepted: boolean;
  stalePlayback: boolean;
  revisionBumped: boolean;
  failedItemId?: string;
}

export interface BatchImportItemInput {
  itemId: string;
  sourceKey: string;
  externalKey: string;
  title: string;
  series: string | null;
  seriesOrder: number | null;
  assetSha256: string;
  bytes: number;
  durationMs: number;
  integratedLufs: number;
  truePeakDbtp: number;
}

export interface BatchImportCommitResult {
  insertedCount: number;
  deduplicatedCount: number;
}

export class ImportConflictError extends Error {
  readonly sourceKey: string;
  readonly externalKey: string;

  constructor(sourceKey: string, externalKey: string, reason: string) {
    super(`Import conflict for (${sourceKey}, ${externalKey}): ${reason}`);
    this.name = 'ImportConflictError';
    this.sourceKey = sourceKey;
    this.externalKey = externalKey;
  }
}

interface RawCatalogRow {
  item_id: string;
  source_key: string;
  external_key: string;
  title: string;
  series: string | null;
  series_order: number | null;
  asset_sha256: string;
  bytes: number;
  duration_ms: number;
  resume_position_ms: number | null;
}

interface RawContinueRow {
  item_id: string;
  title: string;
  series: string | null;
  asset_sha256: string;
  position_ms: number;
  duration_ms: number;
  updated_at_ms: number;
}

interface RawAppStateRow {
  current_playback_id: string | null;
  current_item_id: string | null;
  play_intent: PlayIntent;
  manual_ownership: number;
  resume_position_ms: number;
  last_successful_play_ms: number | null;
  updated_at_ms: number;
}

/**
 * SQLite persistence repository for Phase 1.
 * Every query uses explicit column lists (never SELECT *) so additive v2+ columns
 * remain backward compatible with v1 last-good binaries.
 */
export class EdgeRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  upsertSource(source: SourceRecord): void {
    this.db
      .prepare(
        `INSERT INTO sources (source_key, display_name, license_state, permission_note, created_at_ms)
         VALUES (@sourceKey, @displayName, @licenseState, @permissionNote, @createdAtMs)
         ON CONFLICT(source_key) DO UPDATE SET
           display_name = excluded.display_name,
           license_state = excluded.license_state,
           permission_note = excluded.permission_note`,
      )
      .run(source);
  }

  getSource(sourceKey: string): SourceRecord | null {
    const row = this.db
      .prepare(
        `SELECT source_key, display_name, license_state, permission_note, created_at_ms
         FROM sources
         WHERE source_key = ?`,
      )
      .get(sourceKey) as
      | {
          source_key: string;
          display_name: string;
          license_state: LicenseState;
          permission_note: string;
          created_at_ms: number;
        }
      | undefined;

    if (!row) return null;
    return {
      sourceKey: row.source_key,
      displayName: row.display_name,
      licenseState: row.license_state,
      permissionNote: row.permission_note,
      createdAtMs: row.created_at_ms,
    };
  }

  findExistingItemByExternalKey(
    sourceKey: string,
    externalKey: string,
  ): {
    itemId: string;
    assetSha256: string;
    bytes: number;
    durationMs: number;
  } | null {
    const row = this.db
      .prepare(
        `SELECT item_id, asset_sha256, bytes, duration_ms
         FROM items
         WHERE source_key = ? AND external_key = ?`,
      )
      .get(sourceKey, externalKey) as
      | {
          item_id: string;
          asset_sha256: string;
          bytes: number;
          duration_ms: number;
        }
      | undefined;

    if (!row) return null;
    return {
      itemId: row.item_id,
      assetSha256: row.asset_sha256,
      bytes: row.bytes,
      durationMs: row.duration_ms,
    };
  }

  listPlayableCatalog(): CatalogItemSnapshot[] {
    const rows = this.db
      .prepare(
        `SELECT
           i.item_id,
           i.source_key,
           i.external_key,
           i.title,
           i.series,
           i.series_order,
           i.asset_sha256,
           i.bytes,
           i.duration_ms,
           CASE
             WHEN p.asset_sha256 = i.asset_sha256 AND p.position_ms > 0
             THEN MIN(p.position_ms, i.duration_ms)
             ELSE 0
           END AS resume_position_ms
         FROM items i
         JOIN sources s ON s.source_key = i.source_key
         LEFT JOIN play_progress p ON p.item_id = i.item_id
         WHERE i.ready_state = 'ready'
           AND s.license_state = 'offline_authorized'
         ORDER BY
           COALESCE(i.series, '') ASC,
           COALESCE(i.series_order, 2147483647) ASC,
           i.imported_at_ms ASC,
           i.item_id ASC`,
      )
      .all() as RawCatalogRow[];

    return rows.map((row) => ({
      itemId: row.item_id,
      sourceKey: row.source_key,
      externalKey: row.external_key,
      title: row.title,
      series: row.series,
      seriesOrder: row.series_order,
      assetSha256: row.asset_sha256,
      bytes: row.bytes,
      durationMs: row.duration_ms,
      resumePositionMs: row.resume_position_ms ?? 0,
      readyState: 'ready',
    }));
  }

  getContinueWatching(): ContinueWatchingEntry | null {
    const row = this.db
      .prepare(
        `SELECT
           i.item_id,
           i.title,
           i.series,
           i.asset_sha256,
           MIN(p.position_ms, i.duration_ms) AS position_ms,
           i.duration_ms,
           p.updated_at_ms
         FROM play_progress p
         JOIN items i ON i.item_id = p.item_id
         JOIN sources s ON s.source_key = i.source_key
         WHERE i.ready_state = 'ready'
           AND s.license_state = 'offline_authorized'
           AND p.asset_sha256 = i.asset_sha256
           AND p.position_ms > 0
         ORDER BY p.updated_at_ms DESC, i.item_id ASC
         LIMIT 1`,
      )
      .get() as RawContinueRow | undefined;

    if (!row) return null;
    return {
      itemId: row.item_id,
      title: row.title,
      series: row.series,
      assetSha256: row.asset_sha256,
      positionMs: row.position_ms,
      durationMs: row.duration_ms,
      updatedAtMs: row.updated_at_ms,
    };
  }

  getAppState(): AppStateRow {
    const row = this.db
      .prepare(
        `SELECT
           current_playback_id,
           current_item_id,
           play_intent,
           manual_ownership,
           resume_position_ms,
           last_successful_play_ms,
           updated_at_ms
         FROM app_state
         WHERE singleton_id = 1`,
      )
      .get() as RawAppStateRow | undefined;

    if (!row) {
      throw new Error('Missing app_state singleton row (singleton_id = 1)');
    }

    return {
      currentPlaybackId: row.current_playback_id,
      currentItemId: row.current_item_id,
      playIntent: row.play_intent,
      manualOwnership: row.manual_ownership === 1,
      resumePositionMs: row.resume_position_ms,
      lastSuccessfulPlayMs: row.last_successful_play_ms,
      updatedAtMs: row.updated_at_ms,
    };
  }

  getCurrentPlaybackSnapshot(): CurrentPlaybackSnapshot | null {
    const row = this.db
      .prepare(
        `SELECT
           a.current_playback_id,
           a.current_item_id,
           a.play_intent,
           a.manual_ownership,
           a.resume_position_ms,
           i.asset_sha256,
           i.duration_ms
         FROM app_state a
         JOIN items i ON i.item_id = a.current_item_id
         JOIN sources s ON s.source_key = i.source_key
         WHERE a.singleton_id = 1
           AND a.current_playback_id IS NOT NULL
           AND a.play_intent != 'idle'
           AND i.ready_state = 'ready'
           AND s.license_state = 'offline_authorized'`,
      )
      .get() as
      | {
          current_playback_id: string;
          current_item_id: string;
          play_intent: PlayIntent;
          manual_ownership: number;
          resume_position_ms: number;
          asset_sha256: string;
          duration_ms: number;
        }
      | undefined;

    if (!row) return null;
    return {
      playbackId: row.current_playback_id,
      itemId: row.current_item_id,
      assetSha256: row.asset_sha256,
      resumePositionMs: Math.min(row.resume_position_ms, row.duration_ms),
      playIntent: row.play_intent,
      manualOwnership: row.manual_ownership === 1,
    };
  }

  /**
   * Ensure boot-to-broadcast playback state on daemon start or catalog fill:
   * preserves existing active playbackId & checkpoint across daemon restarts.
   */
  ensureBootPlayback(nowMs: number, generateId: () => string): boolean {
    const tx = this.db.transaction(() => {
      const active = this.getCurrentPlaybackSnapshot();
      if (active !== null) {
        return false;
      }

      const catalog = this.listPlayableCatalog();
      const first = catalog[0];
      if (!first) {
        this.db
          .prepare(
            `UPDATE app_state
             SET current_playback_id = NULL,
                 current_item_id = NULL,
                 play_intent = 'idle',
                 manual_ownership = 0,
                 resume_position_ms = 0,
                 updated_at_ms = ?
             WHERE singleton_id = 1`,
          )
          .run(nowMs);
        return false;
      }

      const playbackId = generateId();
      const resumePos = first.resumePositionMs;
      this.db
        .prepare(
          `UPDATE app_state
           SET current_playback_id = ?,
               current_item_id = ?,
               play_intent = 'playing',
               manual_ownership = 0,
               resume_position_ms = ?,
               last_successful_play_ms = ?,
               updated_at_ms = ?
           WHERE singleton_id = 1`,
        )
        .run(playbackId, first.itemId, resumePos, nowMs, nowMs);

      this.db
        .prepare(
          `INSERT INTO events (event_id, occurred_at_ms, night_id, kind, origin, item_id, payload_json)
           VALUES (?, ?, ?, 'auto_start', 'auto_playout', ?, ?)`,
        )
        .run(
          generateId(),
          nowMs,
          computeNightId(nowMs),
          first.itemId,
          JSON.stringify({ playbackId, itemId: first.itemId, resumePositionMs: resumePos }),
        );

      return true;
    });

    return tx.immediate();
  }

  /**
   * Durable idempotent `select` transaction:
   * 1. Check `events.event_id = commandId` BEFORE epoch/revision checks so retries
   *    after ACK-loss + daemon restart return the original persisted receipt
   *    (`playbackId`, `daemonEpoch`, `revision`).
   * 2. Verify epoch/revision and item playability.
   * 3. Update `app_state` (manual_ownership = 1) and persist durable `events` receipt.
   */
  executeSelectTransaction(
    params: {
      commandId: string;
      daemonEpoch: string;
      revision: number;
      itemId: string;
      startMode: StartMode;
    },
    ctx: {
      currentDaemonEpoch: string;
      currentRevision: number;
      nowMs: number;
      generateId: () => string;
    },
  ): SelectTxResult | SelectTxError {
    const tx = this.db.transaction((): SelectTxResult | SelectTxError => {
      const existing = this.db
        .prepare(
          `SELECT event_id, kind, item_id, payload_json
           FROM events
           WHERE event_id = ?`,
        )
        .get(params.commandId) as
        | {
            event_id: string;
            kind: string;
            item_id: string | null;
            payload_json: string;
          }
        | undefined;

      if (existing) {
        if (existing.kind !== 'select_item' && existing.kind !== 'select_from_start') {
          return {
            ok: false,
            code: 'COMMAND_ID_CONFLICT',
            message: `commandId ${params.commandId} belongs to non-select event kind "${existing.kind}"`,
          };
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(existing.payload_json) as Record<string, unknown>;
        } catch {
          return {
            ok: false,
            code: 'COMMAND_ID_CONFLICT',
            message: `Corrupt payload for commandId ${params.commandId}`,
          };
        }

        if (
          parsed.itemId === params.itemId &&
          parsed.startMode === params.startMode &&
          typeof parsed.playbackId === 'string' &&
          parsed.playbackId.length > 0 &&
          typeof parsed.daemonEpoch === 'string' &&
          parsed.daemonEpoch.length > 0 &&
          typeof parsed.revision === 'number'
        ) {
          return {
            ok: true,
            playbackId: parsed.playbackId,
            daemonEpoch: parsed.daemonEpoch,
            revision: parsed.revision,
            deduplicated: true,
          };
        }

        return {
          ok: false,
          code: 'COMMAND_ID_CONFLICT',
          message: `commandId ${params.commandId} was already committed with different parameters`,
        };
      }

      if (params.daemonEpoch !== ctx.currentDaemonEpoch) {
        return {
          ok: false,
          code: 'STALE_EPOCH',
          message: `Expected daemonEpoch ${ctx.currentDaemonEpoch}, got ${params.daemonEpoch}`,
        };
      }
      if (params.revision !== ctx.currentRevision) {
        return {
          ok: false,
          code: 'STALE_REVISION',
          message: `Expected revision ${ctx.currentRevision}, got ${params.revision}`,
        };
      }

      const itemRow = this.db
        .prepare(
          `SELECT i.item_id, i.asset_sha256, i.duration_ms, i.ready_state, s.license_state
           FROM items i
           JOIN sources s ON s.source_key = i.source_key
           WHERE i.item_id = ?`,
        )
        .get(params.itemId) as
        | {
            item_id: string;
            asset_sha256: string;
            duration_ms: number;
            ready_state: string;
            license_state: LicenseState;
          }
        | undefined;

      if (!itemRow) {
        return {
          ok: false,
          code: 'ITEM_NOT_FOUND',
          message: `Item "${params.itemId}" not found`,
        };
      }
      if (itemRow.ready_state !== 'ready' || itemRow.license_state !== 'offline_authorized') {
        return {
          ok: false,
          code: 'ITEM_NOT_PLAYABLE',
          message: `Item "${params.itemId}" is not playable (ready_state=${itemRow.ready_state}, license_state=${itemRow.license_state})`,
        };
      }

      let resumePositionMs = 0;
      if (params.startMode === 'resume') {
        const progressRow = this.db
          .prepare(
            `SELECT position_ms, asset_sha256
             FROM play_progress
             WHERE item_id = ?`,
          )
          .get(params.itemId) as { position_ms: number; asset_sha256: string } | undefined;
        if (progressRow && progressRow.asset_sha256 === itemRow.asset_sha256) {
          resumePositionMs = Math.max(0, Math.min(progressRow.position_ms, itemRow.duration_ms));
        }
      } else {
        this.db
          .prepare(
            `INSERT INTO play_progress (item_id, asset_sha256, position_ms, updated_at_ms)
             VALUES (?, ?, 0, ?)
             ON CONFLICT(item_id) DO UPDATE SET
               asset_sha256 = excluded.asset_sha256,
               position_ms = 0,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .run(params.itemId, itemRow.asset_sha256, ctx.nowMs);
      }

      const playbackId = ctx.generateId();
      const postCommitRevision = ctx.currentRevision + 1;
      const eventKind = params.startMode === 'fromStart' ? 'select_from_start' : 'select_item';

      this.db
        .prepare(
          `UPDATE app_state
           SET current_playback_id = ?,
               current_item_id = ?,
               play_intent = 'playing',
               manual_ownership = 1,
               resume_position_ms = ?,
               last_successful_play_ms = ?,
               updated_at_ms = ?
           WHERE singleton_id = 1`,
        )
        .run(playbackId, params.itemId, resumePositionMs, ctx.nowMs, ctx.nowMs);

      this.db
        .prepare(
          `INSERT INTO events (event_id, occurred_at_ms, night_id, kind, origin, item_id, payload_json)
           VALUES (?, ?, ?, ?, 'user_app_key', ?, ?)`,
        )
        .run(
          params.commandId,
          ctx.nowMs,
          computeNightId(ctx.nowMs),
          eventKind,
          params.itemId,
          JSON.stringify({
            commandId: params.commandId,
            itemId: params.itemId,
            startMode: params.startMode,
            playbackId,
            daemonEpoch: ctx.currentDaemonEpoch,
            revision: postCommitRevision,
            resumePositionMs,
          }),
        );

      return {
        ok: true,
        playbackId,
        daemonEpoch: ctx.currentDaemonEpoch,
        revision: postCommitRevision,
        deduplicated: false,
      };
    });

    return tx.immediate();
  }

  /**
   * Handle playback observation (`checkpoint` | `ended` | `failed`) atomically.
   * Reports matching an outdated `playbackId` return `{ accepted: false, stalePlayback: true }`
   * without mutating current playout state.
   */
  executeReportTransaction(
    params: {
      playbackId: string;
      observation: ReportObservation;
    },
    ctx: {
      nowMs: number;
      generateId: () => string;
      failedItemIds?: ReadonlySet<string>;
    },
  ): ReportTxResult {
    const tx = this.db.transaction((): ReportTxResult => {
      const appState = this.getAppState();
      if (
        appState.currentPlaybackId === null ||
        appState.currentItemId === null ||
        params.playbackId !== appState.currentPlaybackId
      ) {
        return {
          accepted: false,
          stalePlayback: true,
          revisionBumped: false,
        };
      }

      const currentItem = this.db
        .prepare(
          `SELECT item_id, asset_sha256, duration_ms
           FROM items
           WHERE item_id = ?`,
        )
        .get(appState.currentItemId) as
        | { item_id: string; asset_sha256: string; duration_ms: number }
        | undefined;

      if (!currentItem) {
        return {
          accepted: false,
          stalePlayback: true,
          revisionBumped: false,
        };
      }

      const { observation } = params;
      if (observation.kind === 'checkpoint') {
        const clampedPos = Math.max(0, Math.min(observation.positionMs, currentItem.duration_ms));
        this.db
          .prepare(
            `INSERT INTO play_progress (item_id, asset_sha256, position_ms, updated_at_ms)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(item_id) DO UPDATE SET
               asset_sha256 = excluded.asset_sha256,
               position_ms = excluded.position_ms,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .run(currentItem.item_id, currentItem.asset_sha256, clampedPos, ctx.nowMs);

        const nextLastSuccess =
          observation.playIntent === 'playing' ? ctx.nowMs : appState.lastSuccessfulPlayMs;

        this.db
          .prepare(
            `UPDATE app_state
             SET play_intent = ?,
                 resume_position_ms = ?,
                 last_successful_play_ms = ?,
                 updated_at_ms = ?
             WHERE singleton_id = 1`,
          )
          .run(observation.playIntent, clampedPos, nextLastSuccess, ctx.nowMs);

        return {
          accepted: true,
          stalePlayback: false,
          revisionBumped: false,
        };
      }

      if (observation.kind === 'ended') {
        this.db
          .prepare(
            `INSERT INTO events (event_id, occurred_at_ms, night_id, kind, origin, item_id, payload_json)
             VALUES (?, ?, ?, 'playback_ended', 'auto_playout', ?, ?)`,
          )
          .run(
            ctx.generateId(),
            ctx.nowMs,
            computeNightId(ctx.nowMs),
            currentItem.item_id,
            JSON.stringify({
              playbackId: params.playbackId,
              positionMs: observation.positionMs,
            }),
          );

        this.db.prepare('DELETE FROM play_progress WHERE item_id = ?').run(currentItem.item_id);

        const catalog = this.listPlayableCatalog();
        const excluded = ctx.failedItemIds ?? new Set<string>();
        let nextItem: CatalogItemSnapshot | undefined;
        if (catalog.length > 0) {
          const curIdx = Math.max(
            0,
            catalog.findIndex((c) => c.itemId === currentItem.item_id),
          );
          for (let step = 1; step <= catalog.length; step += 1) {
            const candidate = catalog[(curIdx + step) % catalog.length];
            if (candidate && !excluded.has(candidate.itemId)) {
              nextItem = candidate;
              break;
            }
          }
        }

        if (nextItem) {
          const nextPlaybackId = ctx.generateId();
          const resumePos = nextItem.itemId === currentItem.item_id ? 0 : nextItem.resumePositionMs;
          this.db
            .prepare(
              `UPDATE app_state
               SET current_playback_id = ?,
                   current_item_id = ?,
                   play_intent = 'playing',
                   manual_ownership = 0,
                   resume_position_ms = ?,
                   last_successful_play_ms = ?,
                   updated_at_ms = ?
               WHERE singleton_id = 1`,
            )
            .run(nextPlaybackId, nextItem.itemId, resumePos, ctx.nowMs, ctx.nowMs);

          this.db
            .prepare(
              `INSERT INTO events (event_id, occurred_at_ms, night_id, kind, origin, item_id, payload_json)
               VALUES (?, ?, ?, 'auto_start', 'auto_playout', ?, ?)`,
            )
            .run(
              ctx.generateId(),
              ctx.nowMs,
              computeNightId(ctx.nowMs),
              nextItem.itemId,
              JSON.stringify({
                playbackId: nextPlaybackId,
                itemId: nextItem.itemId,
                resumePositionMs: resumePos,
                previousPlaybackId: params.playbackId,
              }),
            );
        } else {
          this.db
            .prepare(
              `UPDATE app_state
               SET current_playback_id = NULL,
                   current_item_id = NULL,
                   play_intent = 'idle',
                   manual_ownership = 0,
                   resume_position_ms = 0,
                   updated_at_ms = ?
               WHERE singleton_id = 1`,
            )
            .run(ctx.nowMs);
        }

        return {
          accepted: true,
          stalePlayback: false,
          revisionBumped: true,
        };
      }

      // observation.kind === 'failed'
      this.db
        .prepare(
          `INSERT INTO events (event_id, occurred_at_ms, night_id, kind, origin, item_id, payload_json)
           VALUES (?, ?, ?, 'playback_failed', 'auto_playout', ?, ?)`,
        )
        .run(
          ctx.generateId(),
          ctx.nowMs,
          computeNightId(ctx.nowMs),
          currentItem.item_id,
          JSON.stringify({
            playbackId: params.playbackId,
            positionMs: observation.positionMs,
            errorCode: observation.errorCode,
            ...(observation.errorMessage !== undefined ? { errorMessage: observation.errorMessage } : {}),
          }),
        );

      const excluded = new Set<string>(ctx.failedItemIds ?? []);
      excluded.add(currentItem.item_id);

      const catalog = this.listPlayableCatalog();
      let nextItem: CatalogItemSnapshot | undefined;
      if (catalog.length > 0) {
        const curIdx = Math.max(
          0,
          catalog.findIndex((c) => c.itemId === currentItem.item_id),
        );
        for (let step = 1; step <= catalog.length; step += 1) {
          const candidate = catalog[(curIdx + step) % catalog.length];
          if (candidate && !excluded.has(candidate.itemId)) {
            nextItem = candidate;
            break;
          }
        }
      }

      if (nextItem) {
        const nextPlaybackId = ctx.generateId();
        this.db
          .prepare(
            `UPDATE app_state
             SET current_playback_id = ?,
                 current_item_id = ?,
                 play_intent = 'playing',
                 manual_ownership = 0,
                 resume_position_ms = ?,
                 updated_at_ms = ?
             WHERE singleton_id = 1`,
          )
          .run(nextPlaybackId, nextItem.itemId, nextItem.resumePositionMs, ctx.nowMs);

        this.db
          .prepare(
            `INSERT INTO events (event_id, occurred_at_ms, night_id, kind, origin, item_id, payload_json)
             VALUES (?, ?, ?, 'auto_start', 'auto_playout', ?, ?)`,
          )
          .run(
            ctx.generateId(),
            ctx.nowMs,
            computeNightId(ctx.nowMs),
            nextItem.itemId,
            JSON.stringify({
              playbackId: nextPlaybackId,
              itemId: nextItem.itemId,
              resumePositionMs: nextItem.resumePositionMs,
              recoveredFromPlaybackId: params.playbackId,
            }),
          );
      } else {
        this.db
          .prepare(
            `UPDATE app_state
             SET current_playback_id = NULL,
                 current_item_id = NULL,
                 play_intent = 'idle',
                 manual_ownership = 0,
                 resume_position_ms = 0,
                 updated_at_ms = ?
             WHERE singleton_id = 1`,
          )
          .run(ctx.nowMs);
      }

      return {
        accepted: true,
        stalePlayback: false,
        revisionBumped: true,
        failedItemId: currentItem.item_id,
      };
    });

    return tx.immediate();
  }

  /**
   * Atomically commit a validated batch of media items inside a single short transaction.
   * Identical `(source_key, external_key, asset_sha256, bytes, duration_ms)` is idempotent;
   * mismatched content on the same `(source_key, external_key)` aborts the entire batch.
   */
  commitBatchItemsTransaction(
    items: readonly BatchImportItemInput[],
    nowMs: number,
  ): BatchImportCommitResult {
    const tx = this.db.transaction((): BatchImportCommitResult => {
      let insertedCount = 0;
      let deduplicatedCount = 0;

      const selectSourceStmt = this.db.prepare(
        `SELECT license_state FROM sources WHERE source_key = ?`,
      );
      const findExistingStmt = this.db.prepare(
        `SELECT item_id, asset_sha256, bytes, duration_ms
         FROM items
         WHERE source_key = ? AND external_key = ?`,
      );
      const insertItemStmt = this.db.prepare(
        `INSERT INTO items (
           item_id,
           source_key,
           external_key,
           title,
           series,
           series_order,
           asset_sha256,
           bytes,
           duration_ms,
           integrated_lufs,
           true_peak_dbtp,
           ready_state,
           imported_at_ms
         ) VALUES (
           @itemId,
           @sourceKey,
           @externalKey,
           @title,
           @series,
           @seriesOrder,
           @assetSha256,
           @bytes,
           @durationMs,
           @integratedLufs,
           @truePeakDbtp,
           'ready',
           @importedAtMs
         )`,
      );

      for (const item of items) {
        const srcRow = selectSourceStmt.get(item.sourceKey) as
          | { license_state: LicenseState }
          | undefined;
        if (!srcRow || srcRow.license_state !== 'offline_authorized') {
          throw new Error(
            `Source "${item.sourceKey}" is missing or not offline_authorized (state=${srcRow?.license_state ?? 'none'})`,
          );
        }

        const existing = findExistingStmt.get(item.sourceKey, item.externalKey) as
          | {
              item_id: string;
              asset_sha256: string;
              bytes: number;
              duration_ms: number;
            }
          | undefined;

        if (existing) {
          if (
            existing.asset_sha256 === item.assetSha256 &&
            existing.bytes === item.bytes &&
            existing.duration_ms === item.durationMs
          ) {
            deduplicatedCount += 1;
            continue;
          }
          throw new ImportConflictError(
            item.sourceKey,
            item.externalKey,
            `existing sha256=${existing.asset_sha256} differs from incoming sha256=${item.assetSha256}`,
          );
        }

        insertItemStmt.run({
          ...item,
          importedAtMs: nowMs,
        });
        insertedCount += 1;
      }

      return { insertedCount, deduplicatedCount };
    });

    return tx.immediate();
  }
}
