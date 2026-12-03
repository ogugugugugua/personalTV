import { randomUUID } from 'node:crypto';
import net from 'node:net';
import {
  MAX_NDJSON_LINE_BYTES,
  parseDaemonMessage,
  PROTOCOL_VERSION,
  serializeNdjsonMessage,
  shouldAcceptSnapshot,
  type ClientMessage,
  type DaemonMessage,
  type ReportObservation,
  type SnapshotPayload,
  type SnapshotVersionCursor,
  type StartMode,
} from '@laodou/contracts';
import type {
  DaemonConnectionState,
  KioskConnectionStatePush,
  KioskInitialState,
  KioskReportResult,
  KioskSelectResult,
  KioskSnapshotPush,
} from './ipc-channels.js';
import type { MediaWhitelist } from './media-protocol.js';

export interface DaemonClientOptions {
  controlSocketPath: string;
  whitelist: MediaWhitelist;
  reconnectMinDelayMs?: number;
  reconnectMaxDelayMs?: number;
  requestTimeoutMs?: number;
  onSnapshot?: (event: KioskSnapshotPush) => void;
  onConnectionStateChange?: (event: KioskConnectionStatePush) => void;
}

interface PendingRequest {
  kind: 'select' | 'report';
  resolve: (msg: DaemonMessage) => void;
  reject: (err: Error, reasonKind: 'disconnect' | 'timeout' | 'stopped') => void;
  timer: NodeJS.Timeout;
}

interface PendingSelectReplay {
  payload: {
    commandId: string;
    daemonEpoch: string;
    revision: number;
    itemId: string;
    startMode: StartMode;
  };
  resolve: (res: KioskSelectResult) => void;
  timer: NodeJS.Timeout;
  inflightRequestId: string | null;
}

export function extractWhitelistedSha256s(snapshot: SnapshotPayload): string[] {
  const sha256s = new Set<string>();
  for (const item of snapshot.catalog) {
    sha256s.add(item.assetSha256);
  }
  if (snapshot.continueWatching) {
    sha256s.add(snapshot.continueWatching.assetSha256);
  }
  if (snapshot.playback) {
    sha256s.add(snapshot.playback.assetSha256);
  }
  return [...sha256s];
}

function nowMonotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

/**
 * Persistent NDJSON Unix-socket client for `control.sock`.
 * - Frames messages by raw `\n` bytes before UTF-8 decoding (preventing split multi-byte CJK corruption).
 * - Processes `attach_ack` synchronously in the frame loop so same-chunk `snapshot` pushes stay strictly ordered.
 * - Preserves caller's `{ commandId, daemonEpoch, revision }` verbatim and replays ambiguous disconnected
 *   `select` attempts with the exact original identity once upon reconnect.
 * - Preserves `MediaWhitelist` across daemon disconnects so offline playback continues cleanly.
 */
export class DaemonClient {
  private readonly controlSocketPath: string;
  private readonly whitelist: MediaWhitelist;
  private readonly reconnectMinDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onSnapshot: ((event: KioskSnapshotPush) => void) | undefined;
  private readonly onConnectionStateChange:
    | ((event: KioskConnectionStatePush) => void)
    | undefined;

  private socket: net.Socket | null = null;
  private chunkBuffer: Buffer = Buffer.alloc(0);
  private connectionSeq = 0;
  private nextReportSeq = 0;
  private socketAttached = false;
  private activeAttachRequestId: string | null = null;
  private attachTimer: NodeJS.Timeout | null = null;

  private connectionState: DaemonConnectionState = 'disconnected';
  private lastCursor: SnapshotVersionCursor | null = null;
  private latestSnapshot: KioskSnapshotPush | null = null;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private pendingSelectReplay: PendingSelectReplay | null = null;

  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;
  private lastAttemptMonoMs = 0;

  constructor(options: DaemonClientOptions) {
    this.controlSocketPath = options.controlSocketPath;
    this.whitelist = options.whitelist;
    this.reconnectMinDelayMs = options.reconnectMinDelayMs ?? 150;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 2_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.onSnapshot = options.onSnapshot;
    this.onConnectionStateChange = options.onConnectionStateChange;
  }

