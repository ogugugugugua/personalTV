import { EventEmitter } from 'node:events';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, serializeNdjsonMessage, type SnapshotPayload } from '@laodou/contracts';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  sendAdminRequest,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';
import {
  createKioskProtocolHandler,
  DaemonClient,
  MediaWhitelist,
  resolveCasObjectPath,
  type KioskSnapshotPush,
} from '@laodou/tv-kiosk';
import { HtmlVideoPlayerAdapter } from '../../apps/tv-kiosk/src/renderer/player-adapter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const ELECTRON_BIN = path.join(REPO_ROOT, 'apps/tv-kiosk/node_modules/.bin/electron');
const ELECTRON_DRIVER = path.join(REPO_ROOT, 'tests/contracts/helpers/kiosk-electron-driver.mjs');

class ElectronDriverClient {
  private readonly child: ChildProcess;
  private readonly rl: readline.Interface;
  private readonly waiters = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly stderrChunks: string[] = [];
  private nextId = 0;
  private closed = false;

  private constructor(child: ChildProcess, rl: readline.Interface, stderrChunks: string[]) {
    this.child = child;
    this.rl = rl;
    this.stderrChunks = stderrChunks;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { type?: string; id?: string; ok?: boolean; data?: unknown; error?: string };
      try {
        msg = JSON.parse(trimmed) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === 'reply' && typeof msg.id === 'string') {
        const waiter = this.waiters.get(msg.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.waiters.delete(msg.id);
          if (msg.ok) {
            waiter.resolve(msg.data);
          } else {
            waiter.reject(new Error(msg.error ?? 'Electron driver command failed'));
          }
        }
      }
    });

    child.once('exit', (code, signal) => {
      this.closed = true;
      for (const [id, waiter] of this.waiters.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(
            `Electron driver exited (code=${code}, signal=${signal}): ${this.stderrChunks.join('')}`,
          ),
        );
        this.waiters.delete(id);
      }
    });
  }

  static async launch(params: {
    controlSocketPath: string;
    objectsDir: string;
    userDataDir: string;
    showWindow?: boolean;
  }): Promise<ElectronDriverClient> {
    const child = spawn(
      ELECTRON_BIN,
      [
        ELECTRON_DRIVER,
        '--control-socket',
        params.controlSocketPath,
        '--objects-dir',
        params.objectsDir,
        '--user-data-dir',
        params.userDataDir,
        '--show-window',
        String(params.showWindow ?? false),
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      },
    );

    const stderrChunks: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString('utf8'));
    });

    const rl = readline.createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Electron driver ready: ${stderrChunks.join('')}`));
      }, 15_000);

      const onLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: { type?: string; error?: string };
        try {
          msg = JSON.parse(trimmed) as { type?: string; error?: string };
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          clearTimeout(timer);
          rl.off('line', onLine);
          resolve();
        } else if (msg.type === 'fatal') {
          clearTimeout(timer);
          rl.off('line', onLine);
          reject(new Error(`Electron fatal startup error: ${msg.error}`));
        }
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Electron exited before ready (code=${code}, signal=${signal}): ${stderrChunks.join('')}`,
          ),
        );
      };

      rl.on('line', onLine);
      child.once('exit', onExit);
    });

    return new ElectronDriverClient(child, rl, stderrChunks);
  }

  command<T = unknown>(cmd: string, payload?: Record<string, unknown>, timeoutMs = 8_000): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('Electron driver already closed'));
    }
    const id = `cmd-${++this.nextId}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(
          new Error(
            `Timed out waiting for Electron cmd "${cmd}": ${this.stderrChunks.join('')}`,
          ),
        );
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });
      this.child.stdin?.write(`${JSON.stringify({ id, cmd, ...payload })}\n`);
    });
  }

  async forceKill(): Promise<void> {
    if (this.closed) return;
    await new Promise<void>((resolve) => {
      this.child.once('exit', () => {
        resolve();
      });
      this.child.kill('SIGKILL');
    });
    this.rl.close();
  }

  async quit(): Promise<void> {
    if (this.closed) return;
    try {
      await this.command('quit', undefined, 3_000);
    } catch {
      // Force kill below if graceful exit timed out
    }
    await new Promise<void>((resolve) => {
      if (this.closed) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        if (!this.closed) {
          this.child.kill('SIGKILL');
        }
        resolve();
      }, 2_000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.rl.close();
  }
}

interface ElectronStatusSnapshot {
  dataset: Record<string, string | undefined>;
  curtainOpacity: string | null;
  revealedMediaTimeSec: number | null;
  sandbox: {
    hasRequire: boolean;
    hasProcess: boolean;
    hasModule: boolean;
    hasKioskBridge: boolean;
  };
  video: {
    src: string;
    currentTime: number;
    duration: number | null;
    paused: boolean;
    ended: boolean;
    readyState: number;
    networkState: number;
    errorCode: number | null;
  } | null;
  shelfCards: Array<{ focusId: string; focused: boolean }>;
  whitelist: string[];
  mediaResponses: Array<{
    sha256: string;
    status: number;
    method: string;
    rangeHeader: string | null;
  }>;
  protocolMetrics: {
    activeStreams: number;
    totalStreamsOpened: number;
    totalStreamsClosed: number;
  };
}

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 10_000,
  intervalMs = 80,
  description = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastVal: T | undefined;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      lastVal = await fn();
      if (predicate(lastVal)) {
        return lastVal;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${description} (${timeoutMs}ms); lastVal=${JSON.stringify(lastVal)}, lastErr=${String(lastErr)}`,
  );
}

