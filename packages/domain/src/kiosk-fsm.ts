import {
  shouldAcceptSnapshot,
  type BranchRole,
  type CatalogItemSnapshot,
  type ContinueWatchingEntry,
  type CurrentPlaybackSnapshot,
  type SnapshotCampaignEpisode,
  type SnapshotCampaignShelf,
  type SnapshotPayload,
  type SnapshotShelfQuota,
  type StartMode,
} from '@laodou/contracts';
import type { TelemetryEventInput } from './honest-telemetry.js';

export const END_CARD_TIMEOUT_MS = 12_000 as const;
export const AUTO_ADVANCE_OK_BARRIER_MS = 1_500 as const;
export const BACK_LONG_PRESS_MS = 5_000 as const;
export const REWIND_SEGMENT_DELTA_MS = -15_000 as const;
export const CONTINUE_WATCHING_FOCUS_ID = 'continue_watching' as const;
export const CAMPAIGN_TONIGHT_FOCUS_ID = 'campaign_tonight' as const;
export const CAMPAIGN_EPISODE_FOCUS_PREFIX = 'campaign_ep:' as const;

const DEFAULT_SHELF_QUOTA: SnapshotShelfQuota = {
  familiarSlots: 3,
  bridgeSlots: 2,
  noveltySlots: 1,
  campaignSlots: 0,
};

export function campaignEpisodeFocusId(episodeNo: number): string {
  return `${CAMPAIGN_EPISODE_FOCUS_PREFIX}${episodeNo}`;
}

export function parseCampaignEpisodeFocusNo(focusId: string | null): number | null {
  if (!focusId || !focusId.startsWith(CAMPAIGN_EPISODE_FOCUS_PREFIX)) {
    return null;
  }
  const raw = focusId.slice(CAMPAIGN_EPISODE_FOCUS_PREFIX.length);
  if (!/^[1-9]\d*$/.test(raw)) {
    return null;
  }
  return Number(raw);
}

export type RemoteKey = 'UP' | 'DOWN' | 'LEFT' | 'RIGHT' | 'OK' | 'BACK';

export type KeyInputOrigin = 'user_app_key' | 'synthetic_healthcheck';

export type KioskSurface = 'playing' | 'shelf' | 'end_card';

export interface EndCardBranch {
  role: BranchRole;
  targetItemId: string;
  title: string;
}

export interface EndCardState {
  sourcePlaybackId: string;
  branches: readonly EndCardBranch[];
  focusedRole: BranchRole | null;
  openedAtMonoMs: number;
  timeoutAtMonoMs: number;
  nextAutoItemId: string | null;
}

export interface PendingSelectState {
  surfaceEpoch: number;
  previousPlaybackId: string | null;
  itemId: string;
  returnSurface: 'shelf' | 'end_card';
  returnShelfFocusId: string | null;
  returnEndCard: EndCardState | null;
  requestedAtMonoMs: number;
}

export interface BackHoldState {
  pressedAtMonoMs: number;
  restartTriggered: boolean;
}

/**
 * Isolated navigation state for synthetic_healthcheck probes so health checks
 * never close an open end_card, alter real playback timers, or mutate shelf focus.
 */
export interface SyntheticNavState {
  surface: KioskSurface;
  shelfFocusId: string | null;
  focusedBranchRole: BranchRole | null;
}

export interface KioskState {
  surface: KioskSurface;
  surfaceEpoch: number;
  connectionSeq: number | null;
  daemonEpoch: string | null;
  revision: number | null;
  catalog: readonly CatalogItemSnapshot[];
  continueWatching: ContinueWatchingEntry | null;
  playback: CurrentPlaybackSnapshot | null;
  shelfQuota: SnapshotShelfQuota;
  campaignShelf: SnapshotCampaignShelf | null;
  shelfFrozenCampaignShelf: SnapshotCampaignShelf | null;
  shelfNotice: string | null;
  endedPlaybackId: string | null;
  pendingSelect: PendingSelectState | null;
  shelfFocusId: string | null;
  endCard: EndCardState | null;
  pressedKeys: readonly RemoteKey[];
  blockedKeysUntilUp: readonly RemoteKey[];
  okBarrierUntilMonoMs: number | null;
  backHold: BackHoldState | null;
  syntheticNav: SyntheticNavState | null;
}

export type KioskEvent =
  | {
      type: 'APPLY_SNAPSHOT';
      connectionSeq: number;
      snapshot: SnapshotPayload;
      isAttachResponse?: boolean;
      nowMonoMs: number;
      nowWallMs?: number;
    }
  | {
      type: 'SELECT_FAILED';
      surfaceEpoch: number;
      itemId: string;
      nowMonoMs: number;
      nowWallMs: number;
    }
  | {
      type: 'KEY_DOWN';
      key: RemoteKey;
      origin?: KeyInputOrigin;
      repeat?: boolean;
      nowMonoMs: number;
      nowWallMs: number;
    }
  | {
      type: 'KEY_UP';
      key: RemoteKey;
      origin?: KeyInputOrigin;
      nowMonoMs: number;
      nowWallMs: number;
    }
  | {
      type: 'TICK';
      nowMonoMs: number;
      nowWallMs: number;
    }
  | {
      type: 'PLAYER_ENDED';
      playbackId: string;
      branches: readonly EndCardBranch[];
      nextAutoItemId: string | null;
      nowMonoMs: number;
      nowWallMs: number;
    };