  start(): void {
    if (this.stopped) return;
    this.connectNow();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearAttachTimer();
    this.clearPendingSelectReplay({
      ok: false,
      code: 'CLIENT_STOPPED',
      message: 'DaemonClient stopped',
    });
    this.rejectAllPending(new Error('DaemonClient stopped'), 'stopped');
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.socketAttached = false;
    this.activeAttachRequestId = null;
    this.chunkBuffer = Buffer.alloc(0);
    this.setConnectionState('disconnected');
  }

  getInitialState(): KioskInitialState {
    return {
      snapshot: this.latestSnapshot,
      connectionState: this.connectionState,
      connectionSeq: this.connectionSeq,
    };
  }

  async select(params: {
    commandId: string;
    daemonEpoch: string;
    revision: number;
    itemId: string;
    startMode: StartMode;
  }): Promise<KioskSelectResult> {
    if (this.stopped) {
      return {
        ok: false,
        code: 'CLIENT_STOPPED',
        message: 'DaemonClient stopped',
      };
    }

    // Newer manual select supersedes any older unacknowledged select replay.
    this.clearPendingSelectReplay({
      ok: false,
      code: 'SUPERSEDED',
      message: 'Superseded by newer select command',
    });

    if (
      this.connectionState !== 'connected' ||
      !this.socketAttached ||
      !this.socket ||
      this.socket.destroyed
    ) {
      return {
        ok: false,
        code: 'DAEMON_DISCONNECTED',
        message: 'Edge daemon is temporarily unavailable',
      };
    }

    const requestId = randomUUID();
    const msg: ClientMessage = {
      method: 'select',
      requestId,
      commandId: params.commandId,
      daemonEpoch: params.daemonEpoch,
      revision: params.revision,
      itemId: params.itemId,
      startMode: params.startMode,
    };

    try {
      const reply = await this.sendRequest(msg, 'select');
      return this.mapSelectReply(reply);
    } catch (err) {
      const reasonKind = (err as Error & { reasonKind?: string }).reasonKind;
      if (reasonKind === 'disconnect' && !this.stopped) {
        // Socket dropped after write before ACK arrived: keep exact commandId + epoch/revision for one replay on attach.
        return new Promise<KioskSelectResult>((resolve) => {
          const timer = setTimeout(() => {
            if (this.pendingSelectReplay?.payload.commandId === params.commandId) {
              this.pendingSelectReplay = null;
            }
            resolve({
              ok: false,
              code: 'SELECT_RETRY_TIMEOUT',
              message: 'Timed out waiting for reconnect to replay unacknowledged select',
            });
          }, this.requestTimeoutMs);

          this.pendingSelectReplay = {
            payload: {
              commandId: params.commandId,
              daemonEpoch: params.daemonEpoch,
              revision: params.revision,
              itemId: params.itemId,
              startMode: params.startMode,
            },
            resolve,
            timer,
            inflightRequestId: null,
          };
        });
      }

      return {
        ok: false,
        code: 'RPC_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async report(params: {
    playbackId: string;
    observation: ReportObservation;
  }): Promise<KioskReportResult> {
    if (
      this.stopped ||
      this.connectionState !== 'connected' ||
      !this.socketAttached ||
      !this.socket ||
      this.socket.destroyed
    ) {
      return { ok: false, accepted: false, stalePlayback: false };
    }

    this.nextReportSeq += 1;
    const seq = this.nextReportSeq;
    const requestId = randomUUID();

    try {
      const reply = await this.sendRequest(
        {
          method: 'report',
          requestId,
          playbackId: params.playbackId,
          seq,
          observation: params.observation,
        },
        'report',
      );
      if (reply.type === 'report_ack') {
        return {
          ok: true,
          accepted: reply.accepted,
          stalePlayback: reply.stalePlayback,
        };
      }
      return { ok: false, accepted: false, stalePlayback: false };
    } catch {
      return { ok: false, accepted: false, stalePlayback: false };
    }
  }

  private mapSelectReply(reply: DaemonMessage): KioskSelectResult {
    if (reply.type === 'select_ack') {
      return {
        ok: true,
        playbackId: reply.playbackId,
        deduplicated: reply.deduplicated,
      };
    }
    if (reply.type === 'error') {
      return {
        ok: false,
        code: reply.error.code,
        message: reply.error.message,
      };
    }
    return {
      ok: false,
      code: 'UNEXPECTED_REPLY',
      message: `Unexpected reply type ${reply.type}`,
    };
  }

  private clearPendingSelectReplay(resultIfSettled: KioskSelectResult): void {
    if (!this.pendingSelectReplay) return;
    const pending = this.pendingSelectReplay;
    this.pendingSelectReplay = null;
    clearTimeout(pending.timer);
    pending.resolve(resultIfSettled);
  }

  private clearAttachTimer(): void {
    if (this.attachTimer) {
      clearTimeout(this.attachTimer);
      this.attachTimer = null;
    }
  }

  private setConnectionState(state: DaemonConnectionState, errorMessage?: string): void {
    if (this.connectionState === state && errorMessage === undefined) return;
    this.connectionState = state;
    this.onConnectionStateChange?.({
      state,
      connectionSeq: this.connectionSeq,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
  }

  private connectNow(): void {
    if (this.stopped || this.socket) return;

    this.lastAttemptMonoMs = nowMonotonicMs();
    this.setConnectionState('connecting');

    const socket = net.createConnection(this.controlSocketPath);
    this.socket = socket;
    this.chunkBuffer = Buffer.alloc(0);
    this.socketAttached = false;
    this.activeAttachRequestId = null;
    let disconnectHandled = false;

    const handleDisconnect = (reason?: string) => {
      if (disconnectHandled) return;
      disconnectHandled = true;

      this.clearAttachTimer();
      if (this.socket === socket) {
        this.socket = null;
      }
      this.socketAttached = false;
      this.activeAttachRequestId = null;
      this.chunkBuffer = Buffer.alloc(0);

      socket.removeAllListeners();
      if (!socket.destroyed) {
        socket.destroy();
      }

      // IMPORTANT: Never clear this.whitelist on disconnect; cached CAS media must stay playable offline.
      this.rejectAllPending(new Error(reason ?? 'Control socket disconnected'), 'disconnect');
      this.setConnectionState('disconnected', reason);

      if (!this.stopped) {
        this.consecutiveFailures += 1;
        this.scheduleReconnect();
      }
    };

    socket.once('connect', () => {
      if (this.stopped || this.socket !== socket) {
        socket.destroy();
        return;
      }
      this.connectionSeq += 1;
      this.nextReportSeq = 0;
      const attachRequestId = randomUUID();
      this.activeAttachRequestId = attachRequestId;

      this.attachTimer = setTimeout(() => {
        if (this.socket === socket && !this.socketAttached) {
          handleDisconnect('Attach handshake timed out');
        }
      }, this.requestTimeoutMs);

      const frame = serializeNdjsonMessage({
        method: 'attach',
        requestId: attachRequestId,
        protocolVersion: PROTOCOL_VERSION,
      });
      socket.write(frame, 'utf8', (err) => {
        if (err) {
          handleDisconnect(err.message);
        }
      });
    });

    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return;
      this.chunkBuffer = Buffer.concat([this.chunkBuffer, chunk]);

      while (true) {
        const newlineIdx = this.chunkBuffer.indexOf(0x0a);
        if (newlineIdx === -1) {
          if (this.chunkBuffer.byteLength > MAX_NDJSON_LINE_BYTES) {
            handleDisconnect('NDJSON frame exceeded max line bytes');
            return;
          }
          break;
        }

        if (newlineIdx > MAX_NDJSON_LINE_BYTES) {
          handleDisconnect('NDJSON frame exceeded max line bytes');
          return;
        }

        const lineBuf = this.chunkBuffer.subarray(0, newlineIdx);
        this.chunkBuffer = this.chunkBuffer.subarray(newlineIdx + 1);
        const line = lineBuf.toString('utf8');
        if (line.trim().length === 0) continue;

        const parsed = parseDaemonMessage(line);
        if (!parsed.ok) {
          handleDisconnect(`Invalid daemon NDJSON message: ${parsed.error}`);
          return;
        }

        this.handleDaemonMessage(parsed.value, socket, handleDisconnect);
      }
    });

    socket.once('error', (err) => {
      handleDisconnect(err.message);
    });

    socket.once('close', () => {
      handleDisconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const exponent = Math.min(Math.max(0, this.consecutiveFailures - 1), 4);
    const targetDelay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectMinDelayMs * 2 ** exponent,
    );
    const elapsedMono = Math.max(0, nowMonotonicMs() - this.lastAttemptMonoMs);
    const waitMs = Math.max(50, targetDelay - elapsedMono);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectNow();
    }, waitMs);
  }