function generateCompliantSdrMp4(
  outPath: string,
  durationSec: number,
  color: string,
  freqHz: number,
): { sha256: string; bytes: number; durationMs: number } {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=640x360:r=30:d=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
      '-vf',
      'setsar=1/1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-preset',
      'ultrafast',
      '-g',
      '30',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-ar',
      '48000',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { stdio: 'pipe', timeout: 20_000 },
  );

  const bytesBuf = fs.readFileSync(outPath);
  const sha256 = createHash('sha256').update(bytesBuf).digest('hex');
  return { sha256, bytes: bytesBuf.byteLength, durationMs: durationSec * 1000 };
}

function makeTestSnapshot(overrides?: Partial<SnapshotPayload>): SnapshotPayload {
  const sha = '1'.repeat(64);
  return {
    protocolVersion: PROTOCOL_VERSION,
    daemonEpoch: 'epoch-unit-1',
    revision: 1,
    generatedAtMs: 1_764_759_600_000,
    catalog: [
      {
        itemId: 'item-1',
        sourceKey: 'local-authorized',
        externalKey: 'ep-1',
        title: '第一集：河道讲古',
        series: '河道',
        seriesOrder: 1,
        assetSha256: sha,
        bytes: 1024,
        durationMs: 4000,
        resumePositionMs: 0,
        readyState: 'ready',
      },
    ],
    continueWatching: null,
    playback: {
      playbackId: 'pb-1',
      itemId: 'item-1',
      assetSha256: sha,
      resumePositionMs: 0,
      playIntent: 'playing',
      manualOwnership: false,
    },
    ...overrides,
  };
}

