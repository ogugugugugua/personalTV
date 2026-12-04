import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  backupDatabase,
  BINARY_SCHEMA_VERSION,
  EdgeRepository,
  openDatabase,
  openRawDatabase,
  Phase2Repository,
  PlayoutService,
  resolveDefaultMigrationsDir,
  UnsafeBackupDestinationError,
  UnsupportedSchemaVersionError,
} from '@laodou/edge-daemon';

const SHA_1 = 'a'.repeat(64);
const SHA_2 = 'b'.repeat(64);
const SHA_3 = 'c'.repeat(64);
const SHA_4 = 'd'.repeat(64);
const PROD_MIGRATIONS_DIR = resolveDefaultMigrationsDir();

describe('Contract 5: backward-compatible migrations, rollback gate & online backup', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-c5-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('runs production additive v2 migration, keeps v1 last-good reads/writes/deletes working with populated Phase 2 data, rolls back failed migrations cleanly, and protects live DB on backup', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'laodou.sqlite');

    // 1. Initialize real v1 database via production openDatabase (maxSupportedVersion=1) and seed catalog + progress
    const dbV1 = openDatabase(dbPath, { maxSupportedVersion: 1 });
    expect(dbV1.pragma('user_version', { simple: true })).toBe(1);
    expect(dbV1.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(String(dbV1.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
    expect(dbV1.pragma('synchronous', { simple: true })).toBe(2);

    const repoV1 = new EdgeRepository(dbV1);
    repoV1.upsertSource({
      sourceKey: 'local-authorized',
      displayName: 'Local',
      licenseState: 'offline_authorized',
      permissionNote: 'Authorized',
      createdAtMs: 1000,
    });
    repoV1.commitBatchItemsTransaction(
      [
        {
          itemId: 'item-1',
          sourceKey: 'local-authorized',
          externalKey: 'ep-1',
          title: '第一集',
          series: '河道讲古',
          seriesOrder: 1,
          assetSha256: SHA_1,
          bytes: 5000,
          durationMs: 600_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-2',
          sourceKey: 'local-authorized',
          externalKey: 'ep-2',
          title: '第二集',
          series: '河道讲古',
          seriesOrder: 2,
          assetSha256: SHA_2,
          bytes: 5000,
          durationMs: 600_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-3',
          sourceKey: 'local-authorized',
          externalKey: 'ep-3',
          title: '第三集',
          series: '河道讲古',
          seriesOrder: 3,
          assetSha256: SHA_3,
          bytes: 5000,
          durationMs: 600_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
      ],
      1000,
    );

    const playoutV1 = new PlayoutService(repoV1, {
      daemonEpoch: 'v1-init',
      nowMs: () => Date.parse('2026-12-03T20:00:00+08:00'),
    });
    const pb1 = playoutV1.getSnapshot().playback!.playbackId;
    playoutV1.handleReport({
      playbackId: pb1,
      observation: { kind: 'checkpoint', positionMs: 120_000, playIntent: 'playing' },
    });
    dbV1.close();

    // 2. Test mid-migration failure rollback using production migration runner
    const brokenDir = path.join(dir, 'migrations-broken');
    const brokenDbPath = path.join(dir, 'broken.sqlite');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.copyFileSync(
      path.join(PROD_MIGRATIONS_DIR, '001_init.sql'),
      path.join(brokenDir, '001_init.sql'),
    );
    fs.writeFileSync(
      path.join(brokenDir, '002_broken.sql'),
      `
        CREATE TABLE partial_table_should_rollback (id TEXT PRIMARY KEY);
        INSERT INTO non_existent_table VALUES (1);
      `,
    );
    const brokenV1 = openDatabase(brokenDbPath, { migrationsDir: brokenDir, maxSupportedVersion: 1 });
    brokenV1.close();
    expect(() =>
      openDatabase(brokenDbPath, { migrationsDir: brokenDir, maxSupportedVersion: 2 }),
    ).toThrow();
    const verifyRolledBack = openRawDatabase(brokenDbPath, { readonly: true });
    expect(verifyRolledBack.pragma('user_version', { simple: true })).toBe(1);
    expect(
      verifyRolledBack
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'partial_table_should_rollback'")
        .get(),
    ).toBeUndefined();
    verifyRolledBack.close();

    // 3. Upgrade v1 DB to production v2 using 002_phase2_admin_and_campaigns.sql and populate Phase 2 rows
    const dbV2 = openDatabase(dbPath);
    expect(dbV2.pragma('user_version', { simple: true })).toBe(BINARY_SCHEMA_VERSION);
    const p2Repo = new Phase2Repository(dbV2);
    const v2Cfg = p2Repo.getActiveConfig(2000);
    expect(v2Cfg.revision).toBe(1);
    p2Repo.submitInbox(
      {
        submissionId: 'sub-v2-rollback',
        rawUrl: 'https://example.com/v2-item-3',
        senderLabel: '儿子',
      },
      2100,
    );
    p2Repo.linkInboxToItem('sub-v2-rollback', 'item-3', 'verified', 2200);
    const draft = p2Repo.saveCampaignDraft(
      {
        campaignId: 'camp-rollback',
        title: '回滚验证专题',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'item-1', expectedContentHash: SHA_1, shortTitle: 'E1', questionText: 'Q1', evidence: ['A'] },
          { episodeNo: 2, itemId: 'item-2', expectedContentHash: SHA_2, shortTitle: 'E2', questionText: 'Q2', evidence: ['B'] },
          { episodeNo: 3, itemId: 'item-3', expectedContentHash: SHA_3, shortTitle: 'E3', questionText: 'Q3', evidence: ['C'] },
        ],
      },
      2300,
    );
    p2Repo.publishCampaignRevision('camp-rollback', draft.revision, draft.editVersion, 2400);
    dbV2.close();

    // 4. Open the populated v2 DB with v1 last-good binary (openDatabase + EdgeRepository + PlayoutService + cleanup delete)
    const dbRollback = openDatabase(dbPath, { maxSupportedVersion: 1 });
    expect(dbRollback.pragma('user_version', { simple: true })).toBe(2);

    const repoRollback = new EdgeRepository(dbRollback);
    const playoutRollback = new PlayoutService(repoRollback, {
      daemonEpoch: 'v1-rollback',
      nowMs: () => Date.parse('2026-12-03T20:05:00+08:00'),
    });

    const snap = playoutRollback.getSnapshot();
    expect(snap.catalog).toHaveLength(3);
    expect(snap.continueWatching?.itemId).toBe('item-1');
    expect(snap.continueWatching?.positionMs).toBe(120_000);

    // Verify select + checkpoint + batch import + maintenance item deletion work cleanly against populated v2 schema
    const selRes = playoutRollback.handleSelect({
      commandId: 'cmd-rollback-select',
      daemonEpoch: 'v1-rollback',
      revision: snap.revision,
      itemId: 'item-2',
      startMode: 'fromStart',
    });
    expect(selRes.ok).toBe(true);
    if (!selRes.ok) throw new Error('Expected select ok');

    const cpRes = playoutRollback.handleReport({
      playbackId: selRes.playbackId,
      observation: { kind: 'checkpoint', positionMs: 33_000, playIntent: 'paused' },
    });
    expect(cpRes).toEqual({ accepted: true, stalePlayback: false, revisionBumped: false });
    expect(repoRollback.getContinueWatching()?.itemId).toBe('item-2');
    expect(repoRollback.getContinueWatching()?.positionMs).toBe(33_000);

    repoRollback.commitBatchItemsTransaction(
      [
        {
          itemId: 'item-4',
          sourceKey: 'local-authorized',
          externalKey: 'ep-4',
          title: '第四集（回滚期新入库）',
          series: '河道讲古',
          seriesOrder: 4,
          assetSha256: SHA_4,
          bytes: 5000,
          durationMs: 600_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
      ],
      3000,
    );

    // Maintenance cleanup of an unplayed item referenced by inbox & campaign_episodes must succeed (ON DELETE SET NULL)
    dbRollback.prepare('DELETE FROM items WHERE item_id = ?').run('item-3');

    // 5. backupDatabase MUST reject overwriting live DB / WAL / SHM, and succeed into backupDir
    const backupDir = path.join(dir, 'backup');
    await expect(backupDatabase(dbRollback, dbPath)).rejects.toThrow(UnsafeBackupDestinationError);
    await expect(backupDatabase(dbRollback, `${dbPath}-wal`)).rejects.toThrow(
      UnsafeBackupDestinationError,
    );
    await expect(
      backupDatabase(dbRollback, path.join(backupDir, '../laodou.sqlite'), {
        allowedBackupDir: backupDir,
      }),
    ).rejects.toThrow(UnsafeBackupDestinationError);

    const backupPath = path.join(backupDir, 'laodou-backup.sqlite');
    await backupDatabase(dbRollback, backupPath, { allowedBackupDir: backupDir });
    const backupDb = openRawDatabase(backupPath, { readonly: true });
    expect(backupDb.pragma('user_version', { simple: true })).toBe(2);
    const backedUpContinue = new EdgeRepository(backupDb).getContinueWatching();
    expect(backedUpContinue?.itemId).toBe('item-2');
    expect(backedUpContinue?.positionMs).toBe(33_000);
    backupDb.close();

    dbRollback.close();

    // 6. Re-open with v2 binary: Phase 2 rows survived v1 rollback and deleted item-3 is explicitly 'unavailable'
    const dbV2After = openDatabase(dbPath);
    const p2After = new Phase2Repository(dbV2After);
    expect(p2After.getActiveConfig(4000).revision).toBe(1);
    expect(p2After.getInboxItem('sub-v2-rollback')?.itemId).toBeNull();
    const afterView = p2After.getCampaignScheduleView('camp-rollback', 1, {
      nightId: '2026-12-05',
      localMinutes: 20 * 60,
    });
    expect(afterView?.episodes.map((e) => ({ no: e.episodeNo, itemId: e.itemId, status: e.status }))).toEqual([
      { no: 1, itemId: 'item-1', status: 'available' },
      { no: 2, itemId: 'item-2', status: 'available' },
      { no: 3, itemId: null, status: 'unavailable' },
    ]);
    dbV2After.close();
  });

  it('fails fast with UnsupportedSchemaVersionError on incompatible higher schema versions without modifying DB', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'incompatible.sqlite');

    const db = openDatabase(dbPath, { maxSupportedVersion: 1 });
    db.close();

    // Case A: Higher user_version without schema_meta
    const bumpNoMeta = openRawDatabase(dbPath);
    bumpNoMeta.pragma('user_version = 99');
    bumpNoMeta.close();

    expect(() => openDatabase(dbPath, { maxSupportedVersion: 1 })).toThrow(
      UnsupportedSchemaVersionError,
    );
    const verifyA = openRawDatabase(dbPath, { readonly: true });
    expect(verifyA.pragma('user_version', { simple: true })).toBe(99);
    verifyA.close();

    // Case B: Higher user_version with schema_meta declaring min_compatible_version = 3 > 1
    const bumpBreaking = openRawDatabase(dbPath);
    bumpBreaking.exec(`
      CREATE TABLE schema_meta (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        schema_version INTEGER NOT NULL,
        min_compatible_version INTEGER NOT NULL
      );
      INSERT INTO schema_meta (singleton_id, schema_version, min_compatible_version)
      VALUES (1, 3, 3);
    `);
    bumpBreaking.pragma('user_version = 3');
    bumpBreaking.close();

    expect(() => openDatabase(dbPath, { maxSupportedVersion: 1 })).toThrow(
      UnsupportedSchemaVersionError,
    );

    // Case C: Mismatched schema_meta.schema_version != user_version fails fast
    const bumpMismatch = openRawDatabase(dbPath);
    bumpMismatch.exec(`
      INSERT OR REPLACE INTO schema_meta (singleton_id, schema_version, min_compatible_version)
      VALUES (1, 2, 1);
    `);
    bumpMismatch.pragma('user_version = 3');
    bumpMismatch.close();

    expect(() => openDatabase(dbPath, { maxSupportedVersion: 1 })).toThrow(
      UnsupportedSchemaVersionError,
    );
  });
});
