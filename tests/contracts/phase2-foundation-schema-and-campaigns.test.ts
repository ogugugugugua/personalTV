import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdminConfigSchema,
  createDefaultAdminConfig,
  type AdminConfig,
} from '@laodou/contracts';
import {
  CAMPAIGN_RELEASE_LOCAL_MINUTES,
  computeShanghaiNightClock,
  resolveCampaignNightView,
} from '@laodou/domain';
import {
  BINARY_SCHEMA_VERSION,
  EdgeRepository,
  openDatabase,
  Phase2ConflictError,
  Phase2Repository,
  Phase2ValidationError,
} from '@laodou/edge-daemon';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const SHA_3 = '3'.repeat(64);
const SHA_4 = '4'.repeat(64);
const SHA_5 = '5'.repeat(64);
const SHA_6 = '6'.repeat(64);
const SHA_PENDING = '9'.repeat(64);

function makeItemInput(
  itemId: string,
  sha256: string,
  sourceKey = 'local-authorized',
  title = `Title ${itemId}`,
) {
  return {
    itemId,
    sourceKey,
    externalKey: `ext-${itemId}`,
    title,
    series: '老豆讲古',
    seriesOrder: 1,
    assetSha256: sha256,
    bytes: 4096,
    durationMs: 300_000,
    integratedLufs: -16.0,
    truePeakDbtp: -1.8,
  };
}

