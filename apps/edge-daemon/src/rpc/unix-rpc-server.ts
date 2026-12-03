import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import {
  LicenseStateSchema,
  MAX_NDJSON_LINE_BYTES,
  parseClientMessage,
  serializeNdjsonMessage,
  SUPPORTED_PROTOCOL_RANGE,
  type DaemonMessage,
  type LicenseState,
  type RpcErrorCode,
  type SnapshotPayload,
} from '@laodou/contracts';
import Database from 'better-sqlite3';
import { backupDatabase } from '../db/database.js';
import type { EdgeRepository } from '../db/repository.js';
import type { PlayoutService } from '../playout/playout-service.js';

const MAX_PENDING_LINES = 64;
const MAX_PENDING_BYTES = 2 * MAX_NDJSON_LINE_BYTES;
const MAX_WRITABLE_BUFFER_BYTES = 4 * MAX_NDJSON_LINE_BYTES;

const inProcessSocketLocks = new Map<string, Promise<void>>();

async function withInProcessSocketMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessSocketLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  inProcessSocketLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (inProcessSocketLocks.get(key) === tail) {
      inProcessSocketLocks.delete(key);
    }
  }
}

type SocketProbeResult = 'alive' | 'stale' | 'missing';

function probeLiveUnixSocket(socketPath: string, timeoutMs = 250): Promise<SocketProbeResult> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      fn();
    };
    const timer = setTimeout(() => finish(() => resolve('alive')), timeoutMs);
    client.once('connect', () => finish(() => resolve('alive')));
    client.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        finish(() => resolve('stale'));
      } else if (err.code === 'ENOENT') {
        finish(() => resolve('missing'));
      } else {
        finish(() => reject(err));
      }
    });
  });
}

/**
 * Acquire an OS-kernel POSIX fcntl advisory exclusive lock (auto-released by the
 * kernel even on SIGKILL) around Unix socket probe, stale cleanup, and bind.
 * Also handles empty 0-byte lock files cleanly without JSON parsing.
 */
function acquireKernelStartupLock(lockPath: string): () => void {
  const lockDb = new Database(lockPath);
  try {
    lockDb.pragma('busy_timeout = 5000');
    lockDb.pragma('locking_mode = EXCLUSIVE');
    lockDb.exec('BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS _startup_lock (id INTEGER PRIMARY KEY);');
  } catch (err) {
    try {
      lockDb.close();
    } catch {
      // Ignore close failure
    }
    throw err;
  }

  return () => {
    try {
      if (lockDb.inTransaction) {
        lockDb.exec('COMMIT');
      }
    } finally {
      lockDb.close();
    }
  };
}

function ensurePrivateSocketDir(socketPath: string): string {
  const dir = path.dirname(socketPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Socket parent directory must be a real non-symlink directory: ${dir}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && dirStat.uid !== uid) {
    throw new Error(`Socket parent directory ${dir} is owned by uid ${dirStat.uid}, expected ${uid}`);
  }
  fs.chmodSync(dir, 0o700);
  return path.join(fs.realpathSync(dir), path.basename(socketPath));
}

export async function listenUnixServer(server: net.Server, socketPath: string): Promise<number> {
  const canonicalSocketPath = ensurePrivateSocketDir(socketPath);
  return withInProcessSocketMutex(canonicalSocketPath, async () => {
    const releaseKernelLock = acquireKernelStartupLock(`${canonicalSocketPath}.lock`);
    try {
      if (fs.existsSync(canonicalSocketPath)) {
        const stat = fs.lstatSync(canonicalSocketPath);
        if (!stat.isSocket()) {
          throw new Error(`Refusing to remove non-socket path at ${canonicalSocketPath}`);
        }
        const probe = await probeLiveUnixSocket(canonicalSocketPath);
        if (probe === 'alive') {
          throw new Error(`Refusing to steal active Unix socket at ${canonicalSocketPath}`);
        }
        if (probe === 'stale') {
          fs.unlinkSync(canonicalSocketPath);
        }
      }

      return await new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          try {
            fs.chmodSync(canonicalSocketPath, 0o600);
            const boundIno = fs.lstatSync(canonicalSocketPath).ino;
            resolve(boundIno);
          } catch (chmodErr) {
            reject(chmodErr);
          }
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(canonicalSocketPath);
      });
    } finally {
      releaseKernelLock();
    }
  });
}

