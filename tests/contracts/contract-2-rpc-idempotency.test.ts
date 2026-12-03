import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_NDJSON_LINE_BYTES,
  parseDaemonMessage,
  PROTOCOL_VERSION,
  serializeNdjsonMessage,
  type ClientMessage,
  type DaemonMessage,
} from '@laodou/contracts';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  MediaVolumeError,
  openDatabase,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DAEMON_BIN = path.join(REPO_ROOT, 'apps/edge-daemon/dist/main.js');
const DAEMON_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'apps/edge-daemon/dist/index.js')).href;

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

  waitFor(
    predicate: (msg: DaemonMessage) => boolean,
    timeoutMs = 5_000,
  ): Promise<DaemonMessage> {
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

  async waitForClose(timeoutMs = 2_000): Promise<void> {
    if (this.socket.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for socket close')), timeoutMs);
      this.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

function setupPinnedMediaVolume(mediaRoot: string, volumeId = 'vol-c2'): void {
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.writeFileSync(
    path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
    JSON.stringify({ volumeId }),
  );
}

function seedTwoPlayableItems(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    db.prepare(
      `INSERT INTO sources (source_key, display_name, license_state, permission_note, created_at_ms)
       VALUES ('local-authorized', 'Local', 'offline_authorized', 'Owned', 1000)`,
    ).run();
    db.prepare(
      `INSERT INTO items (
         item_id, source_key, external_key, title, series, series_order,
         asset_sha256, bytes, duration_ms, integrated_lufs, true_peak_dbtp, ready_state, imported_at_ms
       ) VALUES
         ('item-1', 'local-authorized', 'ep-1', '第一集', '河道讲古', 1, ?, 1000, 600000, -16.0, -1.8, 'ready', 1000),
         ('item-2', 'local-authorized', 'ep-2', '第二集', '河道讲古', 2, ?, 1000, 600000, -16.0, -1.8, 'ready', 2000)`,
    ).run(SHA_1, SHA_2);
  } finally {
    db.close();
  }
}

async function waitForSocketFile(sockPath: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sockPath)) {
      try {
        await new Promise<void>((resolve, reject) => {
          const s = net.createConnection(sockPath);
          s.once('connect', () => {
            s.destroy();
            resolve();
          });
          s.once('error', reject);
        });
        return;
      } catch {
        // Retry until ready
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for socket ${sockPath}`);
}

describe('Contract 2: Unix Socket RPC disconnect & durable idempotency', () => {
  const tempDirs: string[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];

  function makeShortTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-c2-');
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

  it('refuses startup without pinned media volume and enforces 0700/0600 permissions, live-socket ownership, attach rules, and original-receipt idempotency', async () => {
    const dir = makeShortTempDir();
    const dbPath = path.join(dir, 'state.sqlite');
    const mediaRoot = path.join(dir, 'media');
    const sockDir = path.join(dir, 'run');
    const controlSock = path.join(sockDir, 'control.sock');
    const adminSock = path.join(sockDir, 'admin.sock');
    fs.mkdirSync(mediaRoot, { recursive: true });

    // Missing volume marker MUST fail startup before creating DB or sockets
    await expect(
      startEdgeDaemon({
        dbPath,
        mediaRoot,
        controlSocketPath: controlSock,
        adminSocketPath: adminSock,
        volumeOptions: { expectedVolumeId: 'vol-c2' },
      }),
    ).rejects.toThrow(MediaVolumeError);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(controlSock)).toBe(false);

    setupPinnedMediaVolume(mediaRoot, 'vol-c2');
    seedTwoPlayableItems(dbPath);

    // Pre-create an empty 0-byte .lock file (e.g. crashed prior startup) to prove clean recovery
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(sockDir, 'control.sock.lock'), Buffer.alloc(0), { mode: 0o600 });

    let wallNow = Date.parse('2026-12-03T20:00:00+08:00');
    let idSeq = 0;
    let dropNextSelectAck = false;

    const daemonOpts = {
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-1',
      volumeOptions: { expectedVolumeId: 'vol-c2' },
      nowMs: () => wallNow,
      generateId: () => `gen-${++idSeq}`,
      onAfterSelectCommit: ({ socket }: { socket: net.Socket }) => {
        if (dropNextSelectAck) {
          dropNextSelectAck = false;
          socket.destroy();
        }
      },
    };

    // Concurrent startup race: strictly one succeeds and the second is rejected without stealing socket
    const [raceA, raceB] = await Promise.allSettled([
      startEdgeDaemon(daemonOpts),
      startEdgeDaemon({ ...daemonOpts, daemonEpoch: 'epoch-racer' }),
    ]);
    const winner = raceA.status === 'fulfilled' ? raceA.value : raceB.status === 'fulfilled' ? raceB.value : null;
    const loser = raceA.status === 'rejected' ? raceA : raceB.status === 'rejected' ? raceB : null;
    expect(winner).not.toBeNull();
    expect(loser).not.toBeNull();
    if (loser?.status === 'rejected') {
      expect(String(loser.reason)).toMatch(/Refusing to steal active Unix socket/);
    }
    const daemon1 = winner!;
    runtimes.push(daemon1);

    expect(fs.statSync(sockDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(controlSock).mode & 0o777).toBe(0o600);

    // Refuses stealing live socket from active daemon
    await expect(
      startEdgeDaemon({
        dbPath,
        mediaRoot,
        controlSocketPath: controlSock,
        adminSocketPath: adminSock,
        daemonEpoch: 'epoch-thief',
        volumeOptions: { expectedVolumeId: 'vol-c2' },
      }),
    ).rejects.toThrow(/Refusing to steal active Unix socket/);

    // Unattached client gets NOT_ATTACHED; unsupported protocolVersion gets UNSUPPORTED_PROTOCOL
    const clientA = await NdjsonTestClient.connect(controlSock);
    clientA.send({
      method: 'select',
      requestId: 'req-unattached',
      commandId: 'cmd-0',
      daemonEpoch: 'epoch-1',
      revision: 1,
      itemId: 'item-2',
      startMode: 'fromStart',
    });
    const unattachedErr = await clientA.waitFor((m) => m.type === 'error' && m.requestId === 'req-unattached');
    expect(unattachedErr.type === 'error' && unattachedErr.error.code).toBe('NOT_ATTACHED');

    clientA.send({ method: 'attach', requestId: 'req-bad-proto', protocolVersion: 99 });
    const badProtoErr = await clientA.waitFor((m) => m.type === 'error' && m.requestId === 'req-bad-proto');
    expect(badProtoErr.type === 'error' && badProtoErr.error.code).toBe('UNSUPPORTED_PROTOCOL');

    // Valid attach returns initial boot-to-broadcast snapshot (item-1)
    clientA.send({ method: 'attach', requestId: 'req-attach-a', protocolVersion: PROTOCOL_VERSION });
    const ackA = await clientA.waitFor((m) => m.type === 'attach_ack' && m.requestId === 'req-attach-a');
    if (ackA.type !== 'attach_ack') throw new Error('Expected attach_ack');
    expect(ackA.snapshot.daemonEpoch).toBe('epoch-1');
    expect(ackA.snapshot.playback?.itemId).toBe('item-1');
    const bootPlaybackId = ackA.snapshot.playback!.playbackId;

    // Duplicate attach on same socket is rejected (never resets lastReportSeq)
    clientA.send({ method: 'attach', requestId: 'req-dup-attach', protocolVersion: PROTOCOL_VERSION });
    const dupAttachErr = await clientA.waitFor((m) => m.type === 'error' && m.requestId === 'req-dup-attach');
    expect(dupAttachErr.type === 'error' && dupAttachErr.error.code).toBe('INVALID_MESSAGE');

    // New Kiosk connection displaces clientA cleanly
    const clientB = await NdjsonTestClient.connect(controlSock);
    clientB.send({ method: 'attach', requestId: 'req-attach-b', protocolVersion: PROTOCOL_VERSION });
    const ackB = await clientB.waitFor((m) => m.type === 'attach_ack' && m.requestId === 'req-attach-b');
    expect(ackB.type === 'attach_ack').toBe(true);
    await clientA.waitForClose();

    // Select item-2 with ACK dropped after SQLite commit!
    dropNextSelectAck = true;
    wallNow += 10_000;
    clientB.send({
      method: 'select',
      requestId: 'req-sel-1',
      commandId: 'cmd-drop-1',
      daemonEpoch: 'epoch-1',
      revision: 1,
      itemId: 'item-2',
      startMode: 'fromStart',
    });
    await clientB.waitForClose();

    // Restart daemon (new daemonEpoch = 'epoch-2')
    await daemon1.close();
    runtimes.pop();

    const daemon2 = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-2',
      volumeOptions: { expectedVolumeId: 'vol-c2' },
      nowMs: () => wallNow,
      generateId: () => `gen-${++idSeq}`,
    });
    runtimes.push(daemon2);

    const clientC = await NdjsonTestClient.connect(controlSock);
    clientC.send({ method: 'attach', requestId: 'req-attach-c', protocolVersion: PROTOCOL_VERSION });
    const ackC = await clientC.waitFor((m) => m.type === 'attach_ack' && m.requestId === 'req-attach-c');
    if (ackC.type !== 'attach_ack') throw new Error('Expected attach_ack');
    expect(ackC.snapshot.daemonEpoch).toBe('epoch-2');
    expect(ackC.snapshot.playback?.itemId).toBe('item-2');
    expect(ackC.snapshot.playback?.manualOwnership).toBe(true);
    const committedPlaybackId = ackC.snapshot.playback!.playbackId;
    expect(committedPlaybackId).not.toBe(bootPlaybackId);

    // Resend exact same commandId -> MUST return the EXACT original committed receipt (epoch-1, revision 2)
    clientC.send({
      method: 'select',
      requestId: 'req-sel-retry',
      commandId: 'cmd-drop-1',
      daemonEpoch: 'epoch-1',
      revision: 1,
      itemId: 'item-2',
      startMode: 'fromStart',
    });
    const retryAck = await clientC.waitFor(
      (m) => m.type === 'select_ack' && m.requestId === 'req-sel-retry',
    );
    expect(retryAck).toEqual({
      type: 'select_ack',
      requestId: 'req-sel-retry',
      ok: true,
      commandId: 'cmd-drop-1',
      playbackId: committedPlaybackId,
      daemonEpoch: 'epoch-1',
      revision: 2,
      deduplicated: true,
    });

    // Verify strictly 1 event row in SQLite for cmd-drop-1
    const eventCount = (
      daemon2.db
        .prepare("SELECT COUNT(*) AS cnt FROM events WHERE event_id = 'cmd-drop-1'")
        .get() as { cnt: number }
    ).cnt;
    expect(eventCount).toBe(1);

    // Same commandId with DIFFERENT payload MUST fail with COMMAND_ID_CONFLICT
    clientC.send({
      method: 'select',
      requestId: 'req-sel-conflict',
      commandId: 'cmd-drop-1',
      daemonEpoch: 'epoch-2',
      revision: 1,
      itemId: 'item-1',
      startMode: 'resume',
    });
    const conflictErr = await clientC.waitFor(
      (m) => m.type === 'error' && m.requestId === 'req-sel-conflict',
    );
    expect(conflictErr.type === 'error' && conflictErr.error.code).toBe('COMMAND_ID_CONFLICT');

    // Stale playbackId ended report MUST NOT change current playback or revision
    clientC.send({
      method: 'report',
      requestId: 'req-rep-stale',
      playbackId: bootPlaybackId,
      seq: 1,
      observation: { kind: 'ended', positionMs: 600_000 },
    });
    const staleAck = await clientC.waitFor(
      (m) => m.type === 'report_ack' && m.requestId === 'req-rep-stale',
    );
    expect(staleAck).toEqual({
      type: 'report_ack',
      requestId: 'req-rep-stale',
      ok: true,
      accepted: false,
      stalePlayback: true,
      playbackId: bootPlaybackId,
      seq: 1,
    });
    expect(daemon2.playoutService.getRevision()).toBe(1);
    expect(daemon2.repository.getCurrentPlaybackSnapshot()?.playbackId).toBe(committedPlaybackId);

    // Non-monotonic seq rejected
    clientC.send({
      method: 'report',
      requestId: 'req-rep-nonmono',
      playbackId: committedPlaybackId,
      seq: 1,
      observation: { kind: 'checkpoint', positionMs: 5_000, playIntent: 'playing' },
    });
    const nonMonoErr = await clientC.waitFor(
      (m) => m.type === 'error' && m.requestId === 'req-rep-nonmono',
    );
    expect(nonMonoErr.type === 'error' && nonMonoErr.error.code).toBe('NON_MONOTONIC_SEQ');

    // Active checkpoint saves progress & app_state without bumping revision
    wallNow += 5_000;
    clientC.send({
      method: 'report',
      requestId: 'req-rep-cp',
      playbackId: committedPlaybackId,
      seq: 2,
      observation: { kind: 'checkpoint', positionMs: 42_000, playIntent: 'paused' },
    });
    const cpAck = await clientC.waitFor(
      (m) => m.type === 'report_ack' && m.requestId === 'req-rep-cp',
    );
    expect(cpAck.type === 'report_ack' && cpAck.accepted && !cpAck.stalePlayback).toBe(true);
    expect(daemon2.playoutService.getRevision()).toBe(1);
    expect(daemon2.repository.getContinueWatching()?.positionMs).toBe(42_000);

    // Active ended report advances to item-1, clears manualOwnership, bumps revision, and pushes snapshot
    wallNow += 5_000;
    clientC.send({
      method: 'report',
      requestId: 'req-rep-end',
      playbackId: committedPlaybackId,
      seq: 3,
      observation: { kind: 'ended', positionMs: 600_000 },
    });
    const endAck = await clientC.waitFor(
      (m) => m.type === 'report_ack' && m.requestId === 'req-rep-end',
    );
    expect(endAck.type === 'report_ack' && endAck.accepted).toBe(true);

    const pushed = await clientC.waitFor((m) => m.type === 'snapshot');
    if (pushed.type !== 'snapshot') throw new Error('Expected snapshot push');
    expect(pushed.snapshot.revision).toBe(2);
    expect(pushed.snapshot.playback?.itemId).toBe('item-1');
    expect(pushed.snapshot.playback?.manualOwnership).toBe(false);

    // Two broken items fail: item-1 -> item-2 -> stable idle (no unbounded a->b->a loop)
    const pbAfterEnd = pushed.snapshot.playback!.playbackId;
    clientC.send({
      method: 'report',
      requestId: 'req-fail-1',
      playbackId: pbAfterEnd,
      seq: 4,
      observation: { kind: 'failed', positionMs: 100, errorCode: 'DECODE_ERR' },
    });
    const failPush1 = await clientC.waitFor((m) => m.type === 'snapshot' && m.snapshot.revision === 3);
    if (failPush1.type !== 'snapshot') throw new Error('Expected snapshot');
    expect(failPush1.snapshot.playback?.itemId).toBe('item-2');

    const pbFail2 = failPush1.snapshot.playback!.playbackId;
    clientC.send({
      method: 'report',
      requestId: 'req-fail-2',
      playbackId: pbFail2,
      seq: 5,
      observation: { kind: 'failed', positionMs: 100, errorCode: 'DECODE_ERR' },
    });
    const failPush2 = await clientC.waitFor((m) => m.type === 'snapshot' && m.snapshot.revision === 4);
    if (failPush2.type !== 'snapshot') throw new Error('Expected snapshot');
    expect(failPush2.snapshot.playback).toBeNull();

    clientC.close();
  });

  it('recovers WAL and returns original select receipt when child process is SIGKILLed strictly after SQLite commit and before ACK', async () => {
    const dir = makeShortTempDir();
    const dbPath = path.join(dir, 'state.sqlite');
    const mediaRoot = path.join(dir, 'media');
    const sockDir = path.join(dir, 'run');
    const controlSock = path.join(sockDir, 'control.sock');
    const adminSock = path.join(sockDir, 'admin.sock');
    setupPinnedMediaVolume(mediaRoot, 'vol-sigkill');
    seedTwoPlayableItems(dbPath);

    const env = {
      ...process.env,
      LAODOU_DB_PATH: dbPath,
      LAODOU_MEDIA_ROOT: mediaRoot,
      LAODOU_MEDIA_VOLUME_ID: 'vol-sigkill',
      LAODOU_REQUIRE_MOUNTPOINT: '0',
      LAODOU_CONTROL_SOCKET: controlSock,
      LAODOU_ADMIN_SOCKET: adminSock,
    };

    let origEpoch = '';
    let origPlaybackIdFromDb = '';
    const inlineRunner = `
      import { startEdgeDaemon, resolveDefaultEdgeDaemonConfig } from ${JSON.stringify(DAEMON_INDEX_URL)};
      startEdgeDaemon({
        ...resolveDefaultEdgeDaemonConfig(),
        onAfterSelectCommit: () => {
          process.kill(process.pid, 'SIGKILL');
        },
      });
    `;
    const proc1 = spawn(process.execPath, ['--input-type=module', '-e', inlineRunner], {
      env,
      stdio: 'ignore',
    });
    const proc1Exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      proc1.once('exit', (code, signal) => resolve({ code, signal }));
    });
    try {
      await waitForSocketFile(controlSock);

      const c1 = await NdjsonTestClient.connect(controlSock);
      c1.send({ method: 'attach', requestId: 'a1', protocolVersion: PROTOCOL_VERSION });
      const ack1 = await c1.waitFor((m) => m.type === 'attach_ack' && m.requestId === 'a1');
      if (ack1.type !== 'attach_ack') throw new Error('Expected attach_ack');
      origEpoch = ack1.snapshot.daemonEpoch;
      const origRev = ack1.snapshot.revision;

      // Send select; child commits SQLite and immediately SIGKILLs BEFORE select_ack is written!
      c1.send({
        method: 'select',
        requestId: 's1',
        commandId: 'cmd-sigkill',
        daemonEpoch: origEpoch,
        revision: origRev,
        itemId: 'item-2',
        startMode: 'fromStart',
      });

      await expect(
        c1.waitFor((m) => m.type === 'select_ack' && m.requestId === 's1', 2_000),
      ).rejects.toThrow(/Socket closed/);

      const exitInfo = await proc1Exit;
      expect(exitInfo.signal).toBe('SIGKILL');
      expect(fs.existsSync(controlSock)).toBe(true);
    } catch (err) {
      proc1.kill('SIGKILL');
      throw err;
    }

    // Boot fresh production main.js child process against WAL + stale socket files
    const proc2 = spawn(process.execPath, [DAEMON_BIN], { env, stdio: 'ignore' });
    try {
      await waitForSocketFile(controlSock);

      const c2 = await NdjsonTestClient.connect(controlSock);
      c2.send({ method: 'attach', requestId: 'a2', protocolVersion: PROTOCOL_VERSION });
      const ack2 = await c2.waitFor((m) => m.type === 'attach_ack' && m.requestId === 'a2');
      if (ack2.type !== 'attach_ack') throw new Error('Expected attach_ack');
      expect(ack2.snapshot.daemonEpoch).not.toBe(origEpoch);
      expect(ack2.snapshot.playback?.itemId).toBe('item-2');
      expect(ack2.snapshot.playback?.manualOwnership).toBe(true);
      origPlaybackIdFromDb = ack2.snapshot.playback!.playbackId;

      c2.send({
        method: 'select',
        requestId: 's2',
        commandId: 'cmd-sigkill',
        daemonEpoch: 'stale-epoch',
        revision: 999,
        itemId: 'item-2',
        startMode: 'fromStart',
      });
      const retryAck = await c2.waitFor((m) => m.type === 'select_ack' && m.requestId === 's2');
      if (retryAck.type !== 'select_ack') throw new Error('Expected select_ack');
      expect(retryAck.deduplicated).toBe(true);
      expect(retryAck.playbackId).toBe(origPlaybackIdFromDb);
      expect(retryAck.daemonEpoch).toBe(origEpoch);
      expect(retryAck.revision).toBe(2);
      c2.close();
    } finally {
      proc2.kill('SIGTERM');
      await new Promise((resolve) => proc2.once('exit', resolve));
    }

    // Confirm strictly 1 durable select event row on disk
    const verifyDb = openDatabase(dbPath);
    try {
      const cnt = (
        verifyDb
          .prepare("SELECT COUNT(*) AS cnt FROM events WHERE event_id = 'cmd-sigkill'")
          .get() as { cnt: number }
      ).cnt;
      expect(cnt).toBe(1);
    } finally {
      verifyDb.close();
    }
  });

  it('rejects oversized NDJSON frame on control socket without buffering unbounded memory', async () => {
    const dir = makeShortTempDir();
    const dbPath = path.join(dir, 'state.sqlite');
    const mediaRoot = path.join(dir, 'media');
    const controlSock = path.join(dir, 'run', 'control.sock');
    const adminSock = path.join(dir, 'run', 'admin.sock');
    setupPinnedMediaVolume(mediaRoot, 'vol-oom');

    const daemon = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      volumeOptions: { expectedVolumeId: 'vol-oom' },
    });
    runtimes.push(daemon);

    const client = await NdjsonTestClient.connect(controlSock);
    client.socket.write('{"junk":"' + 'x'.repeat(MAX_NDJSON_LINE_BYTES + 10));
    const errMsg = await client.waitFor((m) => m.type === 'error');
    expect(errMsg.type === 'error' && errMsg.error.code).toBe('INVALID_MESSAGE');
    await client.waitForClose();
  });
});
