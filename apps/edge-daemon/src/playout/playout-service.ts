import { randomUUID } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  type ReportObservation,
  type RpcErrorCode,
  type SnapshotPayload,
  type StartMode,
} from '@laodou/contracts';
import type { EdgeRepository, ReportTxResult } from '../db/repository.js';

export interface PlayoutServiceOptions {
  daemonEpoch?: string;
  nowMs?: () => number;
  generateId?: () => string;
  onSnapshotChanged?: (snapshot: SnapshotPayload) => void;
}

export type HandleSelectResult =
  | {
      ok: true;
      playbackId: string;
      daemonEpoch: string;
      revision: number;
      deduplicated: boolean;
    }
  | {
      ok: false;
      code: RpcErrorCode;
      message: string;
    };

/**
 * Coordinates playout state, monotonic revision counter, failed-item recovery guard,
 * and SQLite persistence within a single edge-daemon epoch.
 */
export class PlayoutService {
  readonly daemonEpoch: string;
  private revision = 1;
  private readonly failedItemIds = new Set<string>();
  private readonly repository: EdgeRepository;
  private readonly nowMs: () => number;
  private readonly generateId: () => string;
  private onSnapshotChanged: ((snapshot: SnapshotPayload) => void) | undefined;

  constructor(repository: EdgeRepository, options?: PlayoutServiceOptions) {
    this.repository = repository;
    this.daemonEpoch = options?.daemonEpoch ?? randomUUID();
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.generateId = options?.generateId ?? (() => randomUUID());
    this.onSnapshotChanged = options?.onSnapshotChanged;

    this.repository.ensureBootPlayback(this.nowMs(), this.generateId);
  }

  setSnapshotListener(listener: ((snapshot: SnapshotPayload) => void) | undefined): void {
    this.onSnapshotChanged = listener;
  }

  getRevision(): number {
    return this.revision;
  }

  getSnapshot(): SnapshotPayload {
    return {
      protocolVersion: PROTOCOL_VERSION,
      daemonEpoch: this.daemonEpoch,
      revision: this.revision,
      generatedAtMs: this.nowMs(),
      catalog: this.repository.listPlayableCatalog(),
      continueWatching: this.repository.getContinueWatching(),
      playback: this.repository.getCurrentPlaybackSnapshot(),
    };
  }

  handleSelect(params: {
    commandId: string;
    daemonEpoch: string;
    revision: number;
    itemId: string;
    startMode: StartMode;
  }): HandleSelectResult {
    const res = this.repository.executeSelectTransaction(params, {
      currentDaemonEpoch: this.daemonEpoch,
      currentRevision: this.revision,
      nowMs: this.nowMs(),
      generateId: this.generateId,
    });

    if (!res.ok) {
      return res;
    }

    if (!res.deduplicated) {
      this.revision = res.revision;
      this.failedItemIds.clear();
    }

    return {
      ok: true,
      playbackId: res.playbackId,
      daemonEpoch: res.daemonEpoch,
      revision: res.revision,
      deduplicated: res.deduplicated,
    };
  }

  handleReport(params: {
    playbackId: string;
    observation: ReportObservation;
  }): ReportTxResult {
    const res = this.repository.executeReportTransaction(params, {
      nowMs: this.nowMs(),
      generateId: this.generateId,
      failedItemIds: this.failedItemIds,
    });

    if (res.accepted && res.failedItemId !== undefined) {
      this.failedItemIds.add(res.failedItemId);
    }

    if (res.revisionBumped) {
      this.revision += 1;
    }

    return res;
  }

  notifyCatalogUpdated(): SnapshotPayload {
    this.failedItemIds.clear();
    this.repository.ensureBootPlayback(this.nowMs(), this.generateId);
    this.revision += 1;
    const snapshot = this.getSnapshot();
    this.onSnapshotChanged?.(snapshot);
    return snapshot;
  }
}