export type KioskEffect =
  | {
      type: 'REQUEST_SELECT';
      surfaceEpoch: number;
      daemonEpoch: string;
      revision: number;
      itemId: string;
      startMode: StartMode;
      origin: 'user_app_key';
      chosenBranchRole?: BranchRole;
    }
  | {
      type: 'SYNTHETIC_NAV_CHECK';
      surfaceEpoch: number;
      action: 'select_item' | 'open_branch';
      itemId: string;
    }
  | {
      type: 'SET_PLAY_INTENT';
      surfaceEpoch: number;
      playbackId: string;
      playIntent: 'playing' | 'paused';
    }
  | {
      type: 'SEEK_RELATIVE';
      surfaceEpoch: number;
      playbackId: string;
      deltaMs: number;
    }
  | {
      type: 'AUTO_ADVANCE';
      surfaceEpoch: number;
      sourcePlaybackId: string;
      nextItemId: string | null;
      reason: 'no_branches' | 'end_card_timeout' | 'end_card_back';
    }
  | {
      type: 'REQUEST_KIOSK_RESTART';
      surfaceEpoch: number;
      reason: 'back_long_press_5s';
    }
  | {
      type: 'EMIT_TELEMETRY';
      event: TelemetryEventInput;
    };

export interface ReduceResult {
  state: KioskState;
  effects: readonly KioskEffect[];
}

export function createInitialKioskState(): KioskState {
  return {
    surface: 'playing',
    surfaceEpoch: 0,
    connectionSeq: null,
    daemonEpoch: null,
    revision: null,
    catalog: [],
    continueWatching: null,
    playback: null,
    shelfQuota: DEFAULT_SHELF_QUOTA,
    campaignShelf: null,
    shelfFrozenCampaignShelf: null,
    shelfNotice: null,
    endedPlaybackId: null,
    pendingSelect: null,
    shelfFocusId: null,
    endCard: null,
    pressedKeys: [],
    blockedKeysUntilUp: [],
    okBarrierUntilMonoMs: null,
    backHold: null,
    syntheticNav: null,
  };
}

/** Ordered list of focusable business IDs in the Magazine Shelf. */
export function getShelfFocusOrder(
  catalog: readonly CatalogItemSnapshot[],
  continueWatching: ContinueWatchingEntry | null,
  campaignShelf: SnapshotCampaignShelf | null = null,
): string[] {
  const ids: string[] = [];
  if (continueWatching !== null) {
    ids.push(CONTINUE_WATCHING_FOCUS_ID);
  }
  if (campaignShelf !== null) {
    ids.push(CAMPAIGN_TONIGHT_FOCUS_ID);
  }

  const campaignItemIds = new Set<string>();
  if (campaignShelf !== null) {
    for (const ep of campaignShelf.episodes) {
      if (ep.itemId !== null) {
        campaignItemIds.add(ep.itemId);
      }
    }
  }
  const nonCampaignItems =
    campaignShelf !== null
      ? catalog.filter((item) => !campaignItemIds.has(item.itemId))
      : catalog;
  const catalogItemsToShow = nonCampaignItems.length > 0 ? nonCampaignItems : catalog;

  for (const item of catalogItemsToShow) {
    ids.push(item.itemId);
  }

  if (campaignShelf !== null) {
    const otherEpisodes = [...campaignShelf.episodes]
      .filter((ep) => ep.episodeNo !== campaignShelf.tonightEpisode.episodeNo)
      .sort((a, b) => a.episodeNo - b.episodeNo);
    for (const ep of otherEpisodes) {
      ids.push(campaignEpisodeFocusId(ep.episodeNo));
    }
  }

  return ids;
}

function isCampaignFocusId(focusId: string): boolean {
  return focusId === CAMPAIGN_TONIGHT_FOCUS_ID || parseCampaignEpisodeFocusNo(focusId) !== null;
}

function reconcileShelfFocusId(
  currentFocusId: string | null,
  catalog: readonly CatalogItemSnapshot[],
  continueWatching: ContinueWatchingEntry | null,
  campaignShelf: SnapshotCampaignShelf | null = null,
): string | null {
  const order = getShelfFocusOrder(catalog, continueWatching, campaignShelf);
  if (order.length === 0) return null;
  if (currentFocusId !== null && order.includes(currentFocusId)) {
    return currentFocusId;
  }
  if (order.includes(CONTINUE_WATCHING_FOCUS_ID)) {
    return CONTINUE_WATCHING_FOCUS_ID;
  }
  const firstRegularItem = order.find((id) => !isCampaignFocusId(id));
  return firstRegularItem ?? order[0] ?? null;
}

function makeTelemetry(base: {
  occurredAtMs: number;
  kind: string;
  origin: KeyInputOrigin | 'auto_playout';
  itemId?: string;
  payload?: Record<string, unknown>;
}): TelemetryEventInput {
  return {
    occurredAtMs: base.occurredAtMs,
    kind: base.kind,
    origin: base.origin,
    ...(base.itemId !== undefined ? { itemId: base.itemId } : {}),
    ...(base.payload !== undefined ? { payload: base.payload } : {}),
  };
}

function addUniqueKey(list: readonly RemoteKey[], key: RemoteKey): readonly RemoteKey[] {
  return list.includes(key) ? list : [...list, key];
}

function removeKey(list: readonly RemoteKey[], key: RemoteKey): readonly RemoteKey[] {
  return list.includes(key) ? list.filter((k) => k !== key) : list;
}

function mergeKeyBarrier(
  existingBlocked: readonly RemoteKey[],
  pressedKeys: readonly RemoteKey[],
): readonly RemoteKey[] {
  if (pressedKeys.length === 0) return existingBlocked;
  return [...new Set<RemoteKey>([...existingBlocked, ...pressedKeys])];
}

