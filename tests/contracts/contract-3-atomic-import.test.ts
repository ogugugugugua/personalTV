import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDaemonMessage, PROTOCOL_VERSION, serializeNdjsonMessage, type DaemonMessage } from '@laodou/contracts';
import {
  BatchImporter,
  BatchImportValidationError,
  EdgeRepository,
  ImportConflictError,
  MEDIA_VOLUME_MARKER_FILENAME,
  MediaProbeError,
  MediaVolumeError,
  openDatabase,
  sendAdminRequest,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';

function generateSampleMedia(
  destPath: string,
  freqHz: number,
  color: string,
  opts?: { pixFmt?: string; colorspace?: string; sar?: string; movflagsFaststart?: boolean },
): { sha256: string; bytes: number } {
  const pixFmt = opts?.pixFmt ?? 'yuv420p';
  const colorspace = opts?.colorspace ?? 'bt709';
  const vf = opts?.sar ? `setsar=${opts.sar}` : 'setsar=1/1';
  const args = [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=320x180:r=30:d=1`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${freqHz}:sample_rate=48000:duration=1`,
    '-vf',
    vf,
    '-c:v',
    'libx264',
    '-pix_fmt',
    pixFmt,
    '-colorspace',
    colorspace,
    '-color_primaries',
    colorspace,
    '-color_trc',
    colorspace,
    '-c:a',
    'aac',
    '-ac',
    '2',
    '-ar',
    '48000',
  ];
  if (opts?.movflagsFaststart !== false) {
    args.push('-movflags', '+faststart');
  }
  args.push(destPath);

  execFileSync('ffmpeg', args, { timeout: 15_000 });
  const buf = fs.readFileSync(destPath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.byteLength,
  };
}

function writeBatch(
  mediaRoot: string,
  batchId: string,
  items: Array<{
    sourceKey: string;
    externalKey: string;
    title: string;
    series?: string;
    order?: number;
    sha256: string;
    bytes: number;
    durationMs: number;
    srcFile?: string;
    corruptBytes?: boolean;
    symlink?: boolean;
  }>,
): void {
  const batchDir = path.join(mediaRoot, 'incoming', batchId);
  const filesDir = path.join(batchDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const manifestItems = items.map((item) => {
    const destFile = path.join(filesDir, `${item.sha256}.mp4`);
    if (item.symlink && item.srcFile) {
      fs.symlinkSync(item.srcFile, destFile);
    } else if (item.corruptBytes) {
      fs.writeFileSync(destFile, Buffer.from('not-a-valid-mp4-payload'));
    } else if (item.srcFile) {
      fs.copyFileSync(item.srcFile, destFile);
    }

    return {
      sourceKey: item.sourceKey,
      externalKey: item.externalKey,
      ...(item.series !== undefined ? { series: item.series } : {}),
      title: item.title,
      ...(item.order !== undefined ? { order: item.order } : {}),
      sha256: item.sha256,
      bytes: item.bytes,
      durationMs: item.durationMs,
      audio: {
        integratedLufs: -16.1,
        truePeakDbtp: -1.8,
        lraLu: 5.2,
      },
    };
  });

  fs.writeFileSync(
    path.join(batchDir, 'manifest.json'),
    JSON.stringify({
      manifestVersion: 1,
      batchId,
      profile: 'tv-sdr-v1',
      items: manifestItems,
    }),
  );
}

describe('Contract 3: atomic batch import, crash recovery & conflict guard', () => {
  const tempDirs: string[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];

  function makeShortTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-c3-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('keeps broken/non-conforming batches invisible, recovers cleanly from post-rename pre-fsync & pre-SQLite crashes across DB reopen, and rejects key conflicts', async () => {
    const dir = makeShortTempDir();
    const fixturesDir = path.join(dir, 'fixtures');
    const mediaRoot = path.join(dir, 'media');
    const dbPath = path.join(dir, 'state.sqlite');
    fs.mkdirSync(fixturesDir, { recursive: true });
    fs.mkdirSync(mediaRoot, { recursive: true });

    const mp4A = generateSampleMedia(path.join(fixturesDir, 'a.mp4'), 440, '0x141820');
    const mp4B = generateSampleMedia(path.join(fixturesDir, 'b.mp4'), 660, '0x1F2633');
    const mp4Conflict = generateSampleMedia(path.join(fixturesDir, 'c.mp4'), 880, '0x283142');
    const mp4BadColor = generateSampleMedia(path.join(fixturesDir, 'bad-color.mp4'), 500, '0x141820', {
      colorspace: 'smpte170m',
    });
    const mp4BadSar = generateSampleMedia(path.join(fixturesDir, 'bad-sar.mp4'), 520, '0x141820', {
      sar: '2/1',
    });
    const movFakeMp4 = generateSampleMedia(path.join(fixturesDir, 'bad-qt.mov'), 540, '0x141820', {
      movflagsFaststart: false,
    });

    const db1 = openDatabase(dbPath);
    const repo1 = new EdgeRepository(db1);
    repo1.upsertSource({
      sourceKey: 'local-authorized',
      displayName: 'Local',
      licenseState: 'offline_authorized',
      permissionNote: 'Authorized',
      createdAtMs: 1000,
    });
    repo1.upsertSource({
      sourceKey: 'official-only',
      displayName: 'Official',
      licenseState: 'official_player_only',
      permissionNote: 'Web only',
      createdAtMs: 1000,
    });

    const importer1 = new BatchImporter({
      mediaRoot,
      repository: repo1,
      volumeOptions: { expectedVolumeId: 'vol-test-01' },
      nowMs: () => 50_000,
    });

    // 1. Missing volume marker rejects import before touching DB or creating subdirs
    writeBatch(mediaRoot, 'batch-bad', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-1',
        title: '第一集',
        sha256: mp4A.sha256,
        bytes: mp4A.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'a.mp4'),
      },
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-2',
        title: '损坏文件',
        sha256: mp4B.sha256,
        bytes: 23,
        durationMs: 1000,
        corruptBytes: true,
      },
    ]);
    await expect(importer1.importBatch('batch-bad')).rejects.toThrow(MediaVolumeError);
    expect(fs.existsSync(path.join(mediaRoot, 'objects'))).toBe(false);

    // Add valid volume marker, then run corrupted 2-file batch -> ENTIRE batch must stay invisible!
    fs.writeFileSync(
      path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
      JSON.stringify({ volumeId: 'vol-test-01' }),
    );
    await expect(importer1.importBatch('batch-bad')).rejects.toThrow(BatchImportValidationError);
    expect(fs.readdirSync(path.join(mediaRoot, 'objects'))).toEqual([]);
    expect((db1.prepare('SELECT COUNT(*) AS cnt FROM items').get() as { cnt: number }).cnt).toBe(0);

    // Non-BT.709 color space & non-square SAR MUST be rejected before publish
    writeBatch(mediaRoot, 'batch-bad-color', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-bad-color',
        title: '非709色彩',
        sha256: mp4BadColor.sha256,
        bytes: mp4BadColor.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'bad-color.mp4'),
      },
    ]);
    await expect(importer1.importBatch('batch-bad-color')).rejects.toThrow(MediaProbeError);

    writeBatch(mediaRoot, 'batch-bad-sar', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-bad-sar',
        title: '非方形像素',
        sha256: mp4BadSar.sha256,
        bytes: mp4BadSar.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'bad-sar.mp4'),
      },
    ]);
    await expect(importer1.importBatch('batch-bad-sar')).rejects.toThrow(MediaProbeError);

    // QuickTime .mov (even renamed to <sha256>.mp4) MUST be rejected
    writeBatch(mediaRoot, 'batch-bad-qt', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-bad-qt',
        title: 'QuickTime伪装MP4',
        sha256: movFakeMp4.sha256,
        bytes: movFakeMp4.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'bad-qt.mov'),
      },
    ]);
    await expect(importer1.importBatch('batch-bad-qt')).rejects.toThrow(MediaProbeError);
    expect(fs.readdirSync(path.join(mediaRoot, 'objects'))).toEqual([]);

    // Non-offline_authorized source & symlink incoming file rejected
    writeBatch(mediaRoot, 'batch-unauth', [
      {
        sourceKey: 'official-only',
        externalKey: 'ep-unauth',
        title: '未授权离线',
        sha256: mp4A.sha256,
        bytes: mp4A.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'a.mp4'),
      },
    ]);
    await expect(importer1.importBatch('batch-unauth')).rejects.toThrow(BatchImportValidationError);

    writeBatch(mediaRoot, 'batch-symlink', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-sym',
        title: '软链测试',
        sha256: mp4A.sha256,
        bytes: mp4A.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'a.mp4'),
        symlink: true,
      },
    ]);
    await expect(importer1.importBatch('batch-symlink')).rejects.toThrow(BatchImportValidationError);
    expect(fs.readdirSync(path.join(mediaRoot, 'objects'))).toEqual([]);

    // 2. Crash strictly AFTER atomic rename and BEFORE fsync/SQLite commit, then close & reopen DB!
    writeBatch(mediaRoot, 'launch-01', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-1',
        title: '河水点解会转弯',
        series: '河道讲古',
        order: 1,
        sha256: mp4A.sha256,
        bytes: mp4A.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'a.mp4'),
      },
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-2',
        title: '泥沙点解会淤积',
        series: '河道讲古',
        order: 2,
        sha256: mp4B.sha256,
        bytes: mp4B.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'b.mp4'),
      },
    ]);

    await expect(
      importer1.importBatch('launch-01', {
        beforeFsync: () => {
          throw new Error('SIMULATED_CRASH_BEFORE_FSYNC_AND_COMMIT');
        },
      }),
    ).rejects.toThrow('SIMULATED_CRASH_BEFORE_FSYNC_AND_COMMIT');

    // Staging dir cleaned up in finally; objects moved; DB has 0 rows
    expect(fs.readdirSync(path.join(mediaRoot, '.staging'))).toEqual([]);
    expect(fs.existsSync(path.join(mediaRoot, 'objects', `${mp4A.sha256}.mp4`))).toBe(true);
    expect(fs.existsSync(path.join(mediaRoot, 'objects', `${mp4B.sha256}.mp4`))).toBe(true);
    expect((db1.prepare('SELECT COUNT(*) AS cnt FROM items').get() as { cnt: number }).cnt).toBe(0);
    db1.close();

    // Also verify crash between fsync and SQLite commit on a fresh DB connection, then reopen again!
    const db2 = openDatabase(dbPath);
    const repo2 = new EdgeRepository(db2);
    const importer2 = new BatchImporter({
      mediaRoot,
      repository: repo2,
      volumeOptions: { expectedVolumeId: 'vol-test-01' },
      nowMs: () => 55_000,
    });
    await expect(
      importer2.importBatch('launch-01', {
        beforeSqliteCommit: () => {
          throw new Error('SIMULATED_CRASH_AFTER_FSYNC_BEFORE_COMMIT');
        },
      }),
    ).rejects.toThrow('SIMULATED_CRASH_AFTER_FSYNC_BEFORE_COMMIT');
    expect((db2.prepare('SELECT COUNT(*) AS cnt FROM items').get() as { cnt: number }).cnt).toBe(0);
    db2.close();

    // Fresh DB + importer recovery -> fsyncs adopted objects and publishes strictly once!
    const db3 = openDatabase(dbPath);
    const repo3 = new EdgeRepository(db3);
    const importer3 = new BatchImporter({
      mediaRoot,
      repository: repo3,
      volumeOptions: { expectedVolumeId: 'vol-test-01' },
      nowMs: () => 60_000,
    });

    const recovered = await importer3.importBatch('launch-01');
    expect(recovered).toEqual({
      batchId: 'launch-01',
      insertedCount: 2,
      deduplicatedCount: 0,
    });
    db3.close();

    // Reopen DB from disk to confirm full durability, visibility, hashes, and idempotent repeat
    const db4 = openDatabase(dbPath);
    const repo4 = new EdgeRepository(db4);
    const importer4 = new BatchImporter({
      mediaRoot,
      repository: repo4,
      volumeOptions: { expectedVolumeId: 'vol-test-01' },
      nowMs: () => 65_000,
    });
    const catalog = repo4.listPlayableCatalog();
    expect(catalog.map((c) => c.assetSha256)).toEqual([mp4A.sha256, mp4B.sha256]);

    const idempotent = await importer4.importBatch('launch-01');
    expect(idempotent).toEqual({
      batchId: 'launch-01',
      insertedCount: 0,
      deduplicatedCount: 2,
    });
    expect((db4.prepare('SELECT COUNT(*) AS cnt FROM items').get() as { cnt: number }).cnt).toBe(2);

    // 3. Same (sourceKey, externalKey) with DIFFERENT content MUST fail with ImportConflictError
    writeBatch(mediaRoot, 'batch-conflict', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'ep-1',
        title: '篡改版第一集',
        sha256: mp4Conflict.sha256,
        bytes: mp4Conflict.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'c.mp4'),
      },
    ]);
    await expect(importer4.importBatch('batch-conflict')).rejects.toThrow(ImportConflictError);
    expect(fs.existsSync(path.join(mediaRoot, 'objects', `${mp4Conflict.sha256}.mp4`))).toBe(false);
    expect(repo4.findExistingItemByExternalKey('local-authorized', 'ep-1')?.assetSha256).toBe(mp4A.sha256);

    // 4. Multi-item batch sharing the same sha256 publishes 1 object + 2 distinct items cleanly
    writeBatch(mediaRoot, 'batch-shared-sha', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'shared-1',
        title: '同哈希条目一',
        sha256: mp4Conflict.sha256,
        bytes: mp4Conflict.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'c.mp4'),
      },
      {
        sourceKey: 'local-authorized',
        externalKey: 'shared-2',
        title: '同哈希条目二',
        sha256: mp4Conflict.sha256,
        bytes: mp4Conflict.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'c.mp4'),
      },
    ]);
    // Also verify mutating incoming file AFTER staging copy cannot corrupt verified object!
    const incomingReplacement = path.join(
      mediaRoot,
      'incoming',
      'batch-shared-sha',
      'files',
      `${mp4Conflict.sha256}.mp4`,
    );
    const sharedRes = await importer4.importBatch('batch-shared-sha', {
      afterStagingCopy: () => {
        fs.writeFileSync(incomingReplacement, Buffer.alloc(mp4Conflict.bytes, 0xff));
      },
    });
    expect(sharedRes).toEqual({
      batchId: 'batch-shared-sha',
      insertedCount: 2,
      deduplicatedCount: 0,
    });
    const publishedBuf = fs.readFileSync(
      path.join(mediaRoot, 'objects', `${mp4Conflict.sha256}.mp4`),
    );
    expect(createHash('sha256').update(publishedBuf).digest('hex')).toBe(mp4Conflict.sha256);
    // Uploader-replaced incoming file MUST be preserved intact on disk
    expect(fs.existsSync(incomingReplacement)).toBe(true);
    expect(fs.readFileSync(incomingReplacement)).toEqual(Buffer.alloc(mp4Conflict.bytes, 0xff));

    db4.close();
  });

  it('supports clean deployment via admin.sock authorize_source -> import_batch -> source revocation snapshot push and safe backup_db', async () => {
    const dir = makeShortTempDir();
    const fixturesDir = path.join(dir, 'fixtures');
    const mediaRoot = path.join(dir, 'media');
    const dbPath = path.join(dir, 'state.sqlite');
    const backupDir = path.join(dir, 'backups');
    const controlSock = path.join(dir, 'run', 'control.sock');
    const adminSock = path.join(dir, 'run', 'admin.sock');
    fs.mkdirSync(fixturesDir, { recursive: true });
    fs.mkdirSync(mediaRoot, { recursive: true });
    fs.writeFileSync(path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME), 'vol-live');

    const mp4A = generateSampleMedia(path.join(fixturesDir, 'a.mp4'), 440, '0x141820');
    writeBatch(mediaRoot, 'live-01', [
      {
        sourceKey: 'local-authorized',
        externalKey: 'live-ep-1',
        title: '实时导入片目',
        sha256: mp4A.sha256,
        bytes: mp4A.bytes,
        durationMs: 1000,
        srcFile: path.join(fixturesDir, 'a.mp4'),
      },
    ]);

    // Clean start: empty DB (0 sources, 0 items)
    const daemon = await startEdgeDaemon({
      dbPath,
      backupDir,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      volumeOptions: { expectedVolumeId: 'vol-live' },
    });
    runtimes.push(daemon);

    // Importing BEFORE source authorization fails cleanly
    await expect(
      sendAdminRequest(adminSock, {
        method: 'import_batch',
        requestId: 'adm-pre',
        batchId: 'live-01',
      }),
    ).rejects.toThrow(/Unknown sourceKey/);

    // Attach Kiosk before import (catalog is empty, playback is null)
    const kioskSock = net.createConnection(controlSock);
    const received: DaemonMessage[] = [];
    let buf = '';
    kioskSock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        const parsed = parseDaemonMessage(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        if (parsed.ok) received.push(parsed.value);
      }
    });

    await new Promise<void>((resolve) => kioskSock.once('connect', () => resolve()));
    kioskSock.write(
      serializeNdjsonMessage({
        method: 'attach',
        requestId: 'req-1',
        protocolVersion: PROTOCOL_VERSION,
      }),
    );

    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      const poll = setInterval(() => {
        if (received.some((m) => m.type === 'attach_ack')) {
          clearInterval(poll);
          resolve();
        } else if (Date.now() - start > 2_000) {
          clearInterval(poll);
          reject(new Error('Timed out waiting for attach_ack'));
        }
      }, 10);
    });

    // Authorize source through official admin.sock RPC (clean deployment flow)
    const authRes = await sendAdminRequest(adminSock, {
      method: 'authorize_source',
      requestId: 'adm-auth',
      sourceKey: 'local-authorized',
      displayName: '客厅本地授权片库',
      licenseState: 'offline_authorized',
      permissionNote: '创作者授权离线放映',
    });
    expect(authRes).toEqual({
      sourceKey: 'local-authorized',
      licenseState: 'offline_authorized',
    });

    const importRes = await sendAdminRequest(adminSock, {
      method: 'import_batch',
      requestId: 'adm-1',
      batchId: 'live-01',
    });
    expect(importRes).toEqual({
      batchId: 'live-01',
      insertedCount: 1,
      deduplicatedCount: 0,
    });

    const pushedSnapshot = await new Promise<DaemonMessage>((resolve, reject) => {
      const start = Date.now();
      const poll = setInterval(() => {
        const found = received.find(
          (m) => m.type === 'snapshot' && m.snapshot.catalog.length === 1,
        );
        if (found) {
          clearInterval(poll);
          resolve(found);
        } else if (Date.now() - start > 2_000) {
          clearInterval(poll);
          reject(new Error('Timed out waiting for snapshot push after import_batch'));
        }
      }, 10);
    });

    if (pushedSnapshot.type !== 'snapshot') throw new Error('Expected snapshot');
    expect(pushedSnapshot.snapshot.catalog).toHaveLength(1);
    expect(pushedSnapshot.snapshot.catalog[0]?.assetSha256).toBe(mp4A.sha256);
    expect(pushedSnapshot.snapshot.playback?.itemId).toBe(pushedSnapshot.snapshot.catalog[0]?.itemId);

    // P0-2 (R2): Revoking an active source immediately drops unauthorized items/playback and pushes snapshot
    const revokeRes = await sendAdminRequest(adminSock, {
      method: 'authorize_source',
      requestId: 'adm-revoke',
      sourceKey: 'local-authorized',
      displayName: '客厅本地授权片库',
      licenseState: 'pending_review',
      permissionNote: '临时撤权复核',
    });
    expect(revokeRes).toEqual({
      sourceKey: 'local-authorized',
      licenseState: 'pending_review',
    });

    const revokedSnapshot = await new Promise<DaemonMessage>((resolve, reject) => {
      const start = Date.now();
      const poll = setInterval(() => {
        const found = received.find(
          (m) =>
            m.type === 'snapshot' &&
            m.snapshot.revision > pushedSnapshot.snapshot.revision,
        );
        if (found) {
          clearInterval(poll);
          resolve(found);
        } else if (Date.now() - start > 2_000) {
          clearInterval(poll);
          reject(new Error('Timed out waiting for snapshot push after source revocation'));
        }
      }, 10);
    });
    if (revokedSnapshot.type !== 'snapshot') throw new Error('Expected snapshot');
    expect(revokedSnapshot.snapshot.catalog).toEqual([]);
    expect(revokedSnapshot.snapshot.playback).toBeNull();

    // P0-3 & P1-1 (R2): backup_db rejects active DB, WAL, escapes, and does NOT create outside dirs
    await expect(
      sendAdminRequest(adminSock, {
        method: 'backup_db',
        requestId: 'adm-bk-live',
        destPath: dbPath,
      }),
    ).rejects.toThrow(/must reside inside|Refusing to overwrite/);

    const nonExistentOutsideDir = path.join(dir, 'outside-should-not-exist');
    await expect(
      sendAdminRequest(adminSock, {
        method: 'backup_db',
        requestId: 'adm-bk-escape',
        destPath: path.join(nonExistentOutsideDir, 'escape.sqlite'),
      }),
    ).rejects.toThrow(/must reside inside/);
    expect(fs.existsSync(nonExistentOutsideDir)).toBe(false);

    await expect(
      sendAdminRequest(adminSock, {
        method: 'backup_db',
        requestId: 'adm-bk-wal',
        destPath: path.join(backupDir, '../state.sqlite-wal'),
      }),
    ).rejects.toThrow(/must reside inside|Refusing to overwrite/);

    // Valid backup inside backupDir succeeds
    const validBackupPath = path.join(backupDir, 'snap-01.sqlite');
    const bkRes = await sendAdminRequest(adminSock, {
      method: 'backup_db',
      requestId: 'adm-bk-ok',
      destPath: validBackupPath,
    });
    expect(fs.existsSync(String(bkRes.destPath))).toBe(true);

    kioskSock.destroy();
  });
});