export function closeUnixServer(
  server: net.Server,
  socketPath: string,
  boundInode: number | null,
  openSockets: Set<net.Socket>,
): Promise<void> {
  for (const sock of openSockets) {
    sock.destroy();
  }
  openSockets.clear();

  return new Promise((resolve) => {
    server.close(() => {
      if (boundInode !== null && fs.existsSync(socketPath)) {
        try {
          const stat = fs.lstatSync(socketPath);
          if (stat.isSocket() && stat.ino === boundInode) {
            fs.unlinkSync(socketPath);
          }
        } catch {
          // Best-effort ownership-checked cleanup
        }
      }
      resolve();
    });
  });
}

/**
 * Attach a strict byte- and queue-bounded NDJSON reader to a stream socket.
 * Applies socket read backpressure when queued lines grow, drops pending work immediately
 * on close, and rejects frames exceeding `MAX_NDJSON_LINE_BYTES` before buffering unbounded bytes.
 */
export function attachBoundedNdjsonReader(
  socket: net.Socket,
  onLine: (line: string) => Promise<void>,
  onOverflow: (reason: string) => void,
): void {
  let buffered: Buffer = Buffer.alloc(0);
  const pendingLines: Array<{ line: string; bytes: number }> = [];
  let pendingBytes = 0;
  let draining = false;
  let terminated = false;

  const stop = () => {
    terminated = true;
    buffered = Buffer.alloc(0);
    pendingLines.length = 0;
    pendingBytes = 0;
  };

  socket.once('close', stop);
  socket.once('error', stop);

  const drainQueue = async () => {
    if (draining) return;
    draining = true;
    try {
      while (!terminated && !socket.destroyed && pendingLines.length > 0) {
        const entry = pendingLines.shift()!;
        pendingBytes -= entry.bytes;
        if (!socket.destroyed && socket.isPaused() && pendingLines.length < MAX_PENDING_LINES / 2 && pendingBytes < MAX_PENDING_BYTES / 2) {
          socket.resume();
        }
        await onLine(entry.line);
      }
    } catch {
      if (!socket.destroyed) {
        socket.destroy();
      }
    } finally {
      draining = false;
      if (!terminated && !socket.destroyed && pendingLines.length > 0) {
        void drainQueue();
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    if (terminated || socket.destroyed) return;
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);

    while (buffered.length > 0 && !terminated) {
      const newlineIdx = buffered.indexOf(0x0a);
      if (newlineIdx === -1) {
        if (buffered.length > MAX_NDJSON_LINE_BYTES) {
          stop();
          onOverflow(`NDJSON frame exceeds MAX_NDJSON_LINE_BYTES (${MAX_NDJSON_LINE_BYTES})`);
        }
        break;
      }

      if (newlineIdx > MAX_NDJSON_LINE_BYTES) {
        stop();
        onOverflow(`NDJSON frame exceeds MAX_NDJSON_LINE_BYTES (${MAX_NDJSON_LINE_BYTES})`);
        break;
      }

      let rawSlice = buffered.subarray(0, newlineIdx);
      buffered = buffered.subarray(newlineIdx + 1);

      if (rawSlice.length > 0 && rawSlice[rawSlice.length - 1] === 0x0d) {
        rawSlice = rawSlice.subarray(0, rawSlice.length - 1);
      }

      const lineBytes = rawSlice.length;
      if (pendingLines.length >= MAX_PENDING_LINES || pendingBytes + lineBytes > MAX_PENDING_BYTES) {
        stop();
        onOverflow('Connection NDJSON pending queue exceeded limit');
        break;
      }

      pendingLines.push({ line: rawSlice.toString('utf8'), bytes: lineBytes });
      pendingBytes += lineBytes;
    }

    if (
      !terminated &&
      !socket.destroyed &&
      (pendingLines.length >= MAX_PENDING_LINES / 2 || pendingBytes >= MAX_PENDING_BYTES / 2)
    ) {
      socket.pause();
    }

    if (!terminated && pendingLines.length > 0) {
      void drainQueue();
    }
  });
}