function normalizeEndCardBranches(branches: readonly EndCardBranch[]): EndCardBranch[] {
  const seenRoles = new Set<BranchRole>();
  const normalized: EndCardBranch[] = [];
  for (const branch of branches) {
    if (seenRoles.has(branch.role)) continue;
    seenRoles.add(branch.role);
    normalized.push(branch);
    if (normalized.length >= 2) break;
  }
  return normalized;
}

function stepShelfFocus(
  currentFocusId: string | null,
  key: 'UP' | 'DOWN',
  catalog: readonly CatalogItemSnapshot[],
  continueWatching: ContinueWatchingEntry | null,
  campaignShelf: SnapshotCampaignShelf | null = null,
): string | null {
  const order = getShelfFocusOrder(catalog, continueWatching, campaignShelf);
  if (order.length === 0) return null;
  const currentIdx = currentFocusId !== null ? order.indexOf(currentFocusId) : -1;
  const step = key === 'DOWN' ? 1 : -1;
  const nextIdx =
    currentIdx === -1
      ? 0
      : (currentIdx + step + order.length) % order.length;
  return order[nextIdx] ?? null;
}

function stepBranchFocus(
  currentRole: BranchRole | null,
  key: 'LEFT' | 'RIGHT',
  branches: readonly EndCardBranch[],
): BranchRole | null {
  if (branches.length === 0) return null;
  if (currentRole === null) {
    return key === 'RIGHT' ? branches[0]!.role : branches[branches.length - 1]!.role;
  }
  if (branches.length === 1) {
    return branches[0]!.role;
  }
  const currentIdx = branches.findIndex((b) => b.role === currentRole);
  const step = key === 'RIGHT' ? 1 : -1;
  const nextIdx = (currentIdx + step + branches.length) % branches.length;
  return branches[nextIdx]!.role;
}

function resolveCampaignEpisodeByFocusId(
  focusId: string | null,
  campaignShelf: SnapshotCampaignShelf | null,
): SnapshotCampaignEpisode | null {
  if (focusId === null || campaignShelf === null) return null;
  if (focusId === CAMPAIGN_TONIGHT_FOCUS_ID) {
    return campaignShelf.tonightEpisode;
  }
  const epNo = parseCampaignEpisodeFocusNo(focusId);
  if (epNo === null) return null;
  return campaignShelf.episodes.find((ep) => ep.episodeNo === epNo) ?? null;
}

function resolveShelfItemId(
  focusId: string | null,
  catalog: readonly CatalogItemSnapshot[],
  continueWatching: ContinueWatchingEntry | null,
  campaignShelf: SnapshotCampaignShelf | null = null,
): string | null {
  if (focusId === null) return null;
  if (focusId === CONTINUE_WATCHING_FOCUS_ID) {
    return continueWatching?.itemId ?? null;
  }
  const campaignEpisode = resolveCampaignEpisodeByFocusId(focusId, campaignShelf);
  if (campaignEpisode !== null) {
    return campaignEpisode.status === 'available' ? campaignEpisode.itemId : null;
  }
  return catalog.find((item) => item.itemId === focusId)?.itemId ?? null;
}

function transitionToPlaying(
  state: KioskState,
  opts?: { okBarrierUntilMonoMs?: number | null },
): KioskState {
  const nextBarrier =
    opts && 'okBarrierUntilMonoMs' in opts
      ? (opts.okBarrierUntilMonoMs ?? null)
      : state.okBarrierUntilMonoMs;
  return {
    ...state,
    surface: 'playing',
    surfaceEpoch: state.surfaceEpoch + 1,
    shelfFrozenCampaignShelf: null,
    shelfNotice: null,
    endCard: null,
    blockedKeysUntilUp: mergeKeyBarrier(state.blockedKeysUntilUp, state.pressedKeys),
    okBarrierUntilMonoMs: nextBarrier,
  };
}

/**
 * Unified auto-advance exit from end_card -> playing.
 * Arms the 1.5s monotonic OK barrier starting from the ACTUAL exit time (`nowMonoMs`)
 * so delayed wake-ups or snapshots arriving ahead of TICK never expose the new
 * episode to accidental OK pauses.
 */
function exitEndCardWithBarrier(
  state: KioskState,
  expiredCard: EndCardState,
  opts: {
    nowMonoMs: number;
    nowWallMs: number;
    emitAutoAdvance: boolean;
  },
): { state: KioskState; effects: KioskEffect[] } {
  const nextState = transitionToPlaying(state, {
    okBarrierUntilMonoMs: opts.nowMonoMs + AUTO_ADVANCE_OK_BARRIER_MS,
  });
  const effects: KioskEffect[] = [];

  if (opts.emitAutoAdvance) {
    effects.push({
      type: 'AUTO_ADVANCE',
      surfaceEpoch: nextState.surfaceEpoch,
      sourcePlaybackId: expiredCard.sourcePlaybackId,
      nextItemId: expiredCard.nextAutoItemId,
      reason: 'end_card_timeout',
    });
  }

  effects.push({
    type: 'EMIT_TELEMETRY',
    event: makeTelemetry({
      occurredAtMs: opts.nowWallMs,
      kind: 'branch_timeout_auto_advance',
      origin: 'auto_playout',
      ...(expiredCard.nextAutoItemId !== null ? { itemId: expiredCard.nextAutoItemId } : {}),
      payload: {
        sourcePlaybackId: expiredCard.sourcePlaybackId,
      },
    }),
  });

  return { state: nextState, effects };
}

/**
 * Evaluate overdue end-card timeout (12s) and 5-second Back escape hold before
 * processing the incoming event.
 */
