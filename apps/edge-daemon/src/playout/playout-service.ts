import { randomUUID } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  type ReportObservation,
  type RpcErrorCode,
  type SnapshotCampaignShelf,
  type SnapshotPayload,
  type SnapshotShelfQuota,
  type StartMode,
} from '@laodou/contracts';
import { computeShanghaiNightClock } from '@laodou/domain';
import type { Phase2Repository } from '../db/phase2-repository.js';
import type { EdgeRepository, ReportTxResult } from '../db/repository.js';

const BASELINE_SHELF_QUOTA: SnapshotShelfQuota = {
  familiarSlots: 3,
  bridgeSlots: 2,
  noveltySlots: 1,
  campaignSlots: 0,
};

export interface PlayoutServiceOptions {
  daemonEpoch?: string;
  phase2Repository?: Phase2Repository;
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
  private readonly phase2Repository: Phase2Repository | undefined;
  private readonly nowMs: () => number;
  private readonly generateId: () => string;
  private onSnapshotChanged: ((snapshot: SnapshotPayload) => void) | undefined;
  private lastCampaignSignature: string | null = null;

  constructor(repository: EdgeRepository, options?: PlayoutServiceOptions) {
    this.repository = repository;
    this.daemonEpoch = options?.daemonEpoch ?? randomUUID();
    this.phase2Repository = options?.phase2Repository;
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

  private resolvePhase2ShelfOverlay(nowMs: number): {
    shelfQuota: SnapshotShelfQuota;
    campaignShelf: SnapshotCampaignShelf | null;
  } | null {
    if (!this.phase2Repository) {
      return null;
    }
    const activeConfig = this.phase2Repository.getActiveConfig(nowMs);
    if (!activeConfig.config.plugins.mini_series_shelf.enabled) {
      return {
        shelfQuota: BASELINE_SHELF_QUOTA,
        campaignShelf: null,
      };
    }

    const clock = computeShanghaiNightClock(nowMs);
    const schedule = this.phase2Repository.getPublishedCampaignsSchedule(clock);
    const active = schedule.activeCampaign;
    if (active === null || !active.view.isActive || active.view.tonightEpisode === null) {
      return {
        shelfQuota: BASELINE_SHELF_QUOTA,
        campaignShelf: null,
      };
    }

    const campaignShelf: SnapshotCampaignShelf = {
      campaignId: active.campaign.campaignId,
      revision: active.campaign.revision,
      title: active.campaign.title,
      firstNightId: active.campaign.firstNightId,
      inCatchUpWindow: active.view.inCatchUpWindow,
      catchUpEndsNightId: active.view.catchUpEndsNightId,
      shelfQuota: active.view.shelfQuota,
      tonightEpisode: active.view.tonightEpisode,
      episodes: active.view.episodes,
    };

    return {
      shelfQuota: active.view.shelfQuota,
      campaignShelf,
    };
  }

  getSnapshot(): SnapshotPayload {
    const generatedAtMs = this.nowMs();
    const overlay = this.resolvePhase2ShelfOverlay(generatedAtMs);
    if (overlay !== null) {
      this.lastCampaignSignature = JSON.stringify(overlay);
    }

    return {
      protocolVersion: PROTOCOL_VERSION,
      daemonEpoch: this.daemonEpoch,
      revision: this.revision,
      generatedAtMs,
      catalog: this.repository.listPlayableCatalog(),
      continueWatching: this.repository.getContinueWatching(),
      playback: this.repository.getCurrentPlaybackSnapshot(),
      ...(overlay !== null
        ? {
            shelfQuota: overlay.shelfQuota,
            campaignShelf: overlay.campaignShelf,
          }
        : {}),
    };
  }

  refreshScheduleIfChanged(): boolean {
    if (!this.phase2Repository) {
      return false;
    }
    const overlay = this.resolvePhase2ShelfOverlay(this.nowMs());
    const signature = overlay !== null ? JSON.stringify(overlay) : null;
    if (signature === this.lastCampaignSignature) {
      return false;
    }
    this.notifyCatalogUpdated();
    return true;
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