function writeNdjson(socket: net.Socket, message: DaemonMessage): void {
  if (socket.destroyed || !socket.writable) return;
  if (socket.writableLength > MAX_WRITABLE_BUFFER_BYTES) {
    socket.destroy(new Error('Socket write buffer overflow (slow consumer)'));
    return;
  }
  const ok = socket.write(serializeNdjsonMessage(message));
  if (!ok && socket.writableLength > MAX_WRITABLE_BUFFER_BYTES) {
    socket.destroy(new Error('Socket write backpressure exceeded limit'));
  }
}

function writeError(
  socket: net.Socket,
  requestId: string | null,
  code: RpcErrorCode,
  message: string,
): void {
  writeNdjson(socket, {
    type: 'error',
    requestId,
    ok: false,
    error: { code, message },
  });
}

export interface KioskRpcServerOptions {
  socketPath: string;
  playoutService: PlayoutService;
  /** Test hook invoked strictly AFTER SQLite commit and BEFORE select_ack is sent. */
  onAfterSelectCommit?: (ctx: {
    commandId: string;
    playbackId: string;
    socket: net.Socket;
  }) => void;
}

interface ActiveKioskConnection {
  socket: net.Socket;
  lastReportSeq: number;
}

/**
 * Private Unix Stream Socket server implementing the 3-method Kiosk control contract
 * (`attach`, `select`, `report`) + `snapshot` push.
 */
export class KioskRpcServer {
  private readonly socketPath: string;
  private readonly playoutService: PlayoutService;
  private readonly onAfterSelectCommit: KioskRpcServerOptions['onAfterSelectCommit'];
  private readonly server: net.Server;
  private readonly openSockets = new Set<net.Socket>();
  private activeConnection: ActiveKioskConnection | null = null;
  private boundInode: number | null = null;

  constructor(options: KioskRpcServerOptions) {
    this.socketPath = options.socketPath;
    this.playoutService = options.playoutService;
    this.onAfterSelectCommit = options.onAfterSelectCommit;

    this.server = net.createServer((socket) => this.handleConnection(socket));
    this.playoutService.setSnapshotListener((snapshot) => this.pushSnapshot(snapshot));
  }

  async start(): Promise<void> {
    this.boundInode = await listenUnixServer(this.server, this.socketPath);
  }

  async close(): Promise<void> {
    this.playoutService.setSnapshotListener(undefined);
    this.activeConnection = null;
    const ino = this.boundInode;
    this.boundInode = null;
    await closeUnixServer(this.server, this.socketPath, ino, this.openSockets);
  }

