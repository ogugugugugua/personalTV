import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  backupDatabase,
  BINARY_SCHEMA_VERSION,
  EdgeRepository,
  openDatabase,
  openRawDatabase,
  PlayoutService,
  resolveDefaultMigrationsDir,
  UnsafeBackupDestinationError,
  UnsupportedSchemaVersionError,
} from '@laodou/edge-daemon';

const SHA_1 = 'a'.repeat(64);
const SHA_2 = 'b'.repeat(64);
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

  it('runs production additive v2 migration, keeps v1 last-good reads/writes working, rolls back failed migrations cleanly, and protects live DB on backup', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'laodou.sqlite');
    const migrationsV2Dir = path.join(dir, 'migrations-v2');
    fs.mkdirSync(migrationsV2Dir, { recursive: true });
    fs.copyFileSync(
      path.join(PROD_MIGRATIONS_DIR, '001_init.sql'),
      path.join(migrationsV2Dir, '001_init.sql'),
    );
    fs.writeFileSync(
      path.join(migrationsV2Dir, '002_v2_expand.sql'),
      `
        ALTER TABLE items ADD COLUMN campaign_tag TEXT;
        CREATE TABLE campaign_revisions (
          revision_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE schema_meta (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          schema_version INTEGER NOT NULL,
          min_compatible_version INTEGER NOT NULL
        );
        INSERT INTO schema_meta (singleton_id, schema_version, min_compatible_version)
        VALUES (1, 2, 1);
      `,
    );

    // 1. Initialize real v1 database via production openDatabase and seed catalog + progress
    const dbV1 = openDatabase(dbPath);
    expect(dbV1.pragma('user_version', { simple: true })).toBe(BINARY_SCHEMA_VERSION);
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

    // 3. Upgrade v1 DB to v2 using production openDatabase migration runner
    const dbV2 = openDatabase(dbPath, {
      migrationsDir: migrationsV2Dir,
      maxSupportedVersion: 2,
    });
    expect(dbV2.pragma('user_version', { simple: true })).toBe(2);
    dbV2.close();

    // 4. Open the v2 DB with v1 last-good binary (openDatabase + EdgeRepository + PlayoutService)
    const dbRollback = openDatabase(dbPath, { maxSupportedVersion: 1 });
    expect(dbRollback.pragma('user_version', { simple: true })).toBe(2);

    const repoRollback = new EdgeRepository(dbRollback);
    const playoutRollback = new PlayoutService(repoRollback, {
      daemonEpoch: 'v1-rollback',
      nowMs: () => Date.parse('2026-12-03T20:05:00+08:00'),
    });

    const snap = playoutRollback.getSnapshot();
    expect(snap.catalog).toHaveLength(2);
    expect(snap.continueWatching?.itemId).toBe('item-1');
    expect(snap.continueWatching?.positionMs).toBe(120_000);

    // Verify select + checkpoint write paths work cleanly against v2 schema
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
  });

  it('fails fast with UnsupportedSchemaVersionError on incompatible higher schema versions without modifying DB', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'incompatible.sqlite');

    const db = openDatabase(dbPath);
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
  });
});