function flushPendingTimers(
  initialState: KioskState,
  nowMonoMs: number,
  nowWallMs: number,
): { state: KioskState; effects: KioskEffect[] } {
  let state = initialState;
  const effects: KioskEffect[] = [];

  if (state.surface === 'end_card' && state.endCard !== null && nowMonoMs >= state.endCard.timeoutAtMonoMs) {
    const res = exitEndCardWithBarrier(state, state.endCard, {
      nowMonoMs,
      nowWallMs,
      emitAutoAdvance: true,
    });
    state = res.state;
    effects.push(...res.effects);
  }

  if (
    state.backHold !== null &&
    !state.backHold.restartTriggered &&
    nowMonoMs - state.backHold.pressedAtMonoMs >= BACK_LONG_PRESS_MS
  ) {
    state = {
      ...state,
      backHold: {
        ...state.backHold,
        restartTriggered: true,
      },
    };
    effects.push({
      type: 'REQUEST_KIOSK_RESTART',
      surfaceEpoch: state.surfaceEpoch,
      reason: 'back_long_press_5s',
    });
  }

  return { state, effects };
}

function handleApplySnapshot(
  state: KioskState,
  event: Extract<KioskEvent, { type: 'APPLY_SNAPSHOT' }>,
): ReduceResult {
  const { snapshot, isAttachResponse, connectionSeq } = event;
  const currentCursor =
    state.connectionSeq !== null && state.daemonEpoch !== null && state.revision !== null
      ? {
          connectionSeq: state.connectionSeq,
          daemonEpoch: state.daemonEpoch,
          revision: state.revision,
        }
      : null;

  const acceptOpts = isAttachResponse !== undefined ? { isAttachResponse } : undefined;
  if (
    !shouldAcceptSnapshot(
      currentCursor,
      {
        connectionSeq,
        daemonEpoch: snapshot.daemonEpoch,
        revision: snapshot.revision,
      },
      acceptOpts,
    )
  ) {
    return { state, effects: [] };
  }

  const nowWallMs = event.nowWallMs ?? snapshot.generatedAtMs;
  const effects: KioskEffect[] = [];

  const incomingCampaignShelf = snapshot.campaignShelf ?? null;
  const incomingShelfQuota =
    snapshot.shelfQuota ?? incomingCampaignShelf?.shelfQuota ?? DEFAULT_SHELF_QUOTA;
  const activeShelfCampaign =
    state.surface === 'shelf' ? state.shelfFrozenCampaignShelf : incomingCampaignShelf;

  let nextState: KioskState = {
    ...state,
    connectionSeq,
    daemonEpoch: snapshot.daemonEpoch,
    revision: snapshot.revision,
    catalog: snapshot.catalog,
    continueWatching: snapshot.continueWatching,
    playback: snapshot.playback,
    shelfQuota: incomingShelfQuota,
    campaignShelf: incomingCampaignShelf,
    shelfFrozenCampaignShelf: state.surface === 'shelf' ? state.shelfFrozenCampaignShelf : null,
    endedPlaybackId:
      snapshot.playback !== null && snapshot.playback.playbackId === state.endedPlaybackId
        ? state.endedPlaybackId
        : null,
    shelfFocusId: reconcileShelfFocusId(
      state.shelfFocusId,
      snapshot.catalog,
      snapshot.continueWatching,
      activeShelfCampaign,
    ),
  };

  // Resolve pendingSelect once daemon confirms the requested item's new playback
  if (nextState.pendingSelect !== null && snapshot.playback !== null) {
    if (
      snapshot.playback.playbackId !== nextState.pendingSelect.previousPlaybackId &&
      snapshot.playback.itemId === nextState.pendingSelect.itemId
    ) {
      nextState = { ...nextState, pendingSelect: null };
    } else if (snapshot.playback.playbackId !== nextState.pendingSelect.previousPlaybackId) {
      nextState = {
        ...nextState,
        pendingSelect: {
          ...nextState.pendingSelect,
          previousPlaybackId: snapshot.playback.playbackId,
        },
      };
    }
  }

  // Handle open end_card when a snapshot changes or clears playback
  if (nextState.surface === 'end_card' && nextState.endCard !== null) {
    const openCard = nextState.endCard;
    if (snapshot.playback === null) {
      // Playback cleared by daemon: cancel end_card and its pending timer cleanly
      nextState = transitionToPlaying(nextState, { okBarrierUntilMonoMs: null });
    } else if (snapshot.playback.playbackId !== openCard.sourcePlaybackId) {
      // Daemon already moved to a new playbackId while end_card was open.
      const exitRes = exitEndCardWithBarrier(nextState, openCard, {
        nowMonoMs: event.nowMonoMs,
        nowWallMs,
        emitAutoAdvance: false,
      });
      nextState = exitRes.state;
      effects.push(...exitRes.effects);
    } else if (event.nowMonoMs >= openCard.timeoutAtMonoMs) {
      const exitRes = exitEndCardWithBarrier(nextState, openCard, {
        nowMonoMs: event.nowMonoMs,
        nowWallMs,
        emitAutoAdvance: true,
      });
      nextState = exitRes.state;
      effects.push(...exitRes.effects);
    }
  }

  return { state: nextState, effects };
}