  pushSnapshot(snapshot: SnapshotPayload): void {
    if (this.activeConnection && !this.activeConnection.socket.destroyed) {
      writeNdjson(this.activeConnection.socket, {
        type: 'snapshot',
        snapshot,
      });
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.openSockets.add(socket);

    socket.on('close', () => {
      this.openSockets.delete(socket);
      if (this.activeConnection?.socket === socket) {
        this.activeConnection = null;
      }
    });

    socket.on('error', () => {
      // Handled via close cleanup
    });

    attachBoundedNdjsonReader(
      socket,
      async (line) => {
        await this.handleLine(socket, line);
      },
      (reason) => {
        writeError(socket, null, 'INVALID_MESSAGE', reason);
        socket.destroy();
      },
    );
  }

  private async handleLine(socket: net.Socket, rawLine: string): Promise<void> {
    if (socket.destroyed) return;
    const parsed = parseClientMessage(rawLine);
    if (!parsed.ok) {
      let maybeRequestId: string | null = null;
      try {
        const raw = JSON.parse(rawLine) as { requestId?: unknown };
        if (typeof raw?.requestId === 'string' && raw.requestId.trim().length > 0 && raw.requestId.length <= 128) {
          maybeRequestId = raw.requestId;
        }
      } catch {
        // Ignore JSON parse failure
      }
      writeError(socket, maybeRequestId, 'INVALID_MESSAGE', parsed.error);
      return;
    }

    const msg = parsed.value;
    if (msg.method === 'attach') {
      if (this.activeConnection?.socket === socket) {
        writeError(
          socket,
          msg.requestId,
          'INVALID_MESSAGE',
          'Duplicate attach on an already-attached socket is disallowed',
        );
        return;
      }

      if (
        msg.protocolVersion < SUPPORTED_PROTOCOL_RANGE.min ||
        msg.protocolVersion > SUPPORTED_PROTOCOL_RANGE.max
      ) {
        writeError(
          socket,
          msg.requestId,
          'UNSUPPORTED_PROTOCOL',
          `Unsupported protocolVersion ${msg.protocolVersion}; supported range [${SUPPORTED_PROTOCOL_RANGE.min}, ${SUPPORTED_PROTOCOL_RANGE.max}]`,
        );
        return;
      }

      if (this.activeConnection && this.activeConnection.socket !== socket) {
        const staleSocket = this.activeConnection.socket;
        this.activeConnection = null;
        staleSocket.destroy();
      }

      this.activeConnection = { socket, lastReportSeq: 0 };
      writeNdjson(socket, {
        type: 'attach_ack',
        requestId: msg.requestId,
        ok: true,
        protocolVersion: 1,
        snapshot: this.playoutService.getSnapshot(),
      });
      return;
    }

    if (!this.activeConnection || this.activeConnection.socket !== socket) {
      writeError(socket, msg.requestId, 'NOT_ATTACHED', 'Client must attach before calling RPC methods');
      return;
    }

    if (msg.method === 'select') {
      const res = this.playoutService.handleSelect({
        commandId: msg.commandId,
        daemonEpoch: msg.daemonEpoch,
        revision: msg.revision,
        itemId: msg.itemId,
        startMode: msg.startMode,
      });

      if (!res.ok) {
        writeError(socket, msg.requestId, res.code, res.message);
        return;
      }

      this.onAfterSelectCommit?.({
        commandId: msg.commandId,
        playbackId: res.playbackId,
        socket,
      });

      if (socket.destroyed || this.activeConnection?.socket !== socket) {
        return;
      }

      writeNdjson(socket, {
        type: 'select_ack',
        requestId: msg.requestId,
        ok: true,
        commandId: msg.commandId,
        playbackId: res.playbackId,
        daemonEpoch: res.daemonEpoch,
        revision: res.revision,
        deduplicated: res.deduplicated,
      });

      if (!res.deduplicated) {
        this.pushSnapshot(this.playoutService.getSnapshot());
      }
      return;
    }

    // msg.method === 'report'
    if (msg.seq <= this.activeConnection.lastReportSeq) {
      writeError(
        socket,
        msg.requestId,
        'NON_MONOTONIC_SEQ',
        `Expected report seq > ${this.activeConnection.lastReportSeq}, got ${msg.seq}`,
      );
      return;
    }

    this.activeConnection.lastReportSeq = msg.seq;
    const reportRes = this.playoutService.handleReport({
      playbackId: msg.playbackId,
      observation: msg.observation,
    });

    writeNdjson(socket, {
      type: 'report_ack',
      requestId: msg.requestId,
      ok: true,
      accepted: reportRes.accepted,
      stalePlayback: reportRes.stalePlayback,
      playbackId: msg.playbackId,
      seq: msg.seq,
    });

    if (reportRes.revisionBumped) {
      this.pushSnapshot(this.playoutService.getSnapshot());
    }
  }
}

export const AdminRequestSchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('authorize_source'),
      requestId: z.string().min(1).max(128),
      sourceKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
      displayName: z.string().min(1).max(128),
      licenseState: LicenseStateSchema,
      permissionNote: z.string().min(1).max(500),
    })
    .strict(),
  z
    .object({
      method: z.literal('import_batch'),
      requestId: z.string().min(1).max(128),
      batchId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    })
    .strict(),
  z
    .object({
      method: z.literal('backup_db'),
      requestId: z.string().min(1).max(128),
      destPath: z.string().min(1).max(512),
    })
    .strict(),
]);
export type AdminRequest = z.infer<typeof AdminRequestSchema>;

export const AdminResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      requestId: z.string().nullable(),
      ok: z.literal(true),
      result: z.record(z.unknown()),
    })
    .strict(),
  z
    .object({
      requestId: z.string().nullable(),
      ok: z.literal(false),
      error: z.string().min(1),
    })
    .strict(),
]);
export type AdminResponse = z.infer<typeof AdminResponseSchema>;

export interface BatchImporterLike {
  importBatch: (batchId: string) => Promise<{
    batchId: string;
    insertedCount: number;
    deduplicatedCount: number;
  }>;
}

