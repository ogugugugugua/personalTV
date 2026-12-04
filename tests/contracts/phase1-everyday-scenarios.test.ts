import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseDaemonMessage,
  PROTOCOL_VERSION,
  serializeNdjsonMessage,
  type ClientMessage,
  type DaemonMessage,
} from '@laodou/contracts';
import { createInitialKioskState, reduceKioskState } from '@laodou/domain';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  openDatabase,
  sendAdminRequest,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';
import { prepareMediaBatch } from '@laodou/prepare-media';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const PREPARE_MEDIA_BIN = path.join(REPO_ROOT, 'tools/media/prepare-media');
const EDGE_ADMIN_JS = path.join(REPO_ROOT, 'apps/edge-daemon/dist/cli/edge-admin.js');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

class NdjsonTestClient {
  readonly socket: net.Socket;
  private buffer = '';
  private readonly queue: DaemonMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: DaemonMessage) => boolean;
    resolve: (msg: DaemonMessage) => void;
    reject: (err: Error) => void;
  }> = [];
  private closedError: Error | null = null;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      while (true) {
        const idx = this.buffer.indexOf('\n');
        if (idx === -1) break;
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        const parsed = parseDaemonMessage(line);
        if (!parsed.ok) {
          this.failAll(new Error(`Invalid daemon message: ${parsed.error}`));
          return;
        }
        this.dispatch(parsed.value);
      }
    });
    socket.on('close', () => {
      this.failAll(new Error('Socket closed'));
    });
    socket.on('error', (err) => {
      this.failAll(err);
    });
  }

  static connect(socketPath: string): Promise<NdjsonTestClient> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      sock.once('connect', () => resolve(new NdjsonTestClient(sock)));
      sock.once('error', reject);
    });
  }

  private dispatch(msg: DaemonMessage): void {
    const idx = this.waiters.findIndex((w) => w.predicate(msg));
    if (idx !== -1) {
      const waiter = this.waiters.splice(idx, 1)[0]!;
      waiter.resolve(msg);
      return;
    }
    this.queue.push(msg);
  }

  private failAll(err: Error): void {
    this.closedError = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  send(msg: ClientMessage): void {
    this.socket.write(serializeNdjsonMessage(msg));
  }

  waitFor(predicate: (msg: DaemonMessage) => boolean, timeoutMs = 5_000): Promise<DaemonMessage> {
    const queuedIdx = this.queue.findIndex(predicate);
    if (queuedIdx !== -1) {
      return Promise.resolve(this.queue.splice(queuedIdx, 1)[0]!);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for daemon message (${timeoutMs}ms)`));
      }, timeoutMs);

      const wrappedResolve = (msg: DaemonMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };

      this.waiters.push({ predicate, resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

function setupPinnedMediaVolume(mediaRoot: string, volumeId = 'vol-p1'): void {
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.writeFileSync(
    path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
    JSON.stringify({ volumeId }),
  );
}

function createSampleMp4(
  destPath: string,
  opts?: { color?: string; freqHz?: number; tagColorBt709?: boolean },
): void {
  const color = opts?.color ?? '#224466';
  const freqHz = opts?.freqHz ?? 440;
  const tagBt709 = opts?.tagColorBt709 ?? true;
  const args = [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=320x180:r=30:d=2`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${freqHz}:sample_rate=48000:duration=2`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    ...(tagBt709
      ? ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709']
      : []),
    '-c:a',
    'aac',
    '-ac',
    '2',
    '-ar',
    '48000',
    destPath,
  ];
  execFileSync('ffmpeg', args, { stdio: 'pipe', timeout: 20_000 });
}

describe('Phase 1 everyday edge-case scenarios', () => {
  const tempDirs: string[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];
  const clients: NdjsonTestClient[] = [];

  function makeShortTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-e-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (clients.length > 0) {
      clients.pop()!.close();
    }
    while (runtimes.length > 0) {
      await runtimes.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('cold starts cleanly with empty catalog, guards empty Kiosk FSM & select errors, and auto-starts playback on first live batch import', async () => {
    const dir = makeShortTempDir();
    const dbPath = path.join(dir, 'state.sqlite');
    const mediaRoot = path.join(dir, 'media');
    const runDir = path.join(dir, 'run');
    const controlSock = path.join(runDir, 'control.sock');
    const adminSock = path.join(runDir, 'admin.sock');
    const srcClip = path.join(dir, 'first-clip.mp4');

    setupPinnedMediaVolume(mediaRoot, 'vol-cold');
    createSampleMp4(srcClip, { tagColorBt709: true });

    let fakeNow = 5_000_000;
    const daemon = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-cold',
      volumeOptions: { expectedVolumeId: 'vol-cold', requireMountpoint: false },
      nowMs: () => fakeNow,
    });
    runtimes.push(daemon);

    expect(daemon.repository.getAppState().playIntent).toBe('idle');
    expect(daemon.repository.getAppState().currentPlaybackId).toBeNull();

    const client = await NdjsonTestClient.connect(controlSock);
    clients.push(client);
    client.send({ method: 'attach', requestId: 'req-attach-1', protocolVersion: PROTOCOL_VERSION });
    const attachAck = await client.waitFor(
      (m) => m.type === 'attach_ack' && m.requestId === 'req-attach-1',
    );
    if (attachAck.type !== 'attach_ack') throw new Error('Expected attach_ack');

    expect(attachAck.snapshot.revision).toBe(1);
    expect(attachAck.snapshot.catalog).toEqual([]);
    expect(attachAck.snapshot.continueWatching).toBeNull();
    expect(attachAck.snapshot.playback).toBeNull();

    // Verify Kiosk domain FSM stays safe when catalog & playback are completely empty
    let fsm = reduceKioskState(createInitialKioskState(), {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      snapshot: attachAck.snapshot,
      isAttachResponse: true,
      nowMonoMs: 1_000,
      nowWallMs: fakeNow,
    }).state;

    const okEmpty = reduceKioskState(fsm, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 1_100,
      nowWallMs: fakeNow,
    });
    expect(okEmpty.effects.some((e) => e.type === 'SET_PLAY_INTENT')).toBe(false);
    fsm = reduceKioskState(okEmpty.state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 1_150,
      nowWallMs: fakeNow,
    }).state;

    const leftEmpty = reduceKioskState(fsm, {
      type: 'KEY_DOWN',
      key: 'LEFT',
      nowMonoMs: 1_200,
      nowWallMs: fakeNow,
    });
    expect(leftEmpty.effects.some((e) => e.type === 'SEEK_RELATIVE')).toBe(false);
    fsm = reduceKioskState(leftEmpty.state, {
      type: 'KEY_UP',
      key: 'LEFT',
      nowMonoMs: 1_250,
      nowWallMs: fakeNow,
    }).state;

    const openShelf = reduceKioskState(fsm, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 1_300,
      nowWallMs: fakeNow,
    });
    expect(openShelf.state.surface).toBe('shelf');
    expect(openShelf.state.shelfFocusId).toBeNull();
    fsm = reduceKioskState(openShelf.state, {
      type: 'KEY_UP',
      key: 'UP',
      nowMonoMs: 1_350,
      nowWallMs: fakeNow,
    }).state;

    const downEmpty = reduceKioskState(fsm, {
      type: 'KEY_DOWN',
      key: 'DOWN',
      nowMonoMs: 1_400,
      nowWallMs: fakeNow,
    });
    expect(downEmpty.state.shelfFocusId).toBeNull();
    fsm = reduceKioskState(downEmpty.state, {
      type: 'KEY_UP',
      key: 'DOWN',
      nowMonoMs: 1_450,
      nowWallMs: fakeNow,
    }).state;

    const okShelfEmpty = reduceKioskState(fsm, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 1_500,
      nowWallMs: fakeNow,
    });
    expect(okShelfEmpty.effects.some((e) => e.type === 'REQUEST_SELECT')).toBe(false);
    fsm = reduceKioskState(okShelfEmpty.state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 1_550,
      nowWallMs: fakeNow,
    }).state;

    fsm = reduceKioskState(fsm, {
      type: 'KEY_DOWN',
      key: 'BACK',
      nowMonoMs: 1_600,
      nowWallMs: fakeNow,
    }).state;
    const closeShelf = reduceKioskState(fsm, {
      type: 'KEY_UP',
      key: 'BACK',
      nowMonoMs: 1_700,
      nowWallMs: fakeNow,
    });
    expect(closeShelf.state.surface).toBe('playing');

    // Selecting a nonexistent item over control.sock fails with ITEM_NOT_FOUND and keeps revision unchanged
    client.send({
      method: 'select',
      requestId: 'req-missing-select',
      commandId: 'cmd-missing-1',
      daemonEpoch: 'epoch-cold',
      revision: 1,
      itemId: 'item-does-not-exist',
      startMode: 'fromStart',
    });
    const selectErr = await client.waitFor(
      (m) => m.type === 'error' && m.requestId === 'req-missing-select',
    );
    expect(selectErr.type === 'error' && selectErr.error.code).toBe('ITEM_NOT_FOUND');
    expect(daemon.playoutService.getRevision()).toBe(1);

    // Prepare first real batch into incoming/ and authorize + import live via admin.sock
    fakeNow = 5_010_000;
    const incomingDir = path.join(mediaRoot, 'incoming');
    await prepareMediaBatch(
      {
        batchId: 'cold-first-01',
        outDir: incomingDir,
        items: [
          {
            inputPath: srcClip,
            sourceKey: 'local-auth',
            externalKey: 'first-ep-01',
            title: '冷启动第一集',
          },
        ],
      },
      { preset: 'ultrafast', crf: 28 },
    );

    await sendAdminRequest(adminSock, {
      method: 'authorize_source',
      requestId: 'adm-auth-1',
      sourceKey: 'local-auth',
      displayName: '本地授权库',
      licenseState: 'offline_authorized',
      permissionNote: 'First batch cold boot test',
    });
    await sendAdminRequest(adminSock, {
      method: 'import_batch',
      requestId: 'adm-import-1',
      batchId: 'cold-first-01',
    });

    const livePush = await client.waitFor(
      (m) => m.type === 'snapshot' && m.snapshot.catalog.length === 1 && m.snapshot.playback !== null,
    );
    if (livePush.type !== 'snapshot') throw new Error('Expected live snapshot push');

    expect(livePush.snapshot.revision).toBeGreaterThanOrEqual(2);
    expect(livePush.snapshot.playback?.playIntent).toBe('playing');
    expect(livePush.snapshot.playback?.manualOwnership).toBe(false);
    expect(livePush.snapshot.playback?.resumePositionMs).toBe(0);

    const autoStartRow = daemon.db
      .prepare(`SELECT kind, origin, item_id FROM events WHERE kind = 'auto_start' ORDER BY occurred_at_ms DESC LIMIT 1`)
      .get() as { kind: string; origin: string; item_id: string } | undefined;
    expect(autoStartRow).toEqual({
      kind: 'auto_start',
      origin: 'auto_playout',
      item_id: livePush.snapshot.playback!.itemId,
    });
  }, 30_000);

  it('clamps overshooting checkpoints, preserves lastSuccessfulPlayMs when paused, differentiates resume vs fromStart, and clears progress on wrap-around ended', async () => {
    const dir = makeShortTempDir();
    const dbPath = path.join(dir, 'state.sqlite');
    const mediaRoot = path.join(dir, 'media');
    const runDir = path.join(dir, 'run');
    const controlSock = path.join(runDir, 'control.sock');
    const adminSock = path.join(runDir, 'admin.sock');
    setupPinnedMediaVolume(mediaRoot, 'vol-playout');

    const seedDb = openDatabase(dbPath);
    try {
      seedDb
        .prepare(
          `INSERT INTO sources (source_key, display_name, license_state, permission_note, created_at_ms)
           VALUES ('local-auth', 'Local', 'offline_authorized', 'Owned', 1000)`,
        )
        .run();
      seedDb
        .prepare(
          `INSERT INTO items (
             item_id, source_key, external_key, title, series, series_order,
             asset_sha256, bytes, duration_ms, integrated_lufs, true_peak_dbtp, ready_state, imported_at_ms
           ) VALUES
             ('item-1', 'local-auth', 'ep-1', '第一集', '系列甲', 1, ?, 1024, 120000, -16.0, -1.8, 'ready', 1000),
             ('item-2', 'local-auth', 'ep-2', '第二集', '系列甲', 2, ?, 1024, 180000, -16.0, -1.8, 'ready', 2000)`,
        )
        .run(SHA_A, SHA_B);
    } finally {
      seedDb.close();
    }

    let fakeNow = 10_000_000;
    const daemon = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-playout',
      volumeOptions: { expectedVolumeId: 'vol-playout', requireMountpoint: false },
      nowMs: () => fakeNow,
    });
    runtimes.push(daemon);

    expect(daemon.repository.getAppState().lastSuccessfulPlayMs).toBe(10_000_000);

    const client = await NdjsonTestClient.connect(controlSock);
    clients.push(client);
    client.send({ method: 'attach', requestId: 'a1', protocolVersion: PROTOCOL_VERSION });
    const attachAck = await client.waitFor((m) => m.type === 'attach_ack');
    if (attachAck.type !== 'attach_ack') throw new Error('Expected attach_ack');

    const pb1 = attachAck.snapshot.playback!.playbackId;
    expect(attachAck.snapshot.playback?.itemId).toBe('item-1');

    // 1) Playing checkpoint saves exact position and updates lastSuccessfulPlayMs without bumping revision
    fakeNow = 10_045_000;
    client.send({
      method: 'report',
      requestId: 'r-cp-1',
      playbackId: pb1,
      seq: 1,
      observation: { kind: 'checkpoint', positionMs: 45_000, playIntent: 'playing' },
    });
    const cpAck1 = await client.waitFor((m) => m.type === 'report_ack' && m.requestId === 'r-cp-1');
    expect(cpAck1.type === 'report_ack' && cpAck1.accepted).toBe(true);
    expect(daemon.playoutService.getRevision()).toBe(1);
    expect(daemon.repository.getContinueWatching()?.positionMs).toBe(45_000);
    expect(daemon.repository.getAppState().lastSuccessfulPlayMs).toBe(10_045_000);

    // 2) Overshooting paused checkpoint clamps to item durationMs (120_000) and does NOT bump lastSuccessfulPlayMs
    fakeNow = 10_050_000;
    client.send({
      method: 'report',
      requestId: 'r-cp-2',
      playbackId: pb1,
      seq: 2,
      observation: { kind: 'checkpoint', positionMs: 999_999, playIntent: 'paused' },
    });
    const cpAck2 = await client.waitFor((m) => m.type === 'report_ack' && m.requestId === 'r-cp-2');
    expect(cpAck2.type === 'report_ack' && cpAck2.accepted).toBe(true);
    expect(daemon.repository.getContinueWatching()?.positionMs).toBe(120_000);
    const pausedState = daemon.repository.getAppState();
    expect(pausedState.playIntent).toBe('paused');
    expect(pausedState.resumePositionMs).toBe(120_000);
    expect(pausedState.lastSuccessfulPlayMs).toBe(10_045_000);

    // 3) Select item-2 -> then re-select item-1 with 'resume' (120_000ms) -> then 'fromStart' (0ms)
    fakeNow = 10_060_000;
    client.send({
      method: 'select',
      requestId: 'sel-2',
      commandId: 'cmd-sel-2',
      daemonEpoch: 'epoch-playout',
      revision: 1,
      itemId: 'item-2',
      startMode: 'fromStart',
    });
    const push2 = await client.waitFor((m) => m.type === 'snapshot' && m.snapshot.revision === 2);
    if (push2.type !== 'snapshot') throw new Error('Expected snapshot rev 2');
    expect(push2.snapshot.playback?.itemId).toBe('item-2');
    expect(push2.snapshot.playback?.resumePositionMs).toBe(0);

    fakeNow = 10_070_000;
    client.send({
      method: 'select',
      requestId: 'sel-1-resume',
      commandId: 'cmd-sel-1-resume',
      daemonEpoch: 'epoch-playout',
      revision: 2,
      itemId: 'item-1',
      startMode: 'resume',
    });
    const push3 = await client.waitFor((m) => m.type === 'snapshot' && m.snapshot.revision === 3);
    if (push3.type !== 'snapshot') throw new Error('Expected snapshot rev 3');
    expect(push3.snapshot.playback?.itemId).toBe('item-1');
    expect(push3.snapshot.playback?.resumePositionMs).toBe(120_000);
    expect(push3.snapshot.playback?.manualOwnership).toBe(true);

    fakeNow = 10_080_000;
    client.send({
      method: 'select',
      requestId: 'sel-1-start',
      commandId: 'cmd-sel-1-start',
      daemonEpoch: 'epoch-playout',
      revision: 3,
      itemId: 'item-1',
      startMode: 'fromStart',
    });
    const push4 = await client.waitFor((m) => m.type === 'snapshot' && m.snapshot.revision === 4);
    if (push4.type !== 'snapshot') throw new Error('Expected snapshot rev 4');
    expect(push4.snapshot.playback?.itemId).toBe('item-1');
    expect(push4.snapshot.playback?.resumePositionMs).toBe(0);
    expect(push4.snapshot.playback?.manualOwnership).toBe(true);

    // 4) Ending item-1 deletes play_progress for item-1 (continueWatching === null) & auto-advances to item-2
    fakeNow = 10_090_000;
    client.send({
      method: 'report',
      requestId: 'rep-end-1',
      playbackId: push4.snapshot.playback!.playbackId,
      seq: 3,
      observation: { kind: 'ended', positionMs: 120_000 },
    });
    const push5 = await client.waitFor((m) => m.type === 'snapshot' && m.snapshot.revision === 5);
    if (push5.type !== 'snapshot') throw new Error('Expected snapshot rev 5');
    expect(push5.snapshot.continueWatching).toBeNull();
    expect(push5.snapshot.playback?.itemId).toBe('item-2');
    expect(push5.snapshot.playback?.manualOwnership).toBe(false);
    expect(push5.snapshot.playback?.resumePositionMs).toBe(0);

    // 5) Ending last catalog item-2 wraps cleanly back to item-1 at 0ms
    fakeNow = 10_100_000;
    client.send({
      method: 'report',
      requestId: 'rep-end-2',
      playbackId: push5.snapshot.playback!.playbackId,
      seq: 4,
      observation: { kind: 'ended', positionMs: 180_000 },
    });
    const push6 = await client.waitFor((m) => m.type === 'snapshot' && m.snapshot.revision === 6);
    if (push6.type !== 'snapshot') throw new Error('Expected snapshot rev 6');
    expect(push6.snapshot.playback?.itemId).toBe('item-1');
    expect(push6.snapshot.playback?.manualOwnership).toBe(false);
    expect(push6.snapshot.playback?.resumePositionMs).toBe(0);
  });

  it('exercises prepare-media CLI --plan multi-item batch, --key=value flags, assumeSdrColor, duplicate refusal, and invalid-arg exit codes', () => {
    const dir = makeShortTempDir();
    const untaggedClip = path.join(dir, 'untagged.mp4');
    const bt709Clip = path.join(dir, 'bt709.mp4');
    const outDir = path.join(dir, 'out');
    const badJsonPath = path.join(dir, 'bad-plan.json');
    const planPath = path.join(dir, 'batch-plan.json');

    createSampleMp4(untaggedClip, { color: '#335577', freqHz: 440, tagColorBt709: false });
    createSampleMp4(bt709Clip, { color: '#775533', freqHz: 880, tagColorBt709: true });
    fs.writeFileSync(badJsonPath, '{ not-valid-json', 'utf8');

    // 1) CLI help & invalid arguments exit codes
    const helpRes = spawnSync(PREPARE_MEDIA_BIN, ['--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stderr).toContain('Usage:');

    const noArgsRes = spawnSync(PREPARE_MEDIA_BIN, [], { encoding: 'utf8', timeout: 10_000 });
    expect(noArgsRes.status).toBe(1);
    expect(noArgsRes.stderr).toContain('Usage:');

    const missingTitleRes = spawnSync(
      PREPARE_MEDIA_BIN,
      ['--batch-id=b1', `--out-dir=${outDir}`, `--input=${bt709Clip}`, '--source-key=s1', '--external-key=e1'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(missingTitleRes.status).toBe(1);
    expect(missingTitleRes.stderr).toContain('Usage:');

    const badJsonRes = spawnSync(PREPARE_MEDIA_BIN, [`--plan=${badJsonPath}`], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(badJsonRes.status).toBe(1);
    expect(badJsonRes.stderr).toContain('prepare-media failed:');

    // 2) Real multi-item --plan with --preset=ultrafast --crf=28 and untagged assumeSdrColor: 'bt709'
    fs.writeFileSync(
      planPath,
      JSON.stringify(
        {
          batchId: 'cli-plan-01',
          outDir,
          items: [
            {
              inputPath: untaggedClip,
              sourceKey: 'local-auth',
              externalKey: 'plan-ep-1',
              title: '计划集一',
              series: '日常测试集',
              order: 1,
              assumeSdrColor: 'bt709',
            },
            {
              inputPath: bt709Clip,
              sourceKey: 'local-auth',
              externalKey: 'plan-ep-2',
              title: '计划集二',
              series: '日常测试集',
              order: 2,
            },
          ],
        },
        null,
        2,
      ),
    );

    const okRes = spawnSync(
      PREPARE_MEDIA_BIN,
      [`--plan=${planPath}`, '--preset=ultrafast', '--crf=28'],
      { encoding: 'utf8', timeout: 45_000 },
    );
    expect(okRes.status).toBe(0);
    const parsedOut = JSON.parse(okRes.stdout) as {
      batchDir: string;
      manifestPath: string;
      manifest: {
        batchId: string;
        items: Array<{
          externalKey: string;
          series?: string | null;
          order?: number;
          sha256: string;
          audio: { integratedLufs: number; truePeakDbtp: number };
        }>;
      };
    };
    expect(parsedOut.manifest.batchId).toBe('cli-plan-01');
    expect(parsedOut.manifest.items).toHaveLength(2);
    expect(parsedOut.manifest.items[0]!.series).toBe('日常测试集');
    expect(parsedOut.manifest.items[0]!.order).toBe(1);
    expect(parsedOut.manifest.items[1]!.order).toBe(2);
    for (const item of parsedOut.manifest.items) {
      expect(fs.existsSync(path.join(parsedOut.batchDir, 'files', `${item.sha256}.mp4`))).toBe(true);
      expect(item.audio.integratedLufs).toBeGreaterThanOrEqual(-17.0);
      expect(item.audio.integratedLufs).toBeLessThanOrEqual(-15.0);
      expect(item.audio.truePeakDbtp).toBeLessThanOrEqual(-1.5);
    }

    // 3) Re-running same --plan MUST fail cleanly without touching existing manifest bytes
    const manifestBytesBefore = fs.readFileSync(parsedOut.manifestPath);
    const dupRes = spawnSync(
      PREPARE_MEDIA_BIN,
      [`--plan=${planPath}`, '--preset=ultrafast', '--crf=28'],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(dupRes.status).toBe(1);
    expect(dupRes.stderr).toMatch(/already exists/i);
    expect(fs.readFileSync(parsedOut.manifestPath)).toEqual(manifestBytesBefore);
  }, 60_000);

  it('executes edge-admin CLI subprocess end-to-end (authorize-source -> import -> backup) and rejects bad args or out-of-bounds backups', async () => {
    const dir = makeShortTempDir();
    const dbPath = path.join(dir, 'state.sqlite');
    const mediaRoot = path.join(dir, 'media');
    const backupDir = path.join(dir, 'backups');
    const outsideDir = path.join(dir, 'outside');
    const runDir = path.join(dir, 'run');
    const controlSock = path.join(runDir, 'control.sock');
    const adminSock = path.join(runDir, 'admin.sock');
    const srcClip = path.join(dir, 'admin-cli-src.mp4');

    fs.mkdirSync(outsideDir, { recursive: true });
    setupPinnedMediaVolume(mediaRoot, 'vol-cli');
    createSampleMp4(srcClip, { tagColorBt709: true });

    await prepareMediaBatch(
      {
        batchId: 'cli-import-01',
        outDir: path.join(mediaRoot, 'incoming'),
        items: [
          {
            inputPath: srcClip,
            sourceKey: 'local-auth',
            externalKey: 'admin-ep-1',
            title: '命令行导入测试集',
          },
        ],
      },
      { preset: 'ultrafast', crf: 28 },
    );

    const daemon = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      backupDir,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-cli',
      volumeOptions: { expectedVolumeId: 'vol-cli', requireMountpoint: false },
    });
    runtimes.push(daemon);

    const client = await NdjsonTestClient.connect(controlSock);
    clients.push(client);
    client.send({ method: 'attach', requestId: 'a-cli', protocolVersion: PROTOCOL_VERSION });
    await client.waitFor((m) => m.type === 'attach_ack');

    const runAdmin = (args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [EDGE_ADMIN_JS, ...args], {
          env: { ...process.env, LAODOU_ADMIN_SOCKET: adminSock },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout!.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
        child.stderr!.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`edge-admin timed out for args: ${args.join(' ')}`));
        }, 10_000);
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });

    // 1) Invalid/unknown subcommand exits 2 with usage
    const badCmd = await runAdmin(['unknown-cmd']);
    expect(badCmd.status).toBe(2);
    expect(badCmd.stderr).toContain('Usage: edge-admin');

    // 2) Invalid licenseState exits 1 without mutating sources
    const badLicense = await runAdmin(['authorize-source', 'local-auth', '本地', 'invalid_state', 'note']);
    expect(badLicense.status).toBe(1);
    expect(daemon.db.prepare('SELECT COUNT(*) AS cnt FROM sources').get()).toEqual({ cnt: 0 });

    // 3) Authorize source -> import batch -> live playback snapshot pushed
    const authOk = await runAdmin([
      'authorize-source',
      'local-auth',
      '本地授权片库',
      'offline_authorized',
      'Phase 1 CLI verification',
    ]);
    expect(authOk.status).toBe(0);
    expect(JSON.parse(authOk.stdout)).toEqual({
      sourceKey: 'local-auth',
      licenseState: 'offline_authorized',
    });

    const importOk = await runAdmin(['import', 'cli-import-01']);
    expect(importOk.status).toBe(0);
    expect(JSON.parse(importOk.stdout)).toEqual({
      batchId: 'cli-import-01',
      insertedCount: 1,
      deduplicatedCount: 0,
    });

    const livePush = await client.waitFor(
      (m) => m.type === 'snapshot' && m.snapshot.catalog.length === 1 && m.snapshot.playback !== null,
    );
    expect(livePush.type === 'snapshot' && livePush.snapshot.playback?.playIntent).toBe('playing');

    // 4) Valid backup inside backupDir succeeds; backup outside backupDir exits 1
    const snapPath = path.join(backupDir, 'cli-snap.sqlite');
    const backupOk = await runAdmin(['backup', snapPath]);
    expect(backupOk.status).toBe(0);
    expect(fs.existsSync(snapPath)).toBe(true);
    const verifySnap = openDatabase(snapPath, { migrationsDir: path.join(REPO_ROOT, 'apps/edge-daemon/migrations') });
    try {
      expect(verifySnap.prepare('SELECT COUNT(*) AS cnt FROM items').get()).toEqual({ cnt: 1 });
    } finally {
      verifySnap.close();
    }

    const escapePath = path.join(outsideDir, 'escape.sqlite');
    const backupEscape = await runAdmin(['backup', escapePath]);
    expect(backupEscape.status).toBe(1);
    expect(backupEscape.stderr.length).toBeGreaterThan(0);
    expect(fs.existsSync(escapePath)).toBe(false);
  }, 30_000);
});
