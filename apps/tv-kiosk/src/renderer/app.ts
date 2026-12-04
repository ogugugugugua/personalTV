import type { ReportObservation, SnapshotPayload } from '@laodou/contracts';
import {
  CAMPAIGN_TONIGHT_FOCUS_ID,
  CONTINUE_WATCHING_FOCUS_ID,
  createInitialKioskState,
  getShelfFocusOrder,
  parseCampaignEpisodeFocusNo,
  reduceKioskState,
  type KioskEffect,
  type KioskEvent,
  type KioskState,
  type RemoteKey,
} from '@laodou/domain';
import type {
  DaemonConnectionState,
  KioskSnapshotPush,
} from './global.js';
import { HtmlVideoPlayerAdapter } from './player-adapter.js';

function getRequiredElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required kiosk DOM element #${id}`);
  }
  return el as T;
}

function mapDomKeyToRemoteKey(key: string): RemoteKey | null {
  switch (key) {
    case 'Enter':
    case 'NumpadEnter':
    case 'Select':
      return 'OK';
    case 'ArrowUp':
      return 'UP';
    case 'ArrowDown':
      return 'DOWN';
    case 'ArrowLeft':
      return 'LEFT';
    case 'ArrowRight':
      return 'RIGHT';
    case 'Escape':
    case 'Backspace':
    case 'GoBack':
    case 'BrowserBack':
      return 'BACK';
    default:
      return null;
  }
}

function formatTimeMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function computeNextAutoItemId(
  snapshotState: KioskState,
  endedPlaybackItemId: string | null,
): string | null {
  const catalog = snapshotState.catalog;
  if (catalog.length === 0) return null;
  if (!endedPlaybackItemId) return catalog[0]?.itemId ?? null;
  const idx = catalog.findIndex((item) => item.itemId === endedPlaybackItemId);
  if (idx === -1) return catalog[0]?.itemId ?? null;
  return catalog[(idx + 1) % catalog.length]?.itemId ?? null;
}

export type ShelfCardVariant = 'regular' | 'campaign' | 'unavailable' | 'upcoming';

export interface ShelfCardView {
  focusId: string;
  tag: string;
  title: string;
  meta: string;
  progressRatio: number;
  variant: ShelfCardVariant;
}

export function getActiveShelfCampaign(state: KioskState) {
  return state.surface === 'shelf' ? state.shelfFrozenCampaignShelf : state.campaignShelf;
}

export function formatShelfQuotaLabel(state: KioskState): string {
  const activeCampaign = getActiveShelfCampaign(state);
  const quota = activeCampaign?.shelfQuota ?? state.shelfQuota;
  return activeCampaign !== null
    ? `${quota.familiarSlots}熟 + ${quota.bridgeSlots}桥 + ${quota.noveltySlots}新 + ${quota.campaignSlots}专题`
    : `${quota.familiarSlots}熟 + ${quota.bridgeSlots}桥 + ${quota.noveltySlots}新`;
}