/**
 * Private admin Unix Socket for `edge-admin` (`authorize-source`, `import`, `backup`),
 * keeping SQLite single-writer inside `edge-daemon` and enforcing safe backup paths.
 */
export class AdminRpcServer {
  private readonly socketPath: string;
  private readonly db: Database.Database;
  private readonly repository: EdgeRepository;
  private readonly batchImporter: BatchImporterLike;
  private readonly allowedBackupDir: string;
  private readonly onSourcesUpdated: (() => void) | undefined;
  private readonly nowMs: () => number;
  private readonly server: net.Server;
  private readonly openSockets = new Set<net.Socket>();
  private adminQueue: Promise<void> = Promise.resolve();
  private boundInode: number | null = null;

  constructor(options: {
    socketPath: string;
    db: Database.Database;
    repository: EdgeRepository;
    batchImporter: BatchImporterLike;
    allowedBackupDir: string;
    onSourcesUpdated?: () => void;
    nowMs?: () => number;
  }) {
    this.socketPath = options.socketPath;
    this.db = options.db;
    this.repository = options.repository;
    this.batchImporter = options.batchImporter;
    this.allowedBackupDir = options.allowedBackupDir;
    this.onSourcesUpdated = options.onSourcesUpdated;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.server = net.createServer((socket) => this.handleConnection(socket));
  }

  async start(): Promise<void> {
    this.boundInode = await listenUnixServer(this.server, this.socketPath);
  }

  async close(): Promise<void> {
    const ino = this.boundInode;
    this.boundInode = null;
    await closeUnixServer(this.server, this.socketPath, ino, this.openSockets);
  }

  private writeAdminResponse(socket: net.Socket, res: AdminResponse): void {
    if (socket.destroyed || !socket.writable) return;
    if (socket.writableLength > MAX_WRITABLE_BUFFER_BYTES) {
      socket.destroy();
      return;
    }
    socket.write(`${JSON.stringify(res)}\n`);
  }

  private handleConnection(socket: net.Socket): void {
    this.openSockets.add(socket);
    socket.on('close', () => {
      this.openSockets.delete(socket);
    });
    socket.on('error', () => {
      // Handled via close
    });

    attachBoundedNdjsonReader(
      socket,
      async (line) => {
        this.adminQueue = this.adminQueue.then(async () => {
          if (!socket.destroyed) {
            await this.processLine(socket, line);
          }
        });
        await this.adminQueue;
      },
      (reason) => {
        this.writeAdminResponse(socket, {
          requestId: null,
          ok: false,
          error: reason,
        });
        socket.destroy();
      },
    );
  }

  private async processLine(socket: net.Socket, line: string): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      this.writeAdminResponse(socket, {
        requestId: null,
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid JSON',
      });
      return;
    }

    const parsed = AdminRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const reqId =
        raw && typeof raw === 'object' && 'requestId' in raw && typeof raw.requestId === 'string'
          ? raw.requestId
          : null;
      this.writeAdminResponse(socket, {
        requestId: reqId,
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
      });
      return;
    }

    const req = parsed.data;
    try {
      if (req.method === 'authorize_source') {
        const licenseState: LicenseState = req.licenseState;
        this.repository.upsertSource({
          sourceKey: req.sourceKey,
          displayName: req.displayName,
          licenseState,
          permissionNote: req.permissionNote,
          createdAtMs: this.nowMs(),
        });
        this.onSourcesUpdated?.();
        this.writeAdminResponse(socket, {
          requestId: req.requestId,
          ok: true,
          result: {
            sourceKey: req.sourceKey,
            licenseState,
          },
        });
      } else if (req.method === 'import_batch') {
        const result = await this.batchImporter.importBatch(req.batchId);
        this.writeAdminResponse(socket, {
          requestId: req.requestId,
          ok: true,
          result,
        });
      } else {
        const savedPath = await backupDatabase(this.db, req.destPath, {
          allowedBackupDir: this.allowedBackupDir,
        });
        this.writeAdminResponse(socket, {
          requestId: req.requestId,
          ok: true,
          result: { destPath: savedPath },
        });
      }
    } catch (err) {
      this.writeAdminResponse(socket, {
        requestId: req.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
