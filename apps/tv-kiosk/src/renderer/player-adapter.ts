import type { PlayIntent } from '@laodou/contracts';

export interface PlayerLoadTarget {
  playbackId: string;
  itemId: string;
  assetSha256: string;
  resumePositionMs: number;
  playIntent: PlayIntent;
}

export interface PlayerCallbacks {
  onCheckpoint: (event: {
    playbackId: string;
    positionMs: number;
    playIntent: 'playing' | 'paused';
  }) => void;
  onEnded: (event: { playbackId: string; positionMs: number }) => void;
  onFailed: (event: {
    playbackId: string;
    positionMs: number;
    errorCode: string;
    errorMessage?: string;
  }) => void;
  onCurtainStateChange?: (state: 'covered' | 'revealed') => void;
}

export interface PlayerAdapter {
  syncPlayback: (target: PlayerLoadTarget | null) => void;
  setPlayIntent: (playIntent: PlayIntent) => void;
  seekRelative: (deltaMs: number) => void;
  seekAbsoluteMs: (positionMs: number) => void;
  emitCurrentCheckpoint: () => void;
  getPositionMs: () => number;
  getPlayIntent: () => PlayIntent;
  getActivePlaybackId: () => string | null;
  getCurtainState: () => 'covered' | 'revealed';
  destroy: () => void;
}

const CHECKPOINT_INTERVAL_MS = 5_000;

export class HtmlVideoPlayerAdapter implements PlayerAdapter {
  private readonly video: HTMLVideoElement;
  private readonly curtainEl: HTMLElement;
  private readonly callbacks: PlayerCallbacks;

  private activePlaybackId: string | null = null;
  private activeAssetSha256: string | null = null;
  private desiredPlayIntent: PlayIntent = 'idle';
  private curtainState: 'covered' | 'revealed' = 'covered';
  private loadGeneration = 0;
  private seekGeneration = 0;
  private isClearingMedia = false;
  private metadataLoadedForGeneration: number | null = null;
  private endedForGeneration: number | null = null;
  private failedForGeneration: number | null = null;
  private pendingLoadCleanup: (() => void) | null = null;
  private pendingSeekCleanup: (() => void) | null = null;
  private pendingRevealCleanup: (() => void) | null = null;
  private lastCheckpointMonoMs = 0;
  private destroyed = false;

  private readonly checkpointTimer: number;

  constructor(
    video: HTMLVideoElement,
    curtainEl: HTMLElement,
    callbacks: PlayerCallbacks,
  ) {
    this.video = video;
    this.curtainEl = curtainEl;
    this.callbacks = callbacks;

    this.setCurtainState('covered');

    this.video.addEventListener('pause', this.handlePause);
    this.video.addEventListener('play', this.handlePlay);
    this.video.addEventListener('seeked', this.handleSeeked);
    this.video.addEventListener('ended', this.handleEnded);
    this.video.addEventListener('error', this.handleError);

    this.checkpointTimer = window.setInterval(() => {
      if (
        this.destroyed ||
        this.isClearingMedia ||
        !this.activePlaybackId ||
        this.metadataLoadedForGeneration !== this.loadGeneration ||
        this.video.paused ||
        this.video.ended
      ) {
        return;
      }
      const nowMono = performance.now();
      if (nowMono - this.lastCheckpointMonoMs >= CHECKPOINT_INTERVAL_MS) {
        this.emitCheckpoint();
      }
    }, 1_000);
  }

  syncPlayback(target: PlayerLoadTarget | null): void {
    if (this.destroyed) return;

    if (!target || target.playIntent === 'idle') {
      if (this.activePlaybackId !== null) {
        this.clearVideo();
      }
      return;
    }

    // Preserve active <video> seamlessly if reconnect/snapshot refers to same playbackId + assetSha256.
    if (
      target.playbackId === this.activePlaybackId &&
      target.assetSha256 === this.activeAssetSha256
    ) {
      if (this.desiredPlayIntent !== target.playIntent) {
        this.setPlayIntent(target.playIntent);
      }
      return;
    }

    this.loadNewTarget(target);
  }