export function buildShelfCards(state: KioskState): ShelfCardView[] {
  const activeCampaign = getActiveShelfCampaign(state);
  const focusOrder = getShelfFocusOrder(state.catalog, state.continueWatching, activeCampaign);
  const catalogById = new Map(state.catalog.map((item) => [item.itemId, item]));
  const cards: ShelfCardView[] = [];

  for (const focusId of focusOrder) {
    if (focusId === CONTINUE_WATCHING_FOCUS_ID && state.continueWatching) {
      const cw = state.continueWatching;
      const ratio = cw.durationMs > 0 ? Math.min(1, Math.max(0, cw.positionMs / cw.durationMs)) : 0;
      cards.push({
        focusId,
        tag: '继续观看',
        title: cw.title,
        meta: `${cw.series ? `${cw.series} · ` : ''}上次看到 ${formatTimeMs(cw.positionMs)} / ${formatTimeMs(cw.durationMs)}`,
        progressRatio: ratio,
        variant: 'regular',
      });
      continue;
    }

    if (focusId === CAMPAIGN_TONIGHT_FOCUS_ID && activeCampaign !== null) {
      const ep = activeCampaign.tonightEpisode;
      const prefixTag = activeCampaign.inCatchUpWindow ? '补看专题' : '今晚专题';
      const catalogMatch = ep.itemId ? catalogById.get(ep.itemId) : undefined;
      const ratio =
        catalogMatch && catalogMatch.durationMs > 0
          ? Math.min(1, Math.max(0, catalogMatch.resumePositionMs / catalogMatch.durationMs))
          : 0;

      if (ep.status === 'available') {
        cards.push({
          focusId,
          tag: `${prefixTag} · 第 ${ep.episodeNo} 集`,
          title: `${activeCampaign.title} · ${ep.shortTitle}`,
          meta: `${ep.questionText} · 按确定键 0 秒直入`,
          progressRatio: ratio,
          variant: 'campaign',
        });
      } else {
        cards.push({
          focusId,
          tag: `${prefixTag} · 第 ${ep.episodeNo} 集 · 不可用`,
          title: `${activeCampaign.title} · ${ep.shortTitle}`,
          meta: '本集暂不可用（保留集号，不自动跳下集）',
          progressRatio: 0,
          variant: 'unavailable',
        });
      }
      continue;
    }

    const epNo = parseCampaignEpisodeFocusNo(focusId);
    if (epNo !== null && activeCampaign !== null) {
      const ep = activeCampaign.episodes.find((entry) => entry.episodeNo === epNo);
      if (!ep) continue;
      const catalogMatch = ep.itemId ? catalogById.get(ep.itemId) : undefined;
      const ratio =
        catalogMatch && catalogMatch.durationMs > 0
          ? Math.min(1, Math.max(0, catalogMatch.resumePositionMs / catalogMatch.durationMs))
          : 0;

      if (ep.status === 'available') {
        cards.push({
          focusId,
          tag: `专题 · 第 ${ep.episodeNo} 集`,
          title: `${activeCampaign.title} · ${ep.shortTitle}`,
          meta: `${ep.questionText} · 已上线 · 按确定键观看`,
          progressRatio: ratio,
          variant: 'campaign',
        });
      } else if (ep.status === 'unavailable') {
        cards.push({
          focusId,
          tag: `专题 · 第 ${ep.episodeNo} 集 · 不可用`,
          title: `${activeCampaign.title} · ${ep.shortTitle}`,
          meta: '本集暂不可用（保留集号，不自动跳下集）',
          progressRatio: 0,
          variant: 'unavailable',
        });
      } else {
        cards.push({
          focusId,
          tag: `专题 · 第 ${ep.episodeNo} 集 · 预告`,
          title: `${activeCampaign.title} · ${ep.shortTitle}`,
          meta: `${ep.releaseNightId} 19:30 上线 · ${ep.questionText}`,
          progressRatio: 0,
          variant: 'upcoming',
        });
      }
      continue;
    }

    const item = catalogById.get(focusId);
    if (!item) continue;
    const ratio =
      item.durationMs > 0 ? Math.min(1, Math.max(0, item.resumePositionMs / item.durationMs)) : 0;
    const seriesLabel = item.series
      ? `${item.series}${item.seriesOrder !== null ? ` · 第 ${item.seriesOrder} 集` : ''}`
      : '节目';
    const progressLabel =
      item.resumePositionMs > 0
        ? `已看 ${formatTimeMs(item.resumePositionMs)} / ${formatTimeMs(item.durationMs)}`
        : `片长 ${formatTimeMs(item.durationMs)}`;

    cards.push({
      focusId: item.itemId,
      tag: item.resumePositionMs > 0 ? '续播' : '节目',
      title: item.title,
      meta: `${seriesLabel} · ${progressLabel}`,
      progressRatio: ratio,
      variant: 'regular',
    });
  }

  return cards;
}

export function sliceVisibleCards(
  cards: readonly ShelfCardView[],
  focusedId: string | null,
): ShelfCardView[] {
  const MAX_VISIBLE = 3;
  if (cards.length <= MAX_VISIBLE) return [...cards];
  const focusedIdx = focusedId ? cards.findIndex((c) => c.focusId === focusedId) : 0;
  const safeIdx = focusedIdx >= 0 ? focusedIdx : 0;
  const maxStart = Math.max(0, cards.length - MAX_VISIBLE);
  const start = Math.min(maxStart, Math.max(0, safeIdx - 1));
  return cards.slice(start, start + MAX_VISIBLE);
}

type TerminalObservation = Extract<ReportObservation, { kind: 'ended' | 'failed' }>;