  private sendRequest(msg: ClientMessage, kind: 'select' | 'report'): Promise<DaemonMessage> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket || socket.destroyed) {
        const err = new Error('Control socket is not open') as Error & {
          reasonKind?: 'disconnect' | 'timeout' | 'stopped';
        };
        err.reasonKind = 'disconnect';
        reject(err);
        return;
      }

      const timer = setTimeout(() => {
        this.pendingRequests.delete(msg.requestId);
        const err = new Error(`RPC request ${msg.method} (${msg.requestId}) timed out`) as Error & {
          reasonKind?: 'disconnect' | 'timeout' | 'stopped';
        };
        err.reasonKind = 'timeout';
        reject(err);
      }, this.requestTimeoutMs);

      this.pendingRequests.set(msg.requestId, {
        kind,
        resolve,
        reject: (err, reasonKind) => {
          const tagged = err as Error & { reasonKind?: 'disconnect' | 'timeout' | 'stopped' };
          tagged.reasonKind = reasonKind;
          reject(tagged);
        },
        timer,
      });

      const frame = serializeNdjsonMessage(msg);
      socket.write(frame, 'utf8', (err) => {
        if (err) {
          const pending = this.pendingRequests.get(msg.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(msg.requestId);
            pending.reject(err, 'disconnect');
          }
        }
      });
    });
  }

  private rejectAllPending(err: Error, reasonKind: 'disconnect' | 'timeout' | 'stopped'): void {
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err, reasonKind);
      this.pendingRequests.delete(reqId);
    }
  }

  private replayPendingSelectOnAttach(): void {
    const replay = this.pendingSelectReplay;
    if (!replay || !this.socket || !this.socketAttached || this.socket.destroyed) return;

    const requestId = randomUUID();
    replay.inflightRequestId = requestId;

    void this.sendRequest(
      {
        method: 'select',
        requestId,
        ...replay.payload,
      },
      'select',
    )
      .then((reply) => {
        if (this.pendingSelectReplay === replay) {
          this.pendingSelectReplay = null;
          clearTimeout(replay.timer);
          replay.resolve(this.mapSelectReply(reply));
        }
      })
      .catch((err) => {
        if (this.pendingSelectReplay === replay) {
          this.pendingSelectReplay = null;
          clearTimeout(replay.timer);
          replay.resolve({
            ok: false,
            code: 'SELECT_REPLAY_FAILED',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
  }

  private handleDaemonMessage(
    msg: DaemonMessage,
    socket: net.Socket,
    handleDisconnect: (reason?: string) => void,
  ): void {
    if (this.socket !== socket) return;

    if (!this.socketAttached) {
      if (msg.type === 'attach_ack' && msg.requestId === this.activeAttachRequestId) {
        this.clearAttachTimer();
        this.socketAttached = true;
        this.activeAttachRequestId = null;
        this.consecutiveFailures = 0;
        this.applyIncomingSnapshot(msg.snapshot, true);
        this.setConnectionState('connected');
        this.replayPendingSelectOnAttach();
        return;
      }

      if (msg.type === 'error' && msg.requestId === this.activeAttachRequestId) {
        handleDisconnect(`Attach rejected: ${msg.error.code}`);
        return;
      }

      handleDisconnect(`Unexpected message type "${msg.type}" before attach_ack`);
      return;
    }

    if (msg.type === 'snapshot') {
      this.applyIncomingSnapshot(msg.snapshot, false);
      return;
    }

    const requestId = msg.requestId;
    if (requestId) {
      const pending = this.pendingRequests.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(requestId);
        pending.resolve(msg);
      }
    }
  }

  private applyIncomingSnapshot(snapshot: SnapshotPayload, isAttachResponse: boolean): void {
    const incomingCursor: SnapshotVersionCursor = {
      connectionSeq: this.connectionSeq,
      daemonEpoch: snapshot.daemonEpoch,
      revision: snapshot.revision,
    };

    if (!shouldAcceptSnapshot(this.lastCursor, incomingCursor, { isAttachResponse })) {
      return;
    }

    this.lastCursor = incomingCursor;
    this.whitelist.replaceAll(extractWhitelistedSha256s(snapshot));

    const push: KioskSnapshotPush = {
      connectionSeq: this.connectionSeq,
      snapshot,
      isAttachResponse,
    };
    this.latestSnapshot = push;
    this.onSnapshot?.(push);
  }
}