  setPlayIntent(playIntent: PlayIntent): void {
    if (this.destroyed || !this.activePlaybackId) return;
    const prevIntent = this.desiredPlayIntent;
    this.desiredPlayIntent = playIntent;
    if (this.metadataLoadedForGeneration !== this.loadGeneration) return;

    if (playIntent === 'paused') {
      if (!this.video.paused) {
        this.video.pause();
      }
      this.emitCheckpoint();
    } else if (playIntent === 'playing') {
      if (this.video.paused && this.video.readyState >= 1) {
        this.startVideoPlayWithFailureGuard(this.loadGeneration, this.activePlaybackId);
      }
      this.emitCheckpoint();
    }

    if (prevIntent !== playIntent && this.curtainState === 'covered') {
      this.scheduleFirstFrameReveal(
        this.loadGeneration,
        this.seekGeneration,
        this.activePlaybackId,
      );
    }
  }

  seekRelative(deltaMs: number): void {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.metadataLoadedForGeneration !== this.loadGeneration
    ) {
      return;
    }
    const currentMs = this.getPositionMs();
    this.performGuardedSeekMs(currentMs + deltaMs);
  }

  seekAbsoluteMs(positionMs: number): void {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.metadataLoadedForGeneration !== this.loadGeneration
    ) {
      return;
    }
    this.performGuardedSeekMs(positionMs);
  }

  emitCurrentCheckpoint(): void {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.metadataLoadedForGeneration !== this.loadGeneration
    ) {
      return;
    }
    this.emitCheckpoint();
  }

  getPositionMs(): number {
    const t = this.video.currentTime;
    return Number.isFinite(t) && t >= 0 ? Math.round(t * 1000) : 0;
  }

  getPlayIntent(): PlayIntent {
    return this.desiredPlayIntent;
  }

  getActivePlaybackId(): string | null {
    return this.activePlaybackId;
  }

  getCurtainState(): 'covered' | 'revealed' {
    return this.curtainState;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    window.clearInterval(this.checkpointTimer);
    this.cancelPendingLoadListeners();
    this.cancelPendingSeekListeners();
    this.cancelPendingRevealListeners();
    this.video.removeEventListener('pause', this.handlePause);
    this.video.removeEventListener('play', this.handlePlay);
    this.video.removeEventListener('seeked', this.handleSeeked);
    this.video.removeEventListener('ended', this.handleEnded);
    this.video.removeEventListener('error', this.handleError);
    this.clearVideo();
  }

  private performGuardedSeekMs(rawTargetMs: number): void {
    const gen = this.loadGeneration;
    const playbackId = this.activePlaybackId;
    if (!playbackId || this.video.readyState < 1) return;

    const durationSec = Number.isFinite(this.video.duration) ? this.video.duration : undefined;
    let targetSec = Math.max(0, rawTargetMs / 1000);
    if (durationSec !== undefined && durationSec > 0.15) {
      targetSec = Math.min(targetSec, Math.max(0, durationSec - 0.1));
    }

    this.seekGeneration += 1;
    const seekGen = this.seekGeneration;
    this.cancelPendingSeekListeners();
    this.cancelPendingRevealListeners();
    this.setCurtainState('covered');

    if (Math.abs(targetSec - this.video.currentTime) < 0.005) {
      this.emitCheckpoint();
      this.scheduleFirstFrameReveal(gen, seekGen, playbackId);
      return;
    }

    const onSeeked = () => {
      this.pendingSeekCleanup = null;
      if (
        this.destroyed ||
        this.isClearingMedia ||
        gen !== this.loadGeneration ||
        seekGen !== this.seekGeneration ||
        this.activePlaybackId !== playbackId
      ) {
        return;
      }
      this.endedForGeneration = null;
      this.emitCheckpoint();
      this.scheduleFirstFrameReveal(gen, seekGen, playbackId);
    };

    this.pendingSeekCleanup = () => {
      this.video.removeEventListener('seeked', onSeeked);
    };
    this.video.addEventListener('seeked', onSeeked, { once: true });
    this.video.currentTime = targetSec;
  }

  private loadNewTarget(target: PlayerLoadTarget): void {
    this.loadGeneration += 1;
    this.seekGeneration += 1;
    const gen = this.loadGeneration;
    const seekGen = this.seekGeneration;
    const playbackId = target.playbackId;

    this.metadataLoadedForGeneration = null;
    this.endedForGeneration = null;
    this.failedForGeneration = null;
    this.cancelPendingLoadListeners();
    this.cancelPendingSeekListeners();
    this.cancelPendingRevealListeners();
    this.setCurtainState('covered');

    // Synchronously reset old media source under `isClearingMedia` so old pause/error events never leak.
    this.isClearingMedia = true;
    this.activePlaybackId = null;
    this.activeAssetSha256 = null;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.isClearingMedia = false;

    // Now bind the new generation cleanly BEFORE assigning `src` so early load errors are captured once.
    this.activePlaybackId = playbackId;
    this.activeAssetSha256 = target.assetSha256;
    this.desiredPlayIntent = target.playIntent;
    this.lastCheckpointMonoMs = performance.now();

    const targetUrl = `app://kiosk/media/${target.assetSha256}`;

    let onInitialSeeked: (() => void) | null = null;
    const onLoadedMetadata = () => {
      if (
        this.destroyed ||
        this.isClearingMedia ||
        gen !== this.loadGeneration ||
        this.activePlaybackId !== playbackId ||
        this.failedForGeneration === gen
      ) {
        return;
      }

      const seekSec = Math.max(0, target.resumePositionMs / 1000);
      const maxDuration = Number.isFinite(this.video.duration) ? this.video.duration : seekSec;
      const clampedSeekSec =
        maxDuration > 0.25 ? Math.min(seekSec, Math.max(0, maxDuration - 0.25)) : 0;

      const startAndReveal = () => {
        if (
          this.destroyed ||
          this.isClearingMedia ||
          gen !== this.loadGeneration ||
          this.activePlaybackId !== playbackId ||
          this.failedForGeneration === gen
        ) {
          return;
        }
        this.metadataLoadedForGeneration = gen;
        this.scheduleFirstFrameReveal(gen, seekGen, playbackId);
        if (this.desiredPlayIntent === 'playing') {
          this.startVideoPlayWithFailureGuard(gen, playbackId);
        }
      };

      if (clampedSeekSec > 0.05) {
        onInitialSeeked = () => {
          this.pendingLoadCleanup = null;
          startAndReveal();
        };
        this.video.addEventListener('seeked', onInitialSeeked, { once: true });
        this.video.currentTime = clampedSeekSec;
      } else {
        this.pendingLoadCleanup = null;
        startAndReveal();
      }
    };

    this.pendingLoadCleanup = () => {
      this.video.removeEventListener('loadedmetadata', onLoadedMetadata);
      if (onInitialSeeked) {
        this.video.removeEventListener('seeked', onInitialSeeked);
        onInitialSeeked = null;
      }
    };

    this.video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
    this.video.src = targetUrl;
    this.video.load();
  }

  private startVideoPlayWithFailureGuard(gen: number, playbackId: string): void {
    void this.video.play().catch((err) => {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (
        !isAbort &&
        !this.destroyed &&
        gen === this.loadGeneration &&
        this.activePlaybackId === playbackId &&
        this.desiredPlayIntent === 'playing' &&
        this.failedForGeneration !== gen
      ) {
        this.failedForGeneration = gen;
        this.callbacks.onFailed({
          playbackId,
          positionMs: this.getPositionMs(),
          errorCode: 'AUTOPLAY_REJECTED',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  private scheduleFirstFrameReveal(
    gen: number,
    seekGen: number,
    playbackId: string,
  ): void {
    this.cancelPendingRevealListeners();

    let settled = false;
    const isStillCurrent = () =>
      !settled &&
      !this.destroyed &&
      !this.isClearingMedia &&
      gen === this.loadGeneration &&
      seekGen === this.seekGeneration &&
      this.activePlaybackId === playbackId &&
      this.failedForGeneration !== gen;

    const reveal = (revealedMediaTimeSec?: number) => {
      if (!isStillCurrent()) return;
      settled = true;
      this.cancelPendingRevealListeners();
      if (revealedMediaTimeSec !== undefined && Number.isFinite(revealedMediaTimeSec)) {
        this.curtainEl.dataset.revealedMediaTimeSec = String(revealedMediaTimeSec);
      } else {
        this.curtainEl.dataset.revealedMediaTimeSec = String(this.video.currentTime);
      }
      this.setCurtainState('revealed');
    };

    let rvfcHandle: number | null = null;
    let rafHandle: number | null = null;
    let frameSignalListener: (() => void) | null = null;

    this.pendingRevealCleanup = () => {
      settled = true;
      if (
        rvfcHandle !== null &&
        typeof this.video.cancelVideoFrameCallback === 'function'
      ) {
        this.video.cancelVideoFrameCallback(rvfcHandle);
        rvfcHandle = null;
      }
      if (rafHandle !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      if (frameSignalListener) {
        this.video.removeEventListener('loadeddata', frameSignalListener);
        this.video.removeEventListener('canplay', frameSignalListener);
        frameSignalListener = null;
      }
    };

    if (this.desiredPlayIntent === 'playing') {
      // Playing state MUST wait strictly for real `requestVideoFrameCallback` (never rAF shortcut)
      // when supported so `#curtain` lifts only on real frame presentation.
      if (typeof this.video.requestVideoFrameCallback === 'function') {
        rvfcHandle = this.video.requestVideoFrameCallback((_now, metadata) => {
          rvfcHandle = null;
          reveal(metadata?.mediaTime);
        });
        return;
      }

      if (this.video.readyState >= 2) {
        reveal();
      } else {
        frameSignalListener = () => {
          if (this.video.readyState >= 2) {
            reveal();
          }
        };
        this.video.addEventListener('loadeddata', frameSignalListener, { once: true });
      }
      return;
    }

    // Paused state: Chromium/WICG spec does NOT dispatch `requestVideoFrameCallback` while `paused === true`.
    // Wait for HAVE_CURRENT_DATA (`readyState >= 2`), confirm current frame decode via `createImageBitmap`,
    // and commit one compositor paint via `requestAnimationFrame` before lifting `#curtain`.
    const revealDecodedPausedFrame = () => {
      if (!isStillCurrent()) return;

      const commitPaint = () => {
        if (!isStillCurrent()) return;
        if (typeof window.requestAnimationFrame === 'function') {
          rafHandle = window.requestAnimationFrame(() => {
            rafHandle = null;
            reveal();
          });
        } else {
          reveal();
        }
      };

      if (typeof createImageBitmap === 'function') {
        void createImageBitmap(this.video)
          .then((bitmap) => {
            try {
              bitmap.close();
            } catch {
              // Ignore close failure
            }
            commitPaint();
          })
          .catch(() => {
            // If frame bitmap decode failed cleanly mid-reset, ignore stale generation
          });
        return;
      }

      commitPaint();
    };

    if (this.video.readyState >= 2) {
      revealDecodedPausedFrame();
    } else {
      frameSignalListener = () => {
        if (this.video.readyState >= 2) {
          revealDecodedPausedFrame();
        }
      };
      this.video.addEventListener('loadeddata', frameSignalListener, { once: true });
      this.video.addEventListener('canplay', frameSignalListener, { once: true });
    }
  }

  private cancelPendingLoadListeners(): void {
    if (this.pendingLoadCleanup) {
      this.pendingLoadCleanup();
      this.pendingLoadCleanup = null;
    }
  }

  private cancelPendingSeekListeners(): void {
    if (this.pendingSeekCleanup) {
      this.pendingSeekCleanup();
      this.pendingSeekCleanup = null;
    }
  }

  private cancelPendingRevealListeners(): void {
    if (this.pendingRevealCleanup) {
      this.pendingRevealCleanup();
      this.pendingRevealCleanup = null;
    }
  }

  private clearVideo(): void {
    this.loadGeneration += 1;
    this.seekGeneration += 1;
    this.isClearingMedia = true;
    this.metadataLoadedForGeneration = null;
    this.endedForGeneration = null;
    this.failedForGeneration = null;
    this.cancelPendingLoadListeners();
    this.cancelPendingSeekListeners();
    this.cancelPendingRevealListeners();
    this.activePlaybackId = null;
    this.activeAssetSha256 = null;
    this.desiredPlayIntent = 'idle';
    this.setCurtainState('covered');
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.isClearingMedia = false;
  }

  private setCurtainState(state: 'covered' | 'revealed'): void {
    this.curtainState = state;
    this.curtainEl.dataset.curtainState = state;
    this.curtainEl.classList.toggle('is-revealed', state === 'revealed');
    this.callbacks.onCurtainStateChange?.(state);
  }

  private emitCheckpoint(): void {
    if (
      !this.activePlaybackId ||
      this.isClearingMedia ||
      this.metadataLoadedForGeneration !== this.loadGeneration
    ) {
      return;
    }
    this.lastCheckpointMonoMs = performance.now();
    this.callbacks.onCheckpoint({
      playbackId: this.activePlaybackId,
      positionMs: this.getPositionMs(),
      playIntent: this.video.paused ? 'paused' : 'playing',
    });
  }

  private readonly handlePause = () => {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.metadataLoadedForGeneration !== this.loadGeneration
    ) {
      return;
    }
    this.emitCheckpoint();
  };

  private readonly handlePlay = () => {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.metadataLoadedForGeneration !== this.loadGeneration
    ) {
      return;
    }
    this.emitCheckpoint();
  };

  private readonly handleSeeked = () => {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.metadataLoadedForGeneration !== this.loadGeneration
    ) {
      return;
    }
    this.emitCheckpoint();
  };

  private readonly handleEnded = () => {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.metadataLoadedForGeneration !== this.loadGeneration ||
      this.endedForGeneration === this.loadGeneration
    ) {
      return;
    }
    this.endedForGeneration = this.loadGeneration;
    const endedPlaybackId = this.activePlaybackId;
    const endedPositionMs = this.getPositionMs();
    this.callbacks.onEnded({
      playbackId: endedPlaybackId,
      positionMs: endedPositionMs,
    });
  };

  private readonly handleError = () => {
    if (
      this.destroyed ||
      this.isClearingMedia ||
      !this.activePlaybackId ||
      this.failedForGeneration === this.loadGeneration
    ) {
      return;
    }
    if (!this.video.getAttribute('src')) return;
    this.failedForGeneration = this.loadGeneration;
    this.cancelPendingLoadListeners();
    this.cancelPendingSeekListeners();
    this.cancelPendingRevealListeners();
    const failedPlaybackId = this.activePlaybackId;
    const mediaErr = this.video.error;
    const errorCode = mediaErr ? `MEDIA_ERR_${mediaErr.code}` : 'MEDIA_ERR_UNKNOWN';
    const errorMessage = mediaErr?.message || undefined;
    this.callbacks.onFailed({
      playbackId: failedPlaybackId,
      positionMs: this.getPositionMs(),
      errorCode,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
  };
}