describe('Phase 2 Slice 2.1: Schema v2, Config/Inbox/Campaigns Repository & Calendar Schedule', () => {
  const tempDirs: string[] = [];

  function makeDb() {
    const dir = fs.mkdtempSync('/tmp/ldtv-p2-');
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'laodou.sqlite');
    const db = openDatabase(dbPath);
    const edgeRepo = new EdgeRepository(db);
    const phase2Repo = new Phase2Repository(db);
    return { db, dbPath, edgeRepo, phase2Repo };
  }

  function seedAuthorizedItems(edgeRepo: EdgeRepository) {
    edgeRepo.upsertSource({
      sourceKey: 'local-authorized',
      displayName: 'Local Authorized',
      licenseState: 'offline_authorized',
      permissionNote: 'Public domain archive',
      createdAtMs: 1000,
    });
    edgeRepo.upsertSource({
      sourceKey: 'pending-src',
      displayName: 'Pending Source',
      licenseState: 'pending_review',
      permissionNote: 'Awaiting family sign-off',
      createdAtMs: 1000,
    });
    edgeRepo.commitBatchItemsTransaction(
      [
        makeItemInput('ep-1', SHA_1),
        makeItemInput('ep-2', SHA_2),
        makeItemInput('ep-3', SHA_3),
        makeItemInput('ep-4', SHA_4),
        makeItemInput('ep-5', SHA_5),
        makeItemInput('ep-6', SHA_6),
      ],
      1000,
    );
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('enforces Migration 002 constraints, partial unique indexes, and ON DELETE SET NULL on episode items', () => {
    const { db, edgeRepo, phase2Repo } = makeDb();
    seedAuthorizedItems(edgeRepo);

    expect(BINARY_SCHEMA_VERSION).toBe(2);
    expect(db.pragma('user_version', { simple: true })).toBe(2);

    const meta = db
      .prepare('SELECT singleton_id, schema_version, min_compatible_version FROM schema_meta WHERE singleton_id = 1')
      .get() as { singleton_id: number; schema_version: number; min_compatible_version: number };
    expect(meta).toEqual({
      singleton_id: 1,
      schema_version: 2,
      min_compatible_version: 1,
    });

    // Partial unique index `one_active_config_revision` forbids two active config revisions
    phase2Repo.getActiveConfig(2000);
    expect(() => {
      db.prepare(
        `INSERT INTO config_revisions (config_json, diff_summary_json, applied_at_ms, is_active, rollback_from_revision)
         VALUES (?, '[]', 2001, 1, NULL)`,
      ).run(JSON.stringify(createDefaultAdminConfig()));
    }).toThrow(/UNIQUE constraint failed/i);

    // Partial unique index `one_published_campaign_revision` forbids two published revisions for one campaign
    db.prepare(
      `INSERT INTO campaign_revisions (campaign_id, revision, state, title, first_night_id, edit_version, published_at_ms, created_at_ms)
       VALUES ('c-raw', 1, 'published', 'Rev1', '2026-12-03', 1, 2000, 2000)`,
    ).run();
    expect(() => {
      db.prepare(
        `INSERT INTO campaign_revisions (campaign_id, revision, state, title, first_night_id, edit_version, published_at_ms, created_at_ms)
         VALUES ('c-raw', 2, 'published', 'Rev2', '2026-12-03', 1, 2001, 2001)`,
      ).run();
    }).toThrow(/UNIQUE constraint failed/i);

    // `ON DELETE SET NULL` lets maintenance delete an item without failing FK checks, marking episode item_id = NULL
    const draft = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-del',
        title: '治水三讲',
        firstNightId: '2026-12-03',
        episodes: [
          {
            episodeNo: 1,
            itemId: 'ep-1',
            expectedContentHash: SHA_1,
            shortTitle: '第一讲',
            questionText: '开头讲了哪条河？',
            evidence: ['档案第1页'],
          },
          {
            episodeNo: 2,
            itemId: 'ep-2',
            expectedContentHash: SHA_2,
            shortTitle: '第二讲',
            questionText: '堤坝何时动工？',
            evidence: ['地方志 1958'],
          },
          {
            episodeNo: 3,
            itemId: 'ep-3',
            expectedContentHash: SHA_3,
            shortTitle: '第三讲',
            questionText: '后来通航了吗？',
            evidence: ['口述实录'],
          },
        ],
      },
      2500,
    );
    phase2Repo.publishCampaignRevision('camp-del', draft.revision, draft.editVersion, 2600);

    const inbox = phase2Repo.submitInbox(
      {
        submissionId: 'sub-del-1',
        rawUrl: 'https://example.com/water-2',
        senderLabel: '女儿',
      },
      2550,
    );
    phase2Repo.linkInboxToItem(inbox.record.submissionId, 'ep-2', 'verified', 2560);

    db.prepare('DELETE FROM items WHERE item_id = ?').run('ep-2');

    const reloaded = phase2Repo.getCampaignRevision('camp-del', 1);
    expect(reloaded?.episodes.map((e) => ({ no: e.episodeNo, itemId: e.itemId }))).toEqual([
      { no: 1, itemId: 'ep-1' },
      { no: 2, itemId: null },
      { no: 3, itemId: 'ep-3' },
    ]);
    expect(phase2Repo.getInboxItem('sub-del-1')?.itemId).toBeNull();

    db.close();
  });

  it('handles inbox idempotency, conflicting retry rejection, validation, and item linking', () => {
    const { db, edgeRepo, phase2Repo } = makeDb();
    seedAuthorizedItems(edgeRepo);

    const first = phase2Repo.submitInbox(
      {
        submissionId: 'sub-001',
        rawUrl: 'https://example.com/lecture-1',
        senderLabel: '儿子',
        userNote: '爸你看看这个老江滩改造',
        pinned: true,
      },
      10_000,
    );
    expect(first.deduplicated).toBe(false);
    expect(first.record.status).toBe('received');
    expect(first.record.itemId).toBeNull();
    expect(first.record.pinned).toBe(true);

    // Exact retry is idempotent
    const retry = phase2Repo.submitInbox(
      {
        submissionId: 'sub-001',
        rawUrl: 'https://example.com/lecture-1',
        senderLabel: '儿子',
        userNote: '爸你看看这个老江滩改造',
        pinned: true,
      },
      10_500,
    );
    expect(retry.deduplicated).toBe(true);
    expect(retry.record.receivedAtMs).toBe(10_000);

    // Mismatched payload on same submissionId raises conflict
    expect(() =>
      phase2Repo.submitInbox(
        {
          submissionId: 'sub-001',
          rawUrl: 'https://example.com/different-url',
          senderLabel: '儿子',
        },
        11_000,
      ),
    ).toThrow(Phase2ConflictError);

    // Blank senderLabel rejected
    expect(() =>
      phase2Repo.submitInbox(
        {
          submissionId: 'sub-blank',
          rawUrl: 'https://example.com/a',
          senderLabel: '   ',
        },
        11_000,
      ),
    ).toThrow(Phase2ValidationError);

    // Linking updates status and itemId; unknown submissionId throws validation error
    const linked = phase2Repo.linkInboxToItem('sub-001', 'ep-1', 'verified', 12_000);
    expect(linked.status).toBe('verified');
    expect(linked.itemId).toBe('ep-1');
    expect(linked.updatedAtMs).toBe(12_000);

    expect(() => phase2Repo.linkInboxToItem('missing-sub', 'ep-1', 'verified', 12_500)).toThrow(
      Phase2ValidationError,
    );

    db.close();
  });

  it('versions config revisions with diffSummary, optimistic locking, append-only rollback, and passthrough', () => {
    const { db, phase2Repo } = makeDb();

    const rev1 = phase2Repo.getActiveConfig(10_000);
    expect(rev1.revision).toBe(1);
    expect(rev1.isActive).toBe(true);
    expect(rev1.diffSummary).toEqual([]);
    expect(rev1.rollbackFromRevision).toBeNull();
    expect(rev1.config.privacy_and_telemetry.campaign_view_stats_scheme).toBe('scheme_a_none');

    // Stale expectedRevision rejected
    const nextCfg: AdminConfig = {
      ...rev1.config,
      review_policy: {
        ...rev1.config.review_policy,
        mode: 'risk_tiered',
      },
      budget_guard: {
        ...rev1.config.budget_guard,
        monthly_api_cap_cny: 120,
      },
      future_flag_v3: 'keep-me',
    };
    expect(() => phase2Repo.publishConfigRevision(nextCfg, 99, 11_000)).toThrow(Phase2ConflictError);

    // Valid publish creates revision 2, marks revision 1 inactive, preserves passthrough key
    const rev2 = phase2Repo.publishConfigRevision(nextCfg, 1, 11_000);
    expect(rev2.revision).toBe(2);
    expect(rev2.isActive).toBe(true);
    expect((rev2.config as Record<string, unknown>).future_flag_v3).toBe('keep-me');
    expect(rev2.diffSummary).toEqual(
      expect.arrayContaining([
        { path: 'review_policy.mode', oldValue: 'beginner_all_review', newValue: 'risk_tiered' },
        { path: 'budget_guard.monthly_api_cap_cny', oldValue: 50, newValue: 120 },
        { path: 'future_flag_v3', oldValue: undefined, newValue: 'keep-me' },
      ]),
    );

    // Rollback to rev 1 writes append-only rev 3 (never mutates rev 1/2 history)
    expect(() => phase2Repo.rollbackConfigRevision(1, 1, 12_000)).toThrow(Phase2ConflictError);
    const rev3 = phase2Repo.rollbackConfigRevision(1, 2, 12_000);
    expect(rev3.revision).toBe(3);
    expect(rev3.isActive).toBe(true);
    expect(rev3.rollbackFromRevision).toBe(1);
    expect(rev3.config.review_policy.mode).toBe('beginner_all_review');
    expect(rev3.config.budget_guard.monthly_api_cap_cny).toBe(50);

    // Scheme A telemetry contract cannot be overridden
    const badScheme = {
      ...rev3.config,
      privacy_and_telemetry: {
        ...rev3.config.privacy_and_telemetry,
        campaign_view_stats_scheme: 'scheme_b_surveillance',
      },
    } as unknown as AdminConfig;
    expect(AdminConfigSchema.safeParse(badScheme).success).toBe(false);
    expect(() => phase2Repo.publishConfigRevision(badScheme, 3, 13_000)).toThrow(Phase2ValidationError);

    db.close();
  });

  it('enforces campaign draft locking, item license/hash checks, primary-window overlap guard, supersede/withdraw, and zero stats', () => {
    const { db, edgeRepo, phase2Repo } = makeDb();
    seedAuthorizedItems(edgeRepo);

    // Insert a pending_review item via raw SQL to test publish license guard
    db.prepare(
      `INSERT INTO items (
         item_id, source_key, external_key, title, series, series_order,
         asset_sha256, bytes, duration_ms, integrated_lufs, true_peak_dbtp, ready_state, imported_at_ms
       ) VALUES ('ep-pending', 'pending-src', 'ext-p', 'Pending', NULL, NULL, ?, 2048, 60000, -16.0, -1.8, 'ready', 1000)`,
    ).run(SHA_PENDING);

    // Rejects <3 episodes, non-continuous numbers, duplicate itemId, invalid date
    expect(() =>
      phase2Repo.saveCampaignDraft(
        {
          campaignId: 'camp-bad',
          title: 'Too Short',
          firstNightId: '2026-12-03',
          episodes: [
            { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: 'A', questionText: 'Q1', evidence: ['E1'] },
            { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: 'B', questionText: 'Q2', evidence: ['E2'] },
          ],
        },
        10_000,
      ),
    ).toThrow(Phase2ValidationError);

    expect(() =>
      phase2Repo.saveCampaignDraft(
        {
          campaignId: 'camp-bad-date',
          title: 'Bad Date',
          firstNightId: '2026-02-30',
          episodes: [
            { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: 'A', questionText: 'Q1', evidence: ['E1'] },
            { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: 'B', questionText: 'Q2', evidence: ['E2'] },
            { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: 'C', questionText: 'Q3', evidence: ['E3'] },
          ],
        },
        10_000,
      ),
    ).toThrow(Phase2ValidationError);

    // Rejects wrong hash or pending_review source on publish
    const badHashDraft = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-bad-publish',
        title: 'Bad Hash',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: '0'.repeat(64), shortTitle: 'A', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: 'B', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: 'C', questionText: 'Q3', evidence: ['E3'] },
        ],
      },
      10_100,
    );
    expect(() => phase2Repo.publishCampaignRevision('camp-bad-publish', 1, badHashDraft.editVersion, 10_200)).toThrow(
      Phase2ValidationError,
    );

    const pendingDraft = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-pending',
        title: 'Pending License',
        firstNightId: '2026-12-10',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: 'A', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-pending', expectedContentHash: SHA_PENDING, shortTitle: 'B', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: 'C', questionText: 'Q3', evidence: ['E3'] },
        ],
      },
      10_300,
    );
    expect(() => phase2Repo.publishCampaignRevision('camp-pending', 1, pendingDraft.editVersion, 10_400)).toThrow(
      Phase2ValidationError,
    );

    // Valid campaign draft update with editVersion optimistic locking + publish (primary window: 2026-12-03..2026-12-05)
    const c1Rev1 = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-1',
        title: '老码头三集初稿',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: '第一夜', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: '第二夜', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: '第三夜', questionText: 'Q3', evidence: ['E3'], recapText: '三集串讲' },
        ],
      },
      20_000,
    );
    expect(c1Rev1.editVersion).toBe(1);

    // Stale editVersion rejected on update
    expect(() =>
      phase2Repo.saveCampaignDraft(
        {
          campaignId: 'camp-1',
          revision: 1,
          expectedEditVersion: 99,
          title: 'Stale Update',
          firstNightId: '2026-12-03',
          episodes: c1Rev1.episodes.map((e) => ({
            episodeNo: e.episodeNo,
            itemId: e.itemId!,
            expectedContentHash: e.expectedContentHash,
            shortTitle: e.shortTitle,
            questionText: e.questionText,
            evidence: e.evidence,
            recapText: e.recapText,
          })),
        },
        20_100,
      ),
    ).toThrow(Phase2ConflictError);

    const c1Rev1Updated = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-1',
        revision: 1,
        expectedEditVersion: 1,
        title: '老码头三夜专题',
        firstNightId: '2026-12-03',
        episodes: c1Rev1.episodes.map((e) => ({
          episodeNo: e.episodeNo,
          itemId: e.itemId!,
          expectedContentHash: e.expectedContentHash,
          shortTitle: e.shortTitle,
          questionText: e.questionText,
          evidence: e.evidence,
          recapText: e.recapText,
        })),
      },
      20_200,
    );
    expect(c1Rev1Updated.editVersion).toBe(2);

    const c1Pub1 = phase2Repo.publishCampaignRevision('camp-1', 1, 2, 20_300);
    expect(c1Pub1.state).toBe('published');
    expect(c1Pub1.editVersion).toBe(3);

    // Overlapping primary shelf window (2026-12-05 intersects 2026-12-03..2026-12-05) is rejected
    const overlapDraft = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-overlap',
        title: '撞期专题',
        firstNightId: '2026-12-05',
        episodes: [
          { episodeNo: 1, itemId: 'ep-4', expectedContentHash: SHA_4, shortTitle: 'N1', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-5', expectedContentHash: SHA_5, shortTitle: 'N2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-6', expectedContentHash: SHA_6, shortTitle: 'N3', questionText: 'Q3', evidence: ['E3'] },
        ],
      },
      21_000,
    );
    expect(() => phase2Repo.publishCampaignRevision('camp-overlap', 1, overlapDraft.editVersion, 21_100)).toThrow(
      Phase2ConflictError,
    );

    // Campaign starting on 2026-12-06 (right after camp-1 primary window 12-03..12-05, even during 12-06..12-12 catch-up) IS allowed
    const nextDraft = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-2',
        title: '接档专题',
        firstNightId: '2026-12-06',
        episodes: [
          { episodeNo: 1, itemId: 'ep-4', expectedContentHash: SHA_4, shortTitle: 'N1', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-5', expectedContentHash: SHA_5, shortTitle: 'N2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-6', expectedContentHash: SHA_6, shortTitle: 'N3', questionText: 'Q3', evidence: ['E3'] },
        ],
      },
      21_200,
    );
    const camp2Pub = phase2Repo.publishCampaignRevision('camp-2', 1, nextDraft.editVersion, 21_300);
    expect(camp2Pub.state).toBe('published');

    // Publishing revision 2 of camp-1 atomically supersedes revision 1
    const c1Rev2 = phase2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-1',
        title: '老码头三夜专题（修订版）',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: '第一夜V2', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: '第二夜V2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: '第三夜V2', questionText: 'Q3', evidence: ['E3'] },
        ],
      },
      22_000,
    );
    const c1Pub2 = phase2Repo.publishCampaignRevision('camp-1', 2, c1Rev2.editVersion, 22_100);
    expect(c1Pub2.state).toBe('published');
    expect(phase2Repo.getCampaignRevision('camp-1', 1)?.state).toBe('superseded');

    // Withdraw rev 2 transitions published -> withdrawn
    const withdrawn = phase2Repo.withdrawCampaignRevision('camp-1', 2, c1Pub2.editVersion);
    expect(withdrawn.state).toBe('withdrawn');

    // Scheme A verification: listCampaigns exposes zero view/click telemetry fields
    const listed = phase2Repo.listCampaigns();
    expect(listed.length).toBeGreaterThanOrEqual(4);
    for (const row of listed) {
      expect('viewCount' in row).toBe(false);
      expect('clickCount' in row).toBe(false);
      expect('watchedSeconds' in row).toBe(false);
    }

    db.close();
  });

  it('resolves calendar 19:30 releases, 7-day catch-up quota shifts, expiry, and preserves unavailable slots without substitution', () => {
    const episodes = [
      { episodeNo: 1, itemId: 'ep-1', shortTitle: '第一夜', questionText: 'Q1', playable: true },
      { episodeNo: 2, itemId: 'ep-2', shortTitle: '第二夜', questionText: 'Q2', playable: true },
      { episodeNo: 3, itemId: 'ep-3', shortTitle: '第三夜', questionText: 'Q3', playable: true },
    ];

    // Pre-19:30 on Day 1: inactive baseline 3+2+1+0
    const preGate = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: '2026-12-03',
      currentLocalMinutes: CAMPAIGN_RELEASE_LOCAL_MINUTES - 1,
    });
    expect(preGate.isActive).toBe(false);
    expect(preGate.shelfQuota).toEqual({
      familiarSlots: 3,
      bridgeSlots: 2,
      noveltySlots: 1,
      campaignSlots: 0,
    });
    expect(preGate.tonightEpisode).toBeNull();
    expect(preGate.episodes.map((e) => e.status)).toEqual(['upcoming', 'upcoming', 'upcoming']);

    // Day 1 at 19:30 -> Ep 1 active (3+1+1+1)
    const day1Gate = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: '2026-12-03',
      currentLocalMinutes: CAMPAIGN_RELEASE_LOCAL_MINUTES,
    });
    expect(day1Gate.isActive).toBe(true);
    expect(day1Gate.inCatchUpWindow).toBe(false);
    expect(day1Gate.shelfQuota).toEqual({
      familiarSlots: 3,
      bridgeSlots: 1,
      noveltySlots: 1,
      campaignSlots: 1,
    });
    expect(day1Gate.tonightEpisode?.episodeNo).toBe(1);
    expect(day1Gate.episodes.map((e) => e.status)).toEqual(['available', 'upcoming', 'upcoming']);

    // Day 1 post-midnight continuity (2026-12-04 00:30 +08:00 still belongs to nightId 2026-12-03 and keeps Ep 1 active)
    const afterMidnightClock = computeShanghaiNightClock(Date.parse('2026-12-04T00:30:00+08:00'));
    expect(afterMidnightClock).toEqual({ nightId: '2026-12-03', localMinutes: 30 });
    const afterMidnightView = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: afterMidnightClock.nightId,
      currentLocalMinutes: afterMidnightClock.localMinutes,
    });
    expect(afterMidnightView.isActive).toBe(true);
    expect(afterMidnightView.tonightEpisode?.episodeNo).toBe(1);
    expect(afterMidnightView.episodes.map((e) => e.status)).toEqual([
      'available',
      'upcoming',
      'upcoming',
    ]);

    // Noon roll (2026-12-04 12:00 +08:00) advances nightId to 2026-12-04; Ep 1 stays available while Ep 2 waits for 19:30
    const noonClock = computeShanghaiNightClock(Date.parse('2026-12-04T12:00:00+08:00'));
    expect(noonClock).toEqual({ nightId: '2026-12-04', localMinutes: 720 });
    const day2Noon = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: noonClock.nightId,
      currentLocalMinutes: noonClock.localMinutes,
    });
    expect(day2Noon.tonightEpisode?.episodeNo).toBe(1);
    expect(day2Noon.episodes.map((e) => e.status)).toEqual(['available', 'upcoming', 'upcoming']);

    // Day 2 before 19:30 still keeps Ep 1 available, Ep 2 upcoming
    const day2Early = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: '2026-12-04',
      currentLocalMinutes: 19 * 60 + 29,
    });
    expect(day2Early.tonightEpisode?.episodeNo).toBe(1);
    expect(day2Early.episodes.map((e) => e.status)).toEqual(['available', 'upcoming', 'upcoming']);

    // Day 2 at 19:30 releases Ep 2 on calendar regardless of whether Ep 1 was watched
    const day2Gate = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: '2026-12-04',
      currentLocalMinutes: 19 * 60 + 30,
    });
    expect(day2Gate.tonightEpisode?.episodeNo).toBe(2);
    expect(day2Gate.episodes.map((e) => e.status)).toEqual(['available', 'available', 'upcoming']);

    // Catch-up window lasts 7 nights after Day 3 (2026-12-05): valid through 2026-12-12
    const catchUpLastNight = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: '2026-12-12',
      currentLocalMinutes: 12 * 60,
    });
    expect(catchUpLastNight.isActive).toBe(true);
    expect(catchUpLastNight.inCatchUpWindow).toBe(true);
    expect(catchUpLastNight.catchUpEndsNightId).toBe('2026-12-12');
    expect(catchUpLastNight.episodes.map((e) => e.status)).toEqual(['available', 'available', 'available']);

    // Expired on 2026-12-13: restores 3+2+1+0
    const expired = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: '2026-12-13',
      currentLocalMinutes: 20 * 60,
    });
    expect(expired.isActive).toBe(false);
    expect(expired.inCatchUpWindow).toBe(false);
    expect(expired.shelfQuota).toEqual({
      familiarSlots: 3,
      bridgeSlots: 2,
      noveltySlots: 1,
      campaignSlots: 0,
    });
    expect(expired.tonightEpisode).toBeNull();

    // Withdrawn campaign restores 3+2+1+0 immediately
    const withdrawnView = resolveCampaignNightView({
      campaignState: 'withdrawn',
      firstNightId: '2026-12-03',
      episodes,
      currentNightId: '2026-12-04',
      currentLocalMinutes: 20 * 60,
    });
    expect(withdrawnView.isActive).toBe(false);
    expect(withdrawnView.shelfQuota.campaignSlots).toBe(0);

    // Deleted / unplayable middle episode keeps slot 2 as 'unavailable' without promoting episode 3
    const brokenMid = resolveCampaignNightView({
      campaignState: 'published',
      firstNightId: '2026-12-03',
      episodes: [
        episodes[0]!,
        { episodeNo: 2, itemId: null, shortTitle: '第二夜', questionText: 'Q2', playable: false },
        episodes[2]!,
      ],
      currentNightId: '2026-12-04',
      currentLocalMinutes: CAMPAIGN_RELEASE_LOCAL_MINUTES,
    });
    expect(brokenMid.tonightEpisode?.episodeNo).toBe(2);
    expect(brokenMid.tonightEpisode?.status).toBe('unavailable');
    expect(brokenMid.episodes.map((e) => ({ no: e.episodeNo, status: e.status }))).toEqual([
      { no: 1, status: 'available' },
      { no: 2, status: 'unavailable' },
      { no: 3, status: 'upcoming' },
    ]);
  });
});