function handleSelectFailed(
  state: KioskState,
  event: Extract<KioskEvent, { type: 'SELECT_FAILED' }>,
): ReduceResult {
  const { state: flushedState, effects } = flushPendingTimers(
    state,
    event.nowMonoMs,
    event.nowWallMs,
  );
  const pending = flushedState.pendingSelect;
  if (
    pending === null ||
    pending.surfaceEpoch !== event.surfaceEpoch ||
    pending.itemId !== event.itemId
  ) {
    return { state: flushedState, effects };
  }

  const nextBase: KioskState = {
    ...flushedState,
    pendingSelect: null,
    blockedKeysUntilUp: mergeKeyBarrier(flushedState.blockedKeysUntilUp, flushedState.pressedKeys),
  };

  if (pending.returnSurface === 'shelf') {
    const frozenCampaign = nextBase.campaignShelf;
    return {
      state: {
        ...nextBase,
        surface: 'shelf',
        surfaceEpoch: nextBase.surfaceEpoch + 1,
        shelfFrozenCampaignShelf: frozenCampaign,
        shelfNotice: null,
        shelfFocusId: reconcileShelfFocusId(
          pending.returnShelfFocusId,
          nextBase.catalog,
          nextBase.continueWatching,
          frozenCampaign,
        ),
      },
      effects,
    };
  }

  const returnCard = pending.returnEndCard;
  // Only recover or timeout returnEndCard if the source playbackId is still active.
  // If another playback already replaced sourcePlaybackId, discard the stale card.
  if (
    returnCard !== null &&
    nextBase.playback !== null &&
    nextBase.playback.playbackId === returnCard.sourcePlaybackId
  ) {
    if (event.nowMonoMs < returnCard.timeoutAtMonoMs) {
      return {
        state: {
          ...nextBase,
          surface: 'end_card',
          surfaceEpoch: nextBase.surfaceEpoch + 1,
          endCard: returnCard,
        },
        effects,
      };
    }

    // Source playback is still active AND the 12s window expired while waiting for select:
    // auto-advance once and arm the 1.5s OK barrier so we never get stuck on the finished video.
    const exitRes = exitEndCardWithBarrier(nextBase, returnCard, {
      nowMonoMs: event.nowMonoMs,
      nowWallMs: event.nowWallMs,
      emitAutoAdvance: true,
    });
    return {
      state: exitRes.state,
      effects: [...effects, ...exitRes.effects],
    };
  }

  return { state: nextBase, effects };
}

function handlePlayerEnded(
  state: KioskState,
  event: Extract<KioskEvent, { type: 'PLAYER_ENDED' }>,
): ReduceResult {
  const { state: flushedState, effects } = flushPendingTimers(state, event.nowMonoMs, event.nowWallMs);

  // Guard against duplicate ended callbacks or stale playbackId notifications
  if (
    flushedState.surface === 'end_card' ||
    flushedState.playback === null ||
    event.playbackId !== flushedState.playback.playbackId ||
    flushedState.endedPlaybackId === event.playbackId
  ) {
    return { state: flushedState, effects };
  }

  const branches = normalizeEndCardBranches(event.branches);
  if (branches.length === 0) {
    const baseState: KioskState = {
      ...flushedState,
      endedPlaybackId: event.playbackId,
    };
    const nextState: KioskState =
      baseState.surface === 'playing'
        ? baseState
        : transitionToPlaying(baseState, { okBarrierUntilMonoMs: null });

    effects.push({
      type: 'AUTO_ADVANCE',
      surfaceEpoch: nextState.surfaceEpoch,
      sourcePlaybackId: event.playbackId,
      nextItemId: event.nextAutoItemId,
      reason: 'no_branches',
    });
    effects.push({
      type: 'EMIT_TELEMETRY',
      event: makeTelemetry({
        occurredAtMs: event.nowWallMs,
        kind: 'auto_advance_no_branches',
        origin: 'auto_playout',
        itemId: flushedState.playback.itemId,
      }),
    });
    return { state: nextState, effects };
  }

  const nextEpoch = flushedState.surfaceEpoch + 1;
  const nextState: KioskState = {
    ...flushedState,
    surface: 'end_card',
    surfaceEpoch: nextEpoch,
    endedPlaybackId: event.playbackId,
    pendingSelect: null,
    blockedKeysUntilUp: mergeKeyBarrier(flushedState.blockedKeysUntilUp, flushedState.pressedKeys),
    okBarrierUntilMonoMs: null,
    endCard: {
      sourcePlaybackId: event.playbackId,
      branches,
      focusedRole: null,
      openedAtMonoMs: event.nowMonoMs,
      timeoutAtMonoMs: event.nowMonoMs + END_CARD_TIMEOUT_MS,
      nextAutoItemId: event.nextAutoItemId,
    },
  };

  return { state: nextState, effects };
}

/**
 * Isolated synthetic healthcheck navigation handler.
 * Verifies shelf/end-card navigation and emits `synthetic_healthcheck` telemetry
 * without mutating real surface, real end_card timer, real playback, or OK barriers.
 */