function bootKioskRenderer(): void {
  const appEl = getRequiredElement<HTMLElement>('app');
  const videoEl = getRequiredElement<HTMLVideoElement>('player-video');
  const curtainEl = getRequiredElement<HTMLElement>('curtain');
  const statusOverlayEl = getRequiredElement<HTMLElement>('status-overlay');
  const statusLabelEl = getRequiredElement<HTMLElement>('status-label');
  const statusTitleEl = getRequiredElement<HTMLElement>('status-title');
  const barrierHintEl = getRequiredElement<HTMLElement>('barrier-hint');
  const emptyScreenEl = getRequiredElement<HTMLElement>('empty-screen');
  const emptyHeadingEl = getRequiredElement<HTMLElement>('empty-heading');
  const emptyDetailEl = getRequiredElement<HTMLElement>('empty-detail');
  const shelfBackdropEl = getRequiredElement<HTMLElement>('shelf-backdrop');
  const shelfQuotaLabelEl = getRequiredElement<HTMLElement>('shelf-quota-label');
  const shelfListEl = getRequiredElement<HTMLUListElement>('shelf-list');
  const shelfNoticeEl = getRequiredElement<HTMLElement>('shelf-notice');

  let state: KioskState = createInitialKioskState();
  let connectionState: DaemonConnectionState = 'disconnected';
  let hasConnectionPush = false;
  let latestConnectionSeq = 0;
  let hasAttachedOnce = false;
  let pendingTerminalReport: {
    playbackId: string;
    observation: TerminalObservation;
  } | null = null;

  function sendTerminalReport(playbackId: string, observation: TerminalObservation): void {
    pendingTerminalReport = { playbackId, observation };
    void window.kioskBridge
      .report({ playbackId, observation })
      .then((res) => {
        if (
          pendingTerminalReport?.playbackId === playbackId &&
          res.ok &&
          (res.accepted || res.stalePlayback)
        ) {
          pendingTerminalReport = null;
        }
      })
      .catch(() => {
        // Retain pendingTerminalReport for retry upon daemon reconnect.
      });
  }

  const player = new HtmlVideoPlayerAdapter(videoEl, curtainEl, {
    onCheckpoint: ({ playbackId, positionMs, playIntent }) => {
      if (pendingTerminalReport?.playbackId === playbackId) return;
      void window.kioskBridge.report({
        playbackId,
        observation: {
          kind: 'checkpoint',
          positionMs,
          playIntent,
        },
      });
    },
    onEnded: ({ playbackId, positionMs }) => {
      const endedItemId =
        state.playback?.playbackId === playbackId ? state.playback.itemId : null;
      const nextAutoItemId = computeNextAutoItemId(state, endedItemId);

      // Retain unacknowledged `ended` observation so offline clip finishes advance after daemon reconnect.
      sendTerminalReport(playbackId, {
        kind: 'ended',
        positionMs,
      });

      dispatch({
        type: 'PLAYER_ENDED',
        playbackId,
        branches: [],
        nextAutoItemId,
        nowMonoMs: performance.now(),
        nowWallMs: Date.now(),
      });
    },
    onFailed: ({ playbackId, positionMs, errorCode, errorMessage }) => {
      sendTerminalReport(playbackId, {
        kind: 'failed',
        positionMs,
        errorCode,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      });
    },
    onCurtainStateChange: (curtainState) => {
      appEl.dataset.curtain = curtainState;
    },
  });

  function render(): void {
    const playback = state.playback;
    const isPlayingState = playback !== null && playback.playIntent !== 'idle';
    const isBarrierActive =
      state.okBarrierUntilMonoMs !== null && performance.now() < state.okBarrierUntilMonoMs;

    appEl.dataset.mode = isPlayingState
      ? playback.playIntent
      : hasAttachedOnce && state.catalog.length === 0
        ? 'empty_catalog'
        : connectionState === 'connected'
          ? 'idle'
          : 'connecting';
    appEl.dataset.playbackId = playback?.playbackId ?? '';
    appEl.dataset.itemId = playback?.itemId ?? '';
    appEl.dataset.playIntent = playback?.playIntent ?? 'idle';
    appEl.dataset.shelfOpen = state.surface === 'shelf' ? 'true' : 'false';
    appEl.dataset.connection = connectionState;
    appEl.dataset.daemonEpoch = state.daemonEpoch ?? '';
    appEl.dataset.revision = state.revision !== null ? String(state.revision) : '';
    const activeCampaign = getActiveShelfCampaign(state);
    const quota = activeCampaign?.shelfQuota ?? state.shelfQuota;
    appEl.dataset.campaignActive = activeCampaign !== null ? 'true' : 'false';
    appEl.dataset.shelfQuota = `${quota.familiarSlots}+${quota.bridgeSlots}+${quota.noveltySlots}+${quota.campaignSlots}`;

    // Status overlay only when paused or within auto-advance OK barrier
    const currentItem = playback
      ? state.catalog.find((item) => item.itemId === playback.itemId)
      : undefined;
    const showPausedBadge = isPlayingState && playback.playIntent === 'paused' && state.surface === 'playing';
    const showOverlay = showPausedBadge || (isPlayingState && isBarrierActive);

    statusOverlayEl.classList.toggle('is-hidden', !showOverlay);
    if (showPausedBadge) {
      statusLabelEl.textContent = '已暂停';
      statusTitleEl.textContent = currentItem?.title ?? '';
    } else if (isBarrierActive) {
      statusLabelEl.textContent = '正在播';
      statusTitleEl.textContent = currentItem?.title ?? '';
    }
    barrierHintEl.classList.toggle('is-hidden', !isBarrierActive);

    // Empty / connecting full-screen fallback ONLY when nothing is playing
    if (!isPlayingState) {
      emptyScreenEl.classList.remove('is-hidden');
      if (!hasAttachedOnce || connectionState !== 'connected') {
        emptyHeadingEl.textContent = '正在连接老豆私人内参台';
        emptyDetailEl.textContent = '接通后将自动从上次进度续播';
      } else if (state.catalog.length === 0) {
        emptyHeadingEl.textContent = '片库里还没有可播的节目';
        emptyDetailEl.textContent = '请先导入已授权的离线视频节目';
      } else {
        emptyHeadingEl.textContent = '按确定键打开节目单';
        emptyDetailEl.textContent = '也可以直接点按上下键挑选想看的这一集';
      }
    } else {
      emptyScreenEl.classList.add('is-hidden');
    }

    // Magazine Shelf (at most 3 cards visible at once, pinned continue_watching first)
    const shelfOpen = state.surface === 'shelf';
    shelfBackdropEl.classList.toggle('is-hidden', !shelfOpen);
    if (shelfOpen) {
      shelfQuotaLabelEl.textContent = formatShelfQuotaLabel(state);
      if (state.shelfNotice) {
        shelfNoticeEl.textContent = state.shelfNotice;
        shelfNoticeEl.classList.remove('is-hidden');
      } else {
        shelfNoticeEl.textContent = '';
        shelfNoticeEl.classList.add('is-hidden');
      }

      const cards = sliceVisibleCards(buildShelfCards(state), state.shelfFocusId);
      const fragment = document.createDocumentFragment();
      for (const card of cards) {
        const li = document.createElement('li');
        const variantClass = card.variant !== 'regular' ? ` is-${card.variant}` : '';
        li.className = `shelf-card${variantClass}${card.focusId === state.shelfFocusId ? ' is-focused' : ''}`;
        li.dataset.focusId = card.focusId;

        const top = document.createElement('div');
        top.className = 'shelf-card-top';

        const titleEl = document.createElement('span');
        titleEl.className = 'shelf-card-title';
        titleEl.textContent = card.title;

        const tagEl = document.createElement('span');
        tagEl.className = 'shelf-card-tag';
        tagEl.textContent = card.tag;

        top.appendChild(titleEl);
        top.appendChild(tagEl);

        const metaEl = document.createElement('div');
        metaEl.className = 'shelf-card-meta';
        metaEl.textContent = card.meta;

        li.appendChild(top);
        li.appendChild(metaEl);

        if (card.progressRatio > 0) {
          const track = document.createElement('div');
          track.className = 'shelf-progress-track';
          const fill = document.createElement('div');
          fill.className = 'shelf-progress-fill';
          fill.style.width = `${Math.round(card.progressRatio * 100)}%`;
          track.appendChild(fill);
          li.appendChild(track);
        }

        fragment.appendChild(li);
      }
      shelfListEl.replaceChildren(fragment);
    }
  }

  function handleEffects(effects: readonly KioskEffect[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case 'REQUEST_SELECT': {
          const commandId = crypto.randomUUID();
          void window.kioskBridge
            .select({
              commandId,
              daemonEpoch: effect.daemonEpoch,
              revision: effect.revision,
              itemId: effect.itemId,
              startMode: effect.startMode,
            })
            .then((res) => {
              if (!res.ok) {
                dispatch({
                  type: 'SELECT_FAILED',
                  surfaceEpoch: effect.surfaceEpoch,
                  itemId: effect.itemId,
                  nowMonoMs: performance.now(),
                  nowWallMs: Date.now(),
                });
              }
            })
            .catch(() => {
              dispatch({
                type: 'SELECT_FAILED',
                surfaceEpoch: effect.surfaceEpoch,
                itemId: effect.itemId,
                nowMonoMs: performance.now(),
                nowWallMs: Date.now(),
              });
            });
          break;
        }
        case 'SET_PLAY_INTENT': {
          player.setPlayIntent(effect.playIntent);
          break;
        }
        case 'SEEK_RELATIVE': {
          player.seekRelative(effect.deltaMs);
          break;
        }
        case 'REQUEST_KIOSK_RESTART': {
          window.kioskBridge.requestRestart();
          break;
        }
        case 'AUTO_ADVANCE':
        case 'SYNTHETIC_NAV_CHECK':
        case 'EMIT_TELEMETRY': {
          // Handled authoritatively by edge-daemon auto_start on `ended` report / Phase 2 telemetry
          break;
        }
      }
    }
  }

  function dispatch(event: KioskEvent): void {
    const res = reduceKioskState(state, event);
    state = res.state;
    handleEffects(res.effects);
    render();
  }

  function applyIncomingSnapshot(payload: KioskSnapshotPush): void {
    hasAttachedOnce = true;
    const prevPlaybackId = player.getActivePlaybackId();
    const prevLocalPlayIntent = player.getPlayIntent();
    const snapshot: SnapshotPayload = payload.snapshot;

    dispatch({
      type: 'APPLY_SNAPSHOT',
      connectionSeq: payload.connectionSeq,
      snapshot,
      isAttachResponse: payload.isAttachResponse,
      nowMonoMs: performance.now(),
      nowWallMs: Date.now(),
    });

    const isSamePlaybackReconnect =
      payload.isAttachResponse &&
      state.playback !== null &&
      prevPlaybackId === state.playback.playbackId &&
      (prevLocalPlayIntent === 'playing' || prevLocalPlayIntent === 'paused');

    if (isSamePlaybackReconnect && state.playback) {
      // Preserve offline play/pause intent across daemon reconnect before flushing live checkpoint.
      state = {
        ...state,
        playback: {
          ...state.playback,
          playIntent: prevLocalPlayIntent,
        },
      };
    }

    const target = state.playback
      ? {
          playbackId: state.playback.playbackId,
          itemId: state.playback.itemId,
          assetSha256: state.playback.assetSha256,
          resumePositionMs: state.playback.resumePositionMs,
          playIntent: state.playback.playIntent,
        }
      : null;

    player.syncPlayback(target);

    if (pendingTerminalReport !== null) {
      if (target && target.playbackId === pendingTerminalReport.playbackId) {
        // Priority replay of offline terminal observation (`ended` / `failed`) so daemon advances/recovers.
        sendTerminalReport(pendingTerminalReport.playbackId, pendingTerminalReport.observation);
      } else {
        // Daemon already moved to a newer playbackId or idle.
        pendingTerminalReport = null;
      }
    } else if (isSamePlaybackReconnect && target) {
      // Same playbackId still live across daemon restart: flush live position & intent immediately.
      player.emitCurrentCheckpoint();
    }

    render();
  }

  window.addEventListener('keydown', (event) => {
    const remoteKey = mapDomKeyToRemoteKey(event.key);
    if (!remoteKey) return;
    event.preventDefault();
    dispatch({
      type: 'KEY_DOWN',
      key: remoteKey,
      origin: 'user_app_key',
      repeat: event.repeat,
      nowMonoMs: performance.now(),
      nowWallMs: Date.now(),
    });
  });

  window.addEventListener('keyup', (event) => {
    const remoteKey = mapDomKeyToRemoteKey(event.key);
    if (!remoteKey) return;
    event.preventDefault();
    dispatch({
      type: 'KEY_UP',
      key: remoteKey,
      origin: 'user_app_key',
      nowMonoMs: performance.now(),
      nowWallMs: Date.now(),
    });
  });

  window.setInterval(() => {
    dispatch({
      type: 'TICK',
      nowMonoMs: performance.now(),
      nowWallMs: Date.now(),
    });
  }, 200);

  window.kioskBridge.onSnapshot((payload) => {
    applyIncomingSnapshot(payload);
  });

  window.kioskBridge.onConnectionState((payload) => {
    if (payload.connectionSeq < latestConnectionSeq) return;
    hasConnectionPush = true;
    latestConnectionSeq = payload.connectionSeq;
    connectionState = payload.state;
    render();
  });

  render();

  void window.kioskBridge.getInitialState().then((initial) => {
    if (!hasConnectionPush && initial.connectionSeq >= latestConnectionSeq) {
      latestConnectionSeq = initial.connectionSeq;
      connectionState = initial.connectionState;
    }
    if (initial.snapshot) {
      applyIncomingSnapshot(initial.snapshot);
    } else {
      render();
    }
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', bootKioskRenderer, { once: true });
  } else {
    bootKioskRenderer();
  }
}