describe('Contract 4: app:// Range media protocol, Electron sandbox playback, and offline recovery', () => {
  const tempDirs: string[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];
  const electrons: ElectronDriverClient[] = [];
  const netServers: net.Server[] = [];
  const daemonClients: DaemonClient[] = [];

  function makeShortTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-c4-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (daemonClients.length > 0) {
      daemonClients.pop()!.stop();
    }
    while (netServers.length > 0) {
      await new Promise<void>((resolve) => {
        netServers.pop()!.close(() => resolve());
      });
    }
    while (electrons.length > 0) {
      await electrons.pop()!.quit();
    }
    while (runtimes.length > 0) {
      await runtimes.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('Part A: enforces flat CAS objects/<sha>.mp4 Range 200/206/416/HEAD, symlink/FIFO guards, and DaemonClient byte-framing & same-chunk attach+push ordering', async () => {
    const dir = makeShortTempDir();
    const objectsDir = path.join(dir, 'objects');
    const rendererDir = path.join(dir, 'renderer');
    fs.mkdirSync(objectsDir, { recursive: true });
    fs.mkdirSync(rendererDir, { recursive: true });
    fs.writeFileSync(path.join(rendererDir, 'index.html'), '<html><body>kiosk</body></html>');
    fs.writeFileSync(path.join(rendererDir, 'styles.css'), 'body { margin: 0; }');
    fs.writeFileSync(path.join(rendererDir, 'renderer.js'), 'console.log("ok");');

    const payload = Buffer.alloc(128 * 1024);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = i % 251;
    }
    const shaA = createHash('sha256').update(payload).digest('hex');
    const shaUnlisted = 'e'.repeat(64);
    const shaSymlink = 'f'.repeat(64);
    const shaFifo = '0'.repeat(64);

    // Must match flat CAS path `/srv/tv-media/objects/<sha256>.mp4` used by edge-daemon BatchImporter
    const casPathA = resolveCasObjectPath(objectsDir, shaA);
    expect(casPathA).toBe(path.join(objectsDir, `${shaA}.mp4`));
    fs.writeFileSync(casPathA, payload);

    fs.writeFileSync(resolveCasObjectPath(objectsDir, shaUnlisted), payload);
    fs.symlinkSync(casPathA, resolveCasObjectPath(objectsDir, shaSymlink));
    execFileSync('mkfifo', [resolveCasObjectPath(objectsDir, shaFifo)]);

    const whitelist = new MediaWhitelist([shaA, shaSymlink, shaFifo]);
    const handler = createKioskProtocolHandler({
      objectsDir,
      rendererDir,
      whitelist,
      highWaterMark: 4096,
    });

    // 1. UI CSP + non-allowlisted asset rejection + non-GET/HEAD 405
    const uiRes = await handler.handleRequest(new Request('app://kiosk/index.html'));
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get('Content-Security-Policy')).toContain("connect-src 'none'");
    expect(await uiRes.text()).toContain('kiosk');

    expect((await handler.handleRequest(new Request('app://kiosk/secret.env'))).status).toBe(404);
    expect(
      (await handler.handleRequest(new Request(`app://kiosk/media/${shaA}`, { method: 'POST' }))).status,
    ).toBe(405);

    // 2. HEAD and full 200 GET
    const headRes = await handler.handleRequest(
      new Request(`app://kiosk/media/${shaA}`, { method: 'HEAD' }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Accept-Ranges')).toBe('bytes');
    expect(headRes.headers.get('Content-Type')).toBe('video/mp4');
    expect(headRes.headers.get('Content-Length')).toBe(String(payload.length));
    expect(await headRes.arrayBuffer()).toEqual(new ArrayBuffer(0));

    const fullRes = await handler.handleRequest(new Request(`app://kiosk/media/${shaA}`));
    expect(fullRes.status).toBe(200);
    expect(Buffer.from(await fullRes.arrayBuffer()).equals(payload)).toBe(true);

    // 3. Single Range 206 + suffix Range 206
    const rangeRes = await handler.handleRequest(
      new Request(`app://kiosk/media/${shaA}`, {
        headers: { Range: 'bytes=1024-4095' },
      }),
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 1024-4095/${payload.length}`);
    expect(rangeRes.headers.get('Content-Length')).toBe('3072');
    expect(Buffer.from(await rangeRes.arrayBuffer()).equals(payload.subarray(1024, 4096))).toBe(true);

    const suffixRes = await handler.handleRequest(
      new Request(`app://kiosk/media/${shaA}`, {
        headers: { Range: 'bytes=-512' },
      }),
    );
    expect(suffixRes.status).toBe(206);
    expect(Buffer.from(await suffixRes.arrayBuffer()).equals(payload.subarray(-512))).toBe(true);

    // 4. Out-of-bounds & multi-range -> 416
    expect(
      (
        await handler.handleRequest(
          new Request(`app://kiosk/media/${shaA}`, {
            headers: { Range: `bytes=${payload.length + 100}-` },
          }),
        )
      ).status,
    ).toBe(416);
    expect(
      (
        await handler.handleRequest(
          new Request(`app://kiosk/media/${shaA}`, {
            headers: { Range: 'bytes=0-15, 32-47' },
          }),
        )
      ).status,
    ).toBe(416);

    // 5. Security rejections: unwhitelisted, invalid sha, leaf symlink, non-blocking FIFO, symlink root dir
    expect(
      (await handler.handleRequest(new Request(`app://kiosk/media/${shaUnlisted}`))).status,
    ).toBe(403);
    expect(
      (await handler.handleRequest(new Request('app://kiosk/media/not-a-sha256'))).status,
    ).toBe(403);
    expect(
      (await handler.handleRequest(new Request(`app://kiosk/media/${shaSymlink}`))).status,
    ).toBe(403);
    expect(
      (await handler.handleRequest(new Request(`app://kiosk/media/${shaFifo}`))).status,
    ).toBe(403);

    const symlinkObjectsDir = path.join(dir, 'objects-symlink');
    fs.symlinkSync(objectsDir, symlinkObjectsDir);
    const symDirHandler = createKioskProtocolHandler({
      objectsDir: symlinkObjectsDir,
      rendererDir,
      whitelist,
    });
    expect(
      (await symDirHandler.handleRequest(new Request(`app://kiosk/media/${shaA}`))).status,
    ).toBe(403);

    // Ancestor parent symlink above objectsDir MUST also be refused (not only leaf `objectsDir`)
    const symlinkParentDir = path.join(dir, 'media-parent-symlink');
    fs.symlinkSync(dir, symlinkParentDir);
    const symParentObjectsDir = path.join(symlinkParentDir, 'objects');
    const symParentHandler = createKioskProtocolHandler({
      objectsDir: symParentObjectsDir,
      rendererDir,
      whitelist,
    });
    expect(
      (await symParentHandler.handleRequest(new Request(`app://kiosk/media/${shaA}`))).status,
    ).toBe(403);

    // 6. Abort mid-stream and cancel reader both clean up stream & FD
    const abortCtrl = new AbortController();
    const abortedRes = await handler.handleRequest(
      new Request(`app://kiosk/media/${shaA}`, { signal: abortCtrl.signal }),
    );
    const reader1 = abortedRes.body!.getReader();
    await reader1.read();
    expect(handler.getMetrics().activeStreams).toBe(1);
    abortCtrl.abort();
    await new Promise((r) => setTimeout(r, 30));
    expect(handler.getMetrics().activeStreams).toBe(0);

    const cancelledRes = await handler.handleRequest(new Request(`app://kiosk/media/${shaA}`));
    const reader2 = cancelledRes.body!.getReader();
    await reader2.read();
    expect(handler.getMetrics().activeStreams).toBe(1);
    await reader2.cancel();
    await new Promise((r) => setTimeout(r, 30));
    expect(handler.getMetrics().activeStreams).toBe(0);

    // 7. DaemonClient preserves FIFO order when attach_ack(rev=1) & snapshot(rev=2) arrive in same chunk,
    //    handles multi-byte UTF-8 CJK split across TCP/Unix buffers, and replays unacknowledged select cleanly!
    const sockPath = path.join(dir, 'proto-test.sock');
    const seenSelects: Array<{ commandId: string; daemonEpoch: string; revision: number }> = [];
    let connCount = 0;

    const server = net.createServer((sock) => {
      connCount += 1;
      const myConn = connCount;
      let buf = '';
      sock.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        while (true) {
          const idx = buf.indexOf('\n');
          if (idx === -1) break;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const req = JSON.parse(line) as {
            method: string;
            requestId: string;
            commandId?: string;
            daemonEpoch?: string;
            revision?: number;
          };

          if (req.method === 'attach') {
            if (myConn === 1) {
              const ackLine = serializeNdjsonMessage({
                type: 'attach_ack',
                requestId: req.requestId,
                ok: true,
                protocolVersion: PROTOCOL_VERSION,
                snapshot: makeTestSnapshot({ revision: 1 }),
              });
              const pushLine = serializeNdjsonMessage({
                type: 'snapshot',
                snapshot: makeTestSnapshot({
                  revision: 2,
                  catalog: [
                    {
                      ...makeTestSnapshot().catalog[0]!,
                      title: '第二版：中文汉字跨包完整性校验',
                    },
                  ],
                }),
              });
              // Same-chunk coalesced delivery + intentional mid-UTF8 byte split after attach_ack
              const combined = Buffer.from(ackLine + pushLine, 'utf8');
              const splitPoint = Buffer.byteLength(ackLine, 'utf8') + 25;
              sock.write(combined.subarray(0, splitPoint));
              setTimeout(() => sock.write(combined.subarray(splitPoint)), 15);
            } else {
              sock.write(
                serializeNdjsonMessage({
                  type: 'attach_ack',
                  requestId: req.requestId,
                  ok: true,
                  protocolVersion: PROTOCOL_VERSION,
                  snapshot: makeTestSnapshot({ revision: 2 }),
                }),
              );
            }
          } else if (req.method === 'select') {
            seenSelects.push({
              commandId: req.commandId!,
              daemonEpoch: req.daemonEpoch!,
              revision: req.revision!,
            });
            if (myConn === 1) {
              // Drop socket before select_ack arrives
              sock.destroy();
            } else {
              sock.write(
                serializeNdjsonMessage({
                  type: 'select_ack',
                  requestId: req.requestId,
                  ok: true,
                  commandId: req.commandId!,
                  playbackId: 'pb-replayed',
                  daemonEpoch: 'epoch-unit-1',
                  revision: 3,
                  deduplicated: true,
                }),
              );
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    netServers.push(server);

    const receivedSnapshots: KioskSnapshotPush[] = [];
    const client = new DaemonClient({
      controlSocketPath: sockPath,
      whitelist: new MediaWhitelist(),
      reconnectMinDelayMs: 40,
      reconnectMaxDelayMs: 80,
      onSnapshot: (s) => receivedSnapshots.push(s),
    });
    daemonClients.push(client);
    client.start();

    await pollUntil(
      async () => receivedSnapshots.length,
      (len) => len >= 2,
      4_000,
      20,
      'DaemonClient same-chunk attach_ack + split CJK snapshot',
    );
    expect(receivedSnapshots[0]!.snapshot.revision).toBe(1);
    expect(receivedSnapshots[1]!.snapshot.revision).toBe(2);
    expect(receivedSnapshots[1]!.snapshot.catalog[0]!.title).toBe(
      '第二版：中文汉字跨包完整性校验',
    );

    const replayRes = await client.select({
      commandId: 'cmd-durable-1',
      daemonEpoch: 'epoch-unit-1',
      revision: 2,
      itemId: 'item-1',
      startMode: 'fromStart',
    });
    expect(replayRes.ok).toBe(true);
    expect(replayRes.deduplicated).toBe(true);
    expect(seenSelects).toEqual([
      { commandId: 'cmd-durable-1', daemonEpoch: 'epoch-unit-1', revision: 2 },
      { commandId: 'cmd-durable-1', daemonEpoch: 'epoch-unit-1', revision: 2 },
    ]);

    // 8. HtmlVideoPlayerAdapter early pre-loadedmetadata error fires onFailed ONCE (curtain stays covered),
    //    and paused seek waits cleanly for seeked + decoded frame before revealing curtain.
    class FakeVideoElement extends EventEmitter {
      src = '';
      currentTime = 0;
      duration = 10;
      paused = true;
      ended = false;
      readyState = 0;
      error: { code: number; message: string } | null = null;
      private attrs = new Map<string, string>();
      private rvfcQueue: Array<(now: number, metadata: { mediaTime: number }) => void> = [];
      pendingPlayReject: ((err: Error) => void) | null = null;

      addEventListener(type: string, fn: (...args: unknown[]) => void, opts?: { once?: boolean }) {
        if (opts?.once) this.once(type, fn);
        else this.on(type, fn);
      }
      removeEventListener(type: string, fn: (...args: unknown[]) => void) {
        this.off(type, fn);
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string): string | null {
        return k === 'src' ? (this.src || null) : (this.attrs.get(k) ?? null);
      }
      removeAttribute(k: string) {
        if (k === 'src') this.src = '';
        this.attrs.delete(k);
      }
      load() {
        // Controlled explicitly by test
      }
      pause() {
        this.paused = true;
        if (this.pendingPlayReject) {
          const reject = this.pendingPlayReject;
          this.pendingPlayReject = null;
          const abortErr = new Error('The play() request was interrupted by a call to pause()');
          abortErr.name = 'AbortError';
          reject(abortErr);
        }
      }
      play(): Promise<void> {
        this.paused = false;
        return new Promise<void>((_resolve, reject) => {
          this.pendingPlayReject = reject;
        });
      }
      requestVideoFrameCallback(
        cb: (now: number, metadata: { mediaTime: number }) => void,
      ): number {
        this.rvfcQueue.push(cb);
        return this.rvfcQueue.length;
      }
      cancelVideoFrameCallback(_handle: number) {
        this.rvfcQueue = [];
      }
      flushRvfc() {
        const pending = [...this.rvfcQueue];
        this.rvfcQueue = [];
        for (const cb of pending) cb(0, { mediaTime: this.currentTime });
      }
    }

    const fakeCurtain = {
      dataset: {} as Record<string, string>,
      classList: { toggle: () => false },
    };
    const rafQueue: Array<(t: number) => void> = [];
    const flushDoubleRaf = () => {
      for (let pass = 0; pass < 2; pass += 1) {
        const current = rafQueue.splice(0, rafQueue.length);
        for (const cb of current) cb(0);
      }
    };
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevCreateImageBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
    let pendingBitmapResolve: ((bmp: { close: () => void }) => void) | null = null;
    (globalThis as Record<string, unknown>).window = {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      requestAnimationFrame: (cb: (t: number) => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
    };
    (globalThis as Record<string, unknown>).createImageBitmap = () =>
      new Promise<{ close: () => void }>((resolve) => {
        pendingBitmapResolve = resolve;
      });

    try {
      const fakeVideo = new FakeVideoElement();
      const failedCalls: Array<{ playbackId: string; errorCode: string }> = [];
      const adapter = new HtmlVideoPlayerAdapter(
        fakeVideo as unknown as HTMLVideoElement,
        fakeCurtain as unknown as HTMLElement,
        {
          onCheckpoint: () => {},
          onEnded: () => {},
          onFailed: (ev) => failedCalls.push({ playbackId: ev.playbackId, errorCode: ev.errorCode }),
        },
      );

      adapter.syncPlayback({
        playbackId: 'pb-early-err',
        itemId: 'item-err',
        assetSha256: shaA,
        resumePositionMs: 0,
        playIntent: 'playing',
      });

      // Trigger media error BEFORE loadedmetadata arrives
      fakeVideo.error = { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
      fakeVideo.emit('error');
      fakeVideo.emit('error'); // Duplicate error for same generation must be ignored
      expect(failedCalls).toEqual([{ playbackId: 'pb-early-err', errorCode: 'MEDIA_ERR_4' }]);
      expect(adapter.getCurtainState()).toBe('covered');

      // Pausing mid-start while initial play() is pending (AbortError) MUST NOT emit AUTOPLAY_REJECTED
      // AND must rebuild curtain reveal onto the paused frame path (even while RVFC never fires).
      failedCalls.length = 0;
      pendingBitmapResolve = null;
      fakeVideo.error = null;
      adapter.syncPlayback({
        playbackId: 'pb-abort-play',
        itemId: 'item-ok',
        assetSha256: shaA,
        resumePositionMs: 0,
        playIntent: 'playing',
      });
      fakeVideo.readyState = 4;
      fakeVideo.emit('loadedmetadata');
      adapter.setPlayIntent('paused');
      await Promise.resolve();
      expect(failedCalls).toEqual([]);
      expect(adapter.getCurtainState()).toBe('covered');
      expect(pendingBitmapResolve).not.toBeNull();
      pendingBitmapResolve!({ close: () => {} });
      await Promise.resolve();
      flushDoubleRaf();
      expect(adapter.getCurtainState()).toBe('revealed');

      // Playing state load + playing seek: double rAF MUST NOT lift curtain before RVFC fires!
      adapter.syncPlayback({
        playbackId: 'pb-playing-rvfc',
        itemId: 'item-ok',
        assetSha256: shaA,
        resumePositionMs: 0,
        playIntent: 'playing',
      });
      fakeVideo.error = null;
      fakeVideo.readyState = 4;
      fakeVideo.emit('loadedmetadata');
      flushDoubleRaf();
      expect(adapter.getCurtainState()).toBe('covered');
      fakeVideo.flushRvfc();
      expect(adapter.getCurtainState()).toBe('revealed');

      adapter.seekAbsoluteMs(2500);
      expect(adapter.getCurtainState()).toBe('covered');
      fakeVideo.currentTime = 2.5;
      fakeVideo.emit('seeked');
      flushDoubleRaf();
      expect(adapter.getCurtainState()).toBe('covered');
      fakeVideo.flushRvfc();
      expect(adapter.getCurtainState()).toBe('revealed');

      // Paused seek: stays covered until createImageBitmap resolves + compositor rAF paints; canceled if superseded!
      adapter.setPlayIntent('paused');
      adapter.seekAbsoluteMs(4000);
      expect(adapter.getCurtainState()).toBe('covered');
      fakeVideo.currentTime = 4.0;
      fakeVideo.emit('seeked');
      expect(adapter.getCurtainState()).toBe('covered');
      pendingBitmapResolve!({ close: () => {} });
      await Promise.resolve();
      expect(adapter.getCurtainState()).toBe('covered');
      flushDoubleRaf();
      expect(adapter.getCurtainState()).toBe('revealed');

      // Superseding a pending paused seek cancels the old decode/paint reveal cleanly
      adapter.seekAbsoluteMs(1000);
      fakeVideo.currentTime = 1.0;
      fakeVideo.emit('seeked');
      const staleBitmapResolve = pendingBitmapResolve!;
      adapter.seekAbsoluteMs(2000);
      staleBitmapResolve({ close: () => {} });
      await Promise.resolve();
      flushDoubleRaf();
      expect(adapter.getCurtainState()).toBe('covered');

      // Resuming a paused item via setPlayIntent('playing') and immediately switching to a new item
      // must isolate stale non-AbortError play() rejection from the old item's generation.
      failedCalls.length = 0;
      adapter.setPlayIntent('playing');
      const stalePlayReject = fakeVideo.pendingPlayReject!;
      fakeVideo.pendingPlayReject = null;
      adapter.syncPlayback({
        playbackId: 'pb-next-clean',
        itemId: 'item-next',
        assetSha256: shaA,
        resumePositionMs: 0,
        playIntent: 'playing',
      });
      const nonAbortErr = new Error('Late decoder error on old playback');
      nonAbortErr.name = 'NotSupportedError';
      stalePlayReject(nonAbortErr);
      await Promise.resolve();
      expect(failedCalls).toEqual([]);

      adapter.destroy();
    } finally {
      if (prevCreateImageBitmap === undefined) {
        delete (globalThis as Record<string, unknown>).createImageBitmap;
      } else {
        (globalThis as Record<string, unknown>).createImageBitmap = prevCreateImageBitmap;
      }
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    }
  });

  it('Part B: imports via production batch_importer, plays 206 MP4 in Electron with RVFC curtain reveal, executes offline ArrowLeft seek & offline clip end -> reconnect auto-advance, handles Shelf selection, and recovers from SIGKILL near exact SQLite checkpoint', async () => {
    const dir = makeShortTempDir();
    const mediaRoot = path.join(dir, 'media');
    const objectsDir = path.join(mediaRoot, 'objects');
    const dbPath = path.join(dir, 'state.sqlite');
    const sockDir = path.join(dir, 'run');
    const controlSock = path.join(sockDir, 'control.sock');
    const adminSock = path.join(sockDir, 'admin.sock');
    const rawClip1 = path.join(dir, 'clip1.mp4');
    const rawClip2 = path.join(dir, 'clip2.mp4');
    const userData1 = path.join(dir, 'userdata-1');
    const userData2 = path.join(dir, 'userdata-2');

    fs.mkdirSync(mediaRoot, { recursive: true });
    fs.writeFileSync(
      path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
      JSON.stringify({ volumeId: 'vol-c4' }),
    );

    // Clip 1: 4s (lets Part B test natural offline EOF -> reconnect auto-advance without time-jumps)
    // Clip 2: 8s (lets Part B test offline rewind, Shelf selection, and SIGKILL mid-clip resume)
    const clip1 = generateCompliantSdrMp4(rawClip1, 4, '#203040', 440);
    const clip2 = generateCompliantSdrMp4(rawClip2, 8, '#304020', 554);

    // Stage production import batch (NO manual SQLite seeding or copying to objects/)
    const batchDir = path.join(mediaRoot, 'incoming', 'batch-c4');
    const filesDir = path.join(batchDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.copyFileSync(rawClip1, path.join(filesDir, `${clip1.sha256}.mp4`));
    fs.copyFileSync(rawClip2, path.join(filesDir, `${clip2.sha256}.mp4`));
    fs.writeFileSync(
      path.join(batchDir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        batchId: 'batch-c4',
        profile: 'tv-sdr-v1',
        items: [
          {
            sourceKey: 'local-authorized',
            externalKey: 'c4-ep-1',
            series: '工程实测',
            title: '第一集：离线到片尾续播验证',
            order: 1,
            sha256: clip1.sha256,
            bytes: clip1.bytes,
            durationMs: clip1.durationMs,
            audio: { integratedLufs: -16.0, truePeakDbtp: -1.8, lraLu: 5.0 },
          },
          {
            sourceKey: 'local-authorized',
            externalKey: 'c4-ep-2',
            series: '工程实测',
            title: '第二集：断电秒级恢复验证',
            order: 2,
            sha256: clip2.sha256,
            bytes: clip2.bytes,
            durationMs: clip2.durationMs,
            audio: { integratedLufs: -16.0, truePeakDbtp: -1.8, lraLu: 5.0 },
          },
        ],
      }),
    );

    const daemon1 = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-c4-1',
      volumeOptions: { expectedVolumeId: 'vol-c4' },
    });
    runtimes.push(daemon1);

    const authResp = await sendAdminRequest(adminSock, {
      method: 'authorize_source',
      requestId: 'adm-auth-1',
      sourceKey: 'local-authorized',
      displayName: 'Local',
      licenseState: 'offline_authorized',
      permissionNote: 'Contract 4 owned fixture',
    });
    expect(authResp.sourceKey).toBe('local-authorized');

    const importResp = await sendAdminRequest(adminSock, {
      method: 'import_batch',
      requestId: 'adm-imp-1',
      batchId: 'batch-c4',
    });
    expect(importResp.insertedCount).toBe(2);

    // Assert production BatchImporter output matches Kiosk resolveCasObjectPath
    expect(fs.existsSync(resolveCasObjectPath(objectsDir, clip1.sha256))).toBe(true);
    expect(fs.existsSync(resolveCasObjectPath(objectsDir, clip2.sha256))).toBe(true);

    const electron1 = await ElectronDriverClient.launch({
      controlSocketPath: controlSock,
      objectsDir,
      userDataDir: userData1,
      showWindow: false,
    });
    electrons.push(electron1);

    const initialStatus = await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) =>
        s.dataset.connection === 'connected' &&
        s.dataset.curtain === 'revealed' &&
        s.curtainOpacity === '0' &&
        s.video !== null &&
        s.video.currentTime > 0.2 &&
        s.mediaResponses.some((r) => r.status === 206 && r.sha256 === clip1.sha256),
      15_000,
      80,
      'Electron 1 connected playback + 206 Range + RVFC curtain reveal',
    );

    expect(initialStatus.sandbox.hasRequire).toBe(false);
    expect(initialStatus.sandbox.hasProcess).toBe(false);
    expect(initialStatus.sandbox.hasModule).toBe(false);
    expect(initialStatus.sandbox.hasKioskBridge).toBe(true);
    const clip1PlaybackId = initialStatus.dataset.playbackId!;
    const clip1ItemId = initialStatus.dataset.itemId!;
    expect(clip1PlaybackId.length).toBeGreaterThan(0);

    // Wait past 1.2s of clip 1 before dropping daemon so production ArrowLeft rewind produces visible seek delta
    await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) => (s.video?.currentTime ?? 0) >= 1.2,
      6_000,
      80,
      'clip1 advance past 1.2s',
    );

    // Stop edge-daemon #1 -> offline state
    await daemon1.close();
    runtimes.pop();

    const offlineStatus = await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) => s.dataset.connection === 'disconnected',
      6_000,
      80,
      'Kiosk offline state detection',
    );
    expect(offlineStatus.dataset.playbackId).toBe(clip1PlaybackId);
    expect(offlineStatus.whitelist).toContain(clip1.sha256);

    // Execute real production `ArrowLeft` (-15s seek -> guarded curtain + seek to 0 + RVFC reveal) while offline!
    const preRewindTime = offlineStatus.video!.currentTime;
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'ArrowLeft' });
    const postRewindStatus = await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) =>
        s.dataset.curtain === 'revealed' &&
        s.curtainOpacity === '0' &&
        s.video !== null &&
        s.video.currentTime < preRewindTime,
      6_000,
      60,
      'offline ArrowLeft guarded seek + RVFC curtain reveal',
    );
    expect(postRewindStatus.video?.errorCode).toBeNull();

    // Verify decoded video frames continue advancing offline after seek
    const offlineFrames = await electron1.command<{
      frames: number;
      firstTime: number;
      lastTime: number;
    }>('waitForFrames', { count: 10 });
    expect(offlineFrames.frames).toBe(10);
    expect(offlineFrames.lastTime).toBeGreaterThan(offlineFrames.firstTime);

    // Let 4s clip1 reach natural EOF while daemon is still offline
    await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) => s.video !== null && s.video.ended === true,
      10_000,
      100,
      'clip1 natural EOF while edge-daemon is offline',
    );

    // Restart edge-daemon #2 -> Kiosk must flush pending offline `ended` report and auto-advance to clip2!
    const daemon2 = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-c4-2',
      volumeOptions: { expectedVolumeId: 'vol-c4' },
    });
    runtimes.push(daemon2);

    const advancedStatus = await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) =>
        s.dataset.connection === 'connected' &&
        s.dataset.daemonEpoch === 'epoch-c4-2' &&
        s.dataset.playbackId !== undefined &&
        s.dataset.playbackId !== clip1PlaybackId &&
        s.dataset.itemId !== clip1ItemId &&
        s.dataset.curtain === 'revealed' &&
        s.curtainOpacity === '0' &&
        s.video !== null &&
        s.video.currentTime >= 1.5,
      12_000,
      80,
      'offline EOF replay -> auto-advance to clip2 past 1.5s',
    );

    const clip2ItemId = advancedStatus.dataset.itemId!;
    const clip2PlaybackId = advancedStatus.dataset.playbackId!;

    // Trigger checkpoint persistence (`playing` intent) via real `Enter` pause + `Enter` resume
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });
    await pollUntil(
      async () => daemon2.repository.getAppState(),
      (st) => st.currentPlaybackId === clip2PlaybackId && st.playIntent === 'playing' && st.resumePositionMs >= 1400,
      5_000,
      50,
      'SQLite checkpoint saved for clip2 in playing state',
    );

    // Offline pause preservation test: stop daemon2 while SQLite holds `playing`, press Enter OFFLINE to pause,
    // restart daemon3, and verify offline pause survives reconnect (SQLite's stale `playing` must NOT unpause video!)
    await daemon2.close();
    runtimes.pop();
    await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) => s.dataset.connection === 'disconnected',
      6_000,
      80,
      'disconnect before offline pause test',
    );
    const offlinePaused = await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });
    expect(offlinePaused.dataset.playIntent).toBe('paused');
    expect(offlinePaused.video?.paused).toBe(true);

    const daemon3 = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-c4-3',
      volumeOptions: { expectedVolumeId: 'vol-c4' },
    });
    runtimes.push(daemon3);

    const reconnectedPausedStatus = await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) =>
        s.dataset.connection === 'connected' &&
        s.dataset.daemonEpoch === 'epoch-c4-3' &&
        daemon3.repository.getAppState().playIntent === 'paused',
      8_000,
      80,
      'offline pause preserved across daemon reconnect',
    );
    expect(reconnectedPausedStatus.dataset.playbackId).toBe(clip2PlaybackId);
    expect(reconnectedPausedStatus.dataset.playIntent).toBe('paused');
    expect(reconnectedPausedStatus.video?.paused).toBe(true);

    // Resume playback before testing Shelf + continue_watching
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });

    // Switch to clip1 via Shelf (navigate from current focus to clip1ItemId and press Enter)
    const shelfStatus = await electron1.command<ElectronStatusSnapshot>('key', { key: 'ArrowUp' });
    expect(shelfStatus.dataset.shelfOpen).toBe('true');
    expect(shelfStatus.shelfCards.length).toBeGreaterThanOrEqual(2);
    expect(shelfStatus.shelfCards[0]?.focusId).toBe('continue_watching');

    const curIdx1 = shelfStatus.shelfCards.findIndex((c) => c.focused);
    const clip1Idx = shelfStatus.shelfCards.findIndex((c) => c.focusId === clip1ItemId);
    expect(curIdx1).toBeGreaterThanOrEqual(0);
    expect(clip1Idx).toBeGreaterThan(0);
    for (let step = curIdx1; step < clip1Idx; step += 1) {
      await electron1.command<ElectronStatusSnapshot>('key', { key: 'ArrowDown' });
    }
    for (let step = curIdx1; step > clip1Idx; step -= 1) {
      await electron1.command<ElectronStatusSnapshot>('key', { key: 'ArrowUp' });
    }
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });
    const switchedToClip1 = await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) =>
        s.dataset.shelfOpen === 'false' &&
        s.dataset.itemId === clip1ItemId &&
        s.dataset.playbackId !== clip2PlaybackId &&
        s.dataset.curtain === 'revealed' &&
        s.video !== null &&
        s.video.currentTime >= 0.05,
      8_000,
      80,
      'Shelf manual switch to clip1',
    );
    const clip1ReselectedPlaybackId = switchedToClip1.dataset.playbackId!;

    // Open Shelf again, move focus to pinned `continue_watching` (index 0), assert it is focused, and press Enter to resume clip2!
    let shelf2 = await electron1.command<ElectronStatusSnapshot>('key', { key: 'ArrowUp' });
    const curIdx2 = shelf2.shelfCards.findIndex((c) => c.focused);
    for (let step = curIdx2; step > 0; step -= 1) {
      shelf2 = await electron1.command<ElectronStatusSnapshot>('key', { key: 'ArrowUp' });
    }
    expect(shelf2.shelfCards[0]).toEqual({ focusId: 'continue_watching', focused: true });
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });

    const resumedClip2Status = await pollUntil(
      () => electron1.command<ElectronStatusSnapshot>('status'),
      (s) =>
        s.dataset.shelfOpen === 'false' &&
        s.dataset.itemId === clip2ItemId &&
        s.dataset.playbackId !== clip1ReselectedPlaybackId &&
        s.dataset.curtain === 'revealed' &&
        s.curtainOpacity === '0' &&
        s.video !== null &&
        s.video.currentTime >= 1.4,
      10_000,
      80,
      'continue_watching Enter resumes clip2 past 1.4s',
    );
    const finalClip2PlaybackId = resumedClip2Status.dataset.playbackId!;

    // Save exact SQLite checkpoint and keep `playing` intent before SIGKILL so Electron #2 tests real RVFC reveal + mediaTime
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });
    await electron1.command<ElectronStatusSnapshot>('key', { key: 'Enter' });
    await pollUntil(
      async () => daemon3.repository.getAppState(),
      (st) =>
        st.currentPlaybackId === finalClip2PlaybackId &&
        st.playIntent === 'playing' &&
        st.resumePositionMs >= 1400,
      5_000,
      50,
      'exact SQLite checkpoint before SIGKILL',
    );
    const persistedState = daemon3.repository.getAppState();
    const persistedPositionMs = persistedState.resumePositionMs;
    expect(persistedPositionMs).toBeGreaterThanOrEqual(1400);

    // Measure full crash recovery latency starting from SIGKILL through Electron #2 first RVFC revealed frame!
    const recoverStartMs = performance.now();
    await electron1.forceKill();
    electrons.pop();

    const electron2 = await ElectronDriverClient.launch({
      controlSocketPath: controlSock,
      objectsDir,
      userDataDir: userData2,
      showWindow: false,
    });
    electrons.push(electron2);

    const recoveredStatus = await pollUntil(
      () => electron2.command<ElectronStatusSnapshot>('status'),
      (s) =>
        s.dataset.connection === 'connected' &&
        s.dataset.curtain === 'revealed' &&
        s.dataset.playbackId === finalClip2PlaybackId &&
        s.revealedMediaTimeSec !== null,
      10_000,
      40,
      'Electron #2 SIGKILL crash recovery',
    );
    const recoveryLatencyMs = performance.now() - recoverStartMs;

    expect(recoveredStatus.dataset.itemId).toBe(clip2ItemId);
    expect(recoveredStatus.dataset.playbackId).toBe(finalClip2PlaybackId);
    const firstFrameMediaMs = recoveredStatus.revealedMediaTimeSec! * 1000;
    expect(firstFrameMediaMs).toBeGreaterThanOrEqual(persistedPositionMs - 300);
    expect(firstFrameMediaMs).toBeLessThanOrEqual(persistedPositionMs + 500);
    expect(recoveryLatencyMs).toBeLessThan(1_500);
  }, 60_000);
});