function handleSyntheticKeyDown(
  state: KioskState,
  event: Extract<KioskEvent, { type: 'KEY_DOWN' }>,
  effects: KioskEffect[],
): ReduceResult {
  if (event.repeat === true) {
    return { state, effects };
  }

  const activeCampaign =
    state.surface === 'shelf' ? state.shelfFrozenCampaignShelf : state.campaignShelf;

  const nav: SyntheticNavState = state.syntheticNav ?? {
    surface: state.surface === 'end_card' ? 'end_card' : 'playing',
    shelfFocusId: reconcileShelfFocusId(
      null,
      state.catalog,
      state.continueWatching,
      activeCampaign,
    ),
    focusedBranchRole: null,
  };

  if (nav.surface === 'playing') {
    if (event.key === 'UP') {
      const nextNav: SyntheticNavState = {
        surface: 'shelf',
        shelfFocusId: reconcileShelfFocusId(
          nav.shelfFocusId,
          state.catalog,
          state.continueWatching,
          activeCampaign,
        ),
        focusedBranchRole: null,
      };
      effects.push({
        type: 'EMIT_TELEMETRY',
        event: makeTelemetry({
          occurredAtMs: event.nowWallMs,
          kind: 'open_shelf',
          origin: 'synthetic_healthcheck',
          ...(state.playback !== null ? { itemId: state.playback.itemId } : {}),
        }),
      });
      return { state: { ...state, syntheticNav: nextNav }, effects };
    }
    return { state, effects };
  }

  if (nav.surface === 'shelf') {
    if (event.key === 'UP' || event.key === 'DOWN') {
      const nextFocus = stepShelfFocus(
        nav.shelfFocusId,
        event.key,
        state.catalog,
        state.continueWatching,
        activeCampaign,
      );
      return {
        state: {
          ...state,
          syntheticNav: { ...nav, shelfFocusId: nextFocus },
        },
        effects,
      };
    }

    if (event.key === 'OK') {
      const itemId = resolveShelfItemId(
        nav.shelfFocusId,
        state.catalog,
        state.continueWatching,
        activeCampaign,
      );
      if (itemId !== null) {
        effects.push({
          type: 'SYNTHETIC_NAV_CHECK',
          surfaceEpoch: state.surfaceEpoch,
          action: 'select_item',
          itemId,
        });
        effects.push({
          type: 'EMIT_TELEMETRY',
          event: makeTelemetry({
            occurredAtMs: event.nowWallMs,
            kind: 'select_item',
            origin: 'synthetic_healthcheck',
            itemId,
          }),
        });
      }
      return { state: { ...state, syntheticNav: null }, effects };
    }
    return { state, effects };
  }

  // nav.surface === 'end_card' (probing an open real end_card without closing it)
  if (state.endCard !== null) {
    const branches = state.endCard.branches;
    if (event.key === 'LEFT' || event.key === 'RIGHT') {
      const nextRole = stepBranchFocus(nav.focusedBranchRole, event.key, branches);
      const branch = branches.find((b) => b.role === nextRole);
      if (nextRole !== null) {
        effects.push({
          type: 'EMIT_TELEMETRY',
          event: makeTelemetry({
            occurredAtMs: event.nowWallMs,
            kind: 'focus_branch',
            origin: 'synthetic_healthcheck',
            ...(branch ? { itemId: branch.targetItemId } : {}),
            payload: { role: nextRole },
          }),
        });
      }
      return {
        state: {
          ...state,
          syntheticNav: { ...nav, focusedBranchRole: nextRole },
        },
        effects,
      };
    }

    if (event.key === 'OK' && nav.focusedBranchRole !== null) {
      const chosen = branches.find((b) => b.role === nav.focusedBranchRole);
      if (chosen) {
        effects.push({
          type: 'SYNTHETIC_NAV_CHECK',
          surfaceEpoch: state.surfaceEpoch,
          action: 'open_branch',
          itemId: chosen.targetItemId,
        });
        effects.push({
          type: 'EMIT_TELEMETRY',
          event: makeTelemetry({
            occurredAtMs: event.nowWallMs,
            kind: 'open_branch',
            origin: 'synthetic_healthcheck',
            itemId: chosen.targetItemId,
            payload: { role: chosen.role },
          }),
        });
      }
      return { state: { ...state, syntheticNav: null }, effects };
    }
  }

  return { state, effects };
}

function handleKeyDown(
  initialState: KioskState,
  event: Extract<KioskEvent, { type: 'KEY_DOWN' }>,
): ReduceResult {
  const { state: flushedState, effects } = flushPendingTimers(
    initialState,
    event.nowMonoMs,
    event.nowWallMs,
  );
  const inputOrigin: KeyInputOrigin = event.origin ?? 'user_app_key';

  if (inputOrigin === 'synthetic_healthcheck') {
    return handleSyntheticKeyDown(flushedState, event, effects);
  }

  // Ignore auto-repeat key events (e.g. Linux evdev EV_KEY value 2)
  if (event.repeat === true) {
    return { state: flushedState, effects };
  }

  let state: KioskState = {
    ...flushedState,
    pressedKeys: addUniqueKey(flushedState.pressedKeys, event.key),
  };

  // Require KeyUp before accepting keys held across a layer boundary
  if (state.blockedKeysUntilUp.includes(event.key)) {
    return { state, effects };
  }

  // Track BACK hold start for 5s escape restart
  if (event.key === 'BACK') {
    state = {
      ...state,
      backHold: {
        pressedAtMonoMs: event.nowMonoMs,
        restartTriggered: false,
      },
    };
    return { state, effects };
  }

  if (state.surface === 'playing') {
    if (event.key === 'OK') {
      if (state.okBarrierUntilMonoMs !== null) {
        if (event.nowMonoMs < state.okBarrierUntilMonoMs) {
          effects.push({
            type: 'EMIT_TELEMETRY',
            event: makeTelemetry({
              occurredAtMs: event.nowWallMs,
              kind: 'ok_swallowed_by_barrier',
              origin: 'auto_playout',
              ...(state.playback !== null ? { itemId: state.playback.itemId } : {}),
            }),
          });
          return { state, effects };
        }
        state = { ...state, okBarrierUntilMonoMs: null };
      }

      // While awaiting daemon confirmation of a manual selection, OK must not pause the old video
      if (state.pendingSelect !== null) {
        return { state, effects };
      }

      if (state.playback !== null) {
        const currentPlayback = state.playback;
        const nextIntent: 'playing' | 'paused' =
          currentPlayback.playIntent === 'playing' ? 'paused' : 'playing';
        state = {
          ...state,
          playback: {
            ...currentPlayback,
            playIntent: nextIntent,
          },
        };
        effects.push({
          type: 'SET_PLAY_INTENT',
          surfaceEpoch: state.surfaceEpoch,
          playbackId: currentPlayback.playbackId,
          playIntent: nextIntent,
        });
        effects.push({
          type: 'EMIT_TELEMETRY',
          event: makeTelemetry({
            occurredAtMs: event.nowWallMs,
            kind: nextIntent === 'paused' ? 'pause_playback' : 'resume_playback',
            origin: 'user_app_key',
            itemId: currentPlayback.itemId,
          }),
        });
      }
      return { state, effects };
    }

    if (event.key === 'UP') {
      // Preserve any active okBarrierUntilMonoMs across ordinary shelf open/close
      const nextState: KioskState = {
        ...state,
        surface: 'shelf',
        surfaceEpoch: state.surfaceEpoch + 1,
        shelfFrozenCampaignShelf: state.campaignShelf,
        shelfNotice: null,
        shelfFocusId: reconcileShelfFocusId(
          state.shelfFocusId,
          state.catalog,
          state.continueWatching,
          state.campaignShelf,
        ),
        blockedKeysUntilUp: mergeKeyBarrier(state.blockedKeysUntilUp, state.pressedKeys),
      };
      effects.push({
        type: 'EMIT_TELEMETRY',
        event: makeTelemetry({
          occurredAtMs: event.nowWallMs,
          kind: 'open_shelf',
          origin: 'user_app_key',
          ...(state.playback !== null ? { itemId: state.playback.itemId } : {}),
        }),
      });
      return { state: nextState, effects };
    }

    if (event.key === 'LEFT' && state.playback !== null && state.pendingSelect === null) {
      effects.push({
        type: 'SEEK_RELATIVE',
        surfaceEpoch: state.surfaceEpoch,
        playbackId: state.playback.playbackId,
        deltaMs: REWIND_SEGMENT_DELTA_MS,
      });
      effects.push({
        type: 'EMIT_TELEMETRY',
        event: makeTelemetry({
          occurredAtMs: event.nowWallMs,
          kind: 'rewind_segment',
          origin: 'user_app_key',
          itemId: state.playback.itemId,
        }),
      });
      return { state, effects };
    }

    return { state, effects };
  }

  if (state.surface === 'shelf') {
    const activeShelfCampaign = state.shelfFrozenCampaignShelf;
    if (event.key === 'UP' || event.key === 'DOWN') {
      return {
        state: {
          ...state,
          shelfNotice: null,
          shelfFocusId: stepShelfFocus(
            state.shelfFocusId,
            event.key,
            state.catalog,
            state.continueWatching,
            activeShelfCampaign,
          ),
        },
        effects,
      };
    }

    if (event.key === 'OK') {
      if (state.daemonEpoch === null || state.revision === null) {
        return { state, effects };
      }

      const campaignEpisode = resolveCampaignEpisodeByFocusId(
        state.shelfFocusId,
        activeShelfCampaign,
      );
      if (campaignEpisode !== null) {
        if (campaignEpisode.status === 'unavailable') {
          return {
            state: {
              ...state,
              shelfNotice: `第 ${campaignEpisode.episodeNo} 集暂不可用，请选其他集数`,
            },
            effects,
          };
        }
        if (campaignEpisode.status === 'upcoming') {
          return {
            state: {
              ...state,
              shelfNotice: `第 ${campaignEpisode.episodeNo} 集将于 ${campaignEpisode.releaseNightId} 19:30 上线`,
            },
            effects,
          };
        }
      }

      const selectedItemId = resolveShelfItemId(
        state.shelfFocusId,
        state.catalog,
        state.continueWatching,
        activeShelfCampaign,
      );
      if (selectedItemId === null) {
        return { state, effects };
      }

      const nextStateBase = transitionToPlaying(state, { okBarrierUntilMonoMs: null });
      const nextState: KioskState = {
        ...nextStateBase,
        pendingSelect: {
          surfaceEpoch: nextStateBase.surfaceEpoch,
          previousPlaybackId: state.playback?.playbackId ?? null,
          itemId: selectedItemId,
          returnSurface: 'shelf',
          returnShelfFocusId: state.shelfFocusId,
          returnEndCard: null,
          requestedAtMonoMs: event.nowMonoMs,
        },
      };
      effects.push({
        type: 'REQUEST_SELECT',
        surfaceEpoch: nextState.surfaceEpoch,
        daemonEpoch: state.daemonEpoch,
        revision: state.revision,
        itemId: selectedItemId,
        startMode: 'resume',
        origin: 'user_app_key',
      });
      effects.push({
        type: 'EMIT_TELEMETRY',
        event: makeTelemetry({
          occurredAtMs: event.nowWallMs,
          kind: 'select_item',
          origin: 'user_app_key',
          itemId: selectedItemId,
        }),
      });
      return { state: nextState, effects };
    }

    return { state, effects };
  }

  // state.surface === 'end_card'
  if (state.endCard !== null) {
    const branches = state.endCard.branches;

    if (event.key === 'LEFT' || event.key === 'RIGHT') {
      const nextFocusedRole = stepBranchFocus(state.endCard.focusedRole, event.key, branches);
      if (nextFocusedRole === null) return { state, effects };

      const focusedBranch = branches.find((b) => b.role === nextFocusedRole);
      const nextState: KioskState = {
        ...state,
        endCard: {
          ...state.endCard,
          focusedRole: nextFocusedRole,
        },
      };
      effects.push({
        type: 'EMIT_TELEMETRY',
        event: makeTelemetry({
          occurredAtMs: event.nowWallMs,
          kind: 'focus_branch',
          origin: 'user_app_key',
          ...(focusedBranch ? { itemId: focusedBranch.targetItemId } : {}),
          payload: { role: nextFocusedRole },
        }),
      });
      return { state: nextState, effects };
    }

    if (event.key === 'OK') {
      if (
        state.endCard.focusedRole === null ||
        state.daemonEpoch === null ||
        state.revision === null
      ) {
        return { state, effects };
      }

      const chosen = branches.find((b) => b.role === state.endCard!.focusedRole);
      if (!chosen) return { state, effects };

      const returnEndCard = state.endCard;
      const nextStateBase = transitionToPlaying(state, { okBarrierUntilMonoMs: null });
      const nextState: KioskState = {
        ...nextStateBase,
        pendingSelect: {
          surfaceEpoch: nextStateBase.surfaceEpoch,
          previousPlaybackId: state.playback?.playbackId ?? null,
          itemId: chosen.targetItemId,
          returnSurface: 'end_card',
          returnShelfFocusId: state.shelfFocusId,
          returnEndCard,
          requestedAtMonoMs: event.nowMonoMs,
        },
      };
      effects.push({
        type: 'REQUEST_SELECT',
        surfaceEpoch: nextState.surfaceEpoch,
        daemonEpoch: state.daemonEpoch,
        revision: state.revision,
        itemId: chosen.targetItemId,
        startMode: 'fromStart',
        origin: 'user_app_key',
        chosenBranchRole: chosen.role,
      });
      effects.push({
        type: 'EMIT_TELEMETRY',
        event: makeTelemetry({
          occurredAtMs: event.nowWallMs,
          kind: 'open_branch',
          origin: 'user_app_key',
          itemId: chosen.targetItemId,
          payload: { role: chosen.role },
        }),
      });
      return { state: nextState, effects };
    }
  }

  return { state, effects };
}

function handleKeyUp(
  initialState: KioskState,
  event: Extract<KioskEvent, { type: 'KEY_UP' }>,
): ReduceResult {
  const { state: flushedState, effects } = flushPendingTimers(
    initialState,
    event.nowMonoMs,
    event.nowWallMs,
  );
  const inputOrigin: KeyInputOrigin = event.origin ?? 'user_app_key';

  if (inputOrigin === 'synthetic_healthcheck') {
    if (event.key === 'BACK' && flushedState.syntheticNav !== null) {
      effects.push({
        type: 'EMIT_TELEMETRY',
        event: makeTelemetry({
          occurredAtMs: event.nowWallMs,
          kind: 'close_shelf',
          origin: 'synthetic_healthcheck',
        }),
      });
      return { state: { ...flushedState, syntheticNav: null }, effects };
    }
    return { state: flushedState, effects };
  }

  const wasBlocked = flushedState.blockedKeysUntilUp.includes(event.key);
  let state: KioskState = {
    ...flushedState,
    pressedKeys: removeKey(flushedState.pressedKeys, event.key),
    blockedKeysUntilUp: removeKey(flushedState.blockedKeysUntilUp, event.key),
  };

  if (event.key !== 'BACK') {
    return { state, effects };
  }

  const backHold = state.backHold;
  state = { ...state, backHold: null };

  // Swallow release if 5s restart fired or if BACK was pressed before the current layer opened
  if (wasBlocked || backHold === null || backHold.restartTriggered) {
    return { state, effects };
  }

  if (state.surface === 'shelf') {
    // Closing shelf via BACK preserves any active 1.5s OK barrier
    const nextState = transitionToPlaying(state);
    effects.push({
      type: 'EMIT_TELEMETRY',
      event: makeTelemetry({
        occurredAtMs: event.nowWallMs,
        kind: 'close_shelf',
        origin: 'user_app_key',
      }),
    });
    return { state: nextState, effects };
  }

  if (state.surface === 'end_card' && state.endCard !== null) {
    const expiredCard = state.endCard;
    const nextState = transitionToPlaying(state, { okBarrierUntilMonoMs: null });
    effects.push({
      type: 'AUTO_ADVANCE',
      surfaceEpoch: nextState.surfaceEpoch,
      sourcePlaybackId: expiredCard.sourcePlaybackId,
      nextItemId: expiredCard.nextAutoItemId,
      reason: 'end_card_back',
    });
    effects.push({
      type: 'EMIT_TELEMETRY',
      event: makeTelemetry({
        occurredAtMs: event.nowWallMs,
        kind: 'dismiss_end_card',
        origin: 'user_app_key',
      }),
    });
    return { state: nextState, effects };
  }

  return { state, effects };
}

/**
 * Pure finite-state reducer for tv-kiosk navigation, 1.5s monotonic OK barrier,
 * requireKeyUpBeforeAccept cross-layer guard, and 5s Back long-press restart.
 */
export function reduceKioskState(state: KioskState, event: KioskEvent): ReduceResult {
  switch (event.type) {
    case 'APPLY_SNAPSHOT':
      return handleApplySnapshot(state, event);
    case 'SELECT_FAILED':
      return handleSelectFailed(state, event);
    case 'PLAYER_ENDED':
      return handlePlayerEnded(state, event);
    case 'KEY_DOWN':
      return handleKeyDown(state, event);
    case 'KEY_UP':
      return handleKeyUp(state, event);
    case 'TICK': {
      const { state: nextState, effects } = flushPendingTimers(
        state,
        event.nowMonoMs,
        event.nowWallMs,
      );
      return { state: nextState, effects };
    }
  }
}
