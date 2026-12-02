import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type SnapshotPayload } from '@laodou/contracts';
import {
  AUTO_ADVANCE_OK_BARRIER_MS,
  BACK_LONG_PRESS_MS,
  classifyTelemetryEvent,
  computeNightId,
  CONTINUE_WATCHING_FOCUS_ID,
  createInitialKioskState,
  END_CARD_TIMEOUT_MS,
  reduceKioskState,
  summarizeHonestTelemetry,
  type EndCardBranch,
  type KioskEffect,
  type KioskState,
  type TelemetryEventInput,
} from '@laodou/domain';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function makeSnapshot(overrides?: Partial<SnapshotPayload>): SnapshotPayload {
  return {
    protocolVersion: PROTOCOL_VERSION,
    daemonEpoch: 'epoch-1',
    revision: 1,
    generatedAtMs: 1_764_759_600_000,
    catalog: [
      {
        itemId: 'item-1',
        sourceKey: 'local-authorized',
        externalKey: 'ep-1',
        title: '河水点解会转弯',
        series: '河道讲古',
        seriesOrder: 1,
        assetSha256: SHA_A,
        bytes: 100_000,
        durationMs: 600_000,
        resumePositionMs: 0,
        readyState: 'ready',
      },
      {
        itemId: 'item-2',
        sourceKey: 'local-authorized',
        externalKey: 'ep-2',
        title: '泥沙点解会淤积',
        series: '河道讲古',
        seriesOrder: 2,
        assetSha256: SHA_B,
        bytes: 100_000,
        durationMs: 600_000,
        resumePositionMs: 0,
        readyState: 'ready',
      },
      {
        itemId: 'item-3',
        sourceKey: 'local-authorized',
        externalKey: 'ep-3',
        title: '鱼缸水流点解会旋',
        series: '生活造物',
        seriesOrder: 1,
        assetSha256: SHA_C,
        bytes: 100_000,
        durationMs: 600_000,
        resumePositionMs: 0,
        readyState: 'ready',
      },
    ],
    continueWatching: {
      itemId: 'item-1',
      title: '河水点解会转弯',
      series: '河道讲古',
      assetSha256: SHA_A,
      positionMs: 120_000,
      durationMs: 600_000,
      updatedAtMs: 1_764_759_500_000,
    },
    playback: {
      playbackId: 'pb-1',
      itemId: 'item-1',
      assetSha256: SHA_A,
      resumePositionMs: 0,
      playIntent: 'playing',
      manualOwnership: false,
    },
    ...overrides,
  };
}

function makeAttachedState(nowMonoMs = 0, snapshot = makeSnapshot(), connectionSeq = 1): KioskState {
  const { state } = reduceKioskState(createInitialKioskState(), {
    type: 'APPLY_SNAPSHOT',
    connectionSeq,
    snapshot,
    isAttachResponse: true,
    nowMonoMs,
  });
  return state;
}

function collectTelemetry(effects: readonly KioskEffect[]): TelemetryEventInput[] {
  return effects
    .filter((e): e is Extract<KioskEffect, { type: 'EMIT_TELEMETRY' }> => e.type === 'EMIT_TELEMETRY')
    .map((e) => e.event);
}

const SAMPLE_BRANCHES: readonly EndCardBranch[] = [
  { role: 'counter', targetItemId: 'item-2', title: '为何上游越挖越深' },
  { role: 'bridge', targetItemId: 'item-3', title: '鱼缸弯道水流对照' },
];

describe('Contract 1: input barrier & honest telemetry', () => {
  it('skips end card immediately when 0 branches are present', () => {
    const initial = makeAttachedState(0);
    const res = reduceKioskState(initial, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: [],
      nextAutoItemId: 'item-2',
      nowMonoMs: 1_000,
      nowWallMs: 1_764_759_601_000,
    });

    expect(res.state.surface).toBe('playing');
    expect(res.state.endCard).toBeNull();
    expect(res.effects).toContainEqual({
      type: 'AUTO_ADVANCE',
      surfaceEpoch: 0,
      sourcePlaybackId: 'pb-1',
      nextItemId: 'item-2',
      reason: 'no_branches',
    });
  });

  it('enforces Redline 2: 11s focus, 12s timeout auto-advance, 13s OK swallowed by 1.5s barrier, 13.5s OK works', () => {
    const wallBase = 1_764_759_600_000;
    const allTelemetry: TelemetryEventInput[] = [];
    let state = makeAttachedState(0);

    // t = 0: episode ends -> enter end_card with NO default focus
    let res = reduceKioskState(state, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 0,
      nowWallMs: wallBase,
    });
    state = res.state;
    allTelemetry.push(...collectTelemetry(res.effects));
    expect(state.surface).toBe('end_card');
    expect(state.endCard?.focusedRole).toBeNull();

    // While focusedRole is null, pressing OK must be a strict no-op
    res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 2_000,
      nowWallMs: wallBase + 2_000,
    });
    expect(res.effects).toEqual([]);
    state = reduceKioskState(res.state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 2_100,
      nowWallMs: wallBase + 2_100,
    }).state;

    // t = 11s: RIGHT focuses first branch ONLY (never jumps)
    res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'RIGHT',
      nowMonoMs: 11_000,
      nowWallMs: wallBase + 11_000,
    });
    state = res.state;
    allTelemetry.push(...collectTelemetry(res.effects));
    expect(state.surface).toBe('end_card');
    expect(state.endCard?.focusedRole).toBe('counter');
    expect(res.effects.some((e) => e.type === 'REQUEST_SELECT')).toBe(false);

    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'RIGHT',
      nowMonoMs: 11_150,
      nowWallMs: wallBase + 11_150,
    }).state;

    // t = 12s: timeout auto-advances and arms 1.5s monotonic OK barrier
    res = reduceKioskState(state, {
      type: 'TICK',
      nowMonoMs: END_CARD_TIMEOUT_MS,
      nowWallMs: wallBase + END_CARD_TIMEOUT_MS,
    });
    state = res.state;
    allTelemetry.push(...collectTelemetry(res.effects));
    expect(state.surface).toBe('playing');
    expect(state.okBarrierUntilMonoMs).toBe(END_CARD_TIMEOUT_MS + AUTO_ADVANCE_OK_BARRIER_MS);
    expect(res.effects).toContainEqual({
      type: 'AUTO_ADVANCE',
      surfaceEpoch: state.surfaceEpoch,
      sourcePlaybackId: 'pb-1',
      nextItemId: 'item-2',
      reason: 'end_card_timeout',
    });

    // Daemon confirms next auto-played episode
    state = reduceKioskState(state, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      snapshot: makeSnapshot({
        revision: 2,
        playback: {
          playbackId: 'pb-2',
          itemId: 'item-2',
          assetSha256: SHA_B,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
      }),
      nowMonoMs: 12_050,
    }).state;

    // Opening and closing shelf inside the 1.5s barrier window MUST NOT clear okBarrierUntilMonoMs
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 12_100,
      nowWallMs: wallBase + 12_100,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'UP',
      nowMonoMs: 12_120,
      nowWallMs: wallBase + 12_120,
    }).state;
    expect(state.surface).toBe('shelf');
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'BACK',
      nowMonoMs: 12_200,
      nowWallMs: wallBase + 12_200,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'BACK',
      nowMonoMs: 12_220,
      nowWallMs: wallBase + 12_220,
    }).state;
    expect(state.surface).toBe('playing');
    expect(state.okBarrierUntilMonoMs).toBe(END_CARD_TIMEOUT_MS + AUTO_ADVANCE_OK_BARRIER_MS);

    // t = 13s: brand-new OK press MUST still be swallowed by 1.5s barrier
    res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 13_000,
      nowWallMs: wallBase + 13_000,
    });
    state = res.state;
    allTelemetry.push(...collectTelemetry(res.effects));
    expect(state.playback?.playIntent).toBe('playing');
    expect(res.effects.some((e) => e.type === 'SET_PLAY_INTENT')).toBe(false);
    expect(res.effects.some((e) => e.type === 'REQUEST_SELECT')).toBe(false);

    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 13_100,
      nowWallMs: wallBase + 13_100,
    }).state;

    // t = 13.5s: barrier expired -> next brand-new OK toggles pause normally
    res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 13_500,
      nowWallMs: wallBase + 13_500,
    });
    state = res.state;
    expect(state.okBarrierUntilMonoMs).toBeNull();
    expect(state.playback?.playIntent).toBe('paused');
    expect(res.effects).toContainEqual({
      type: 'SET_PLAY_INTENT',
      surfaceEpoch: state.surfaceEpoch,
      playbackId: 'pb-2',
      playIntent: 'paused',
    });

    // Focusing at 11s and swallowed OK at 13s yield 0 preference credit
    const summary = summarizeHonestTelemetry(allTelemetry);
    expect(summary.strongIntentEventCount).toBe(0);
    expect(summary.totalPreferenceCredit).toBe(0);
  });

  it('handles branch SELECT_FAILED safely across timeout expiry and playback replacement', () => {
    const wallBase = 1_764_759_600_000;

    // Path A: confirm branch at 11_900, SELECT_FAILED arrives after 12_000 deadline while pb-1 still active
    let stateA = makeAttachedState(0);
    stateA = reduceKioskState(stateA, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 0,
      nowWallMs: wallBase,
    }).state;
    stateA = reduceKioskState(stateA, {
      type: 'KEY_DOWN',
      key: 'RIGHT',
      nowMonoMs: 11_800,
      nowWallMs: wallBase + 11_800,
    }).state;
    stateA = reduceKioskState(stateA, {
      type: 'KEY_UP',
      key: 'RIGHT',
      nowMonoMs: 11_820,
      nowWallMs: wallBase + 11_820,
    }).state;
    const confirmA = reduceKioskState(stateA, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 11_900,
      nowWallMs: wallBase + 11_900,
    });
    stateA = reduceKioskState(confirmA.state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 11_920,
      nowWallMs: wallBase + 11_920,
    }).state;

    const failLate = reduceKioskState(stateA, {
      type: 'SELECT_FAILED',
      surfaceEpoch: confirmA.state.surfaceEpoch,
      itemId: 'item-2',
      nowMonoMs: 12_100,
      nowWallMs: wallBase + 12_100,
    });
    expect(failLate.state.surface).toBe('playing');
    expect(failLate.state.pendingSelect).toBeNull();
    expect(failLate.state.okBarrierUntilMonoMs).toBe(12_100 + AUTO_ADVANCE_OK_BARRIER_MS);
    expect(failLate.effects).toContainEqual({
      type: 'AUTO_ADVANCE',
      surfaceEpoch: failLate.state.surfaceEpoch,
      sourcePlaybackId: 'pb-1',
      nextItemId: 'item-2',
      reason: 'end_card_timeout',
    });

    // Path B: confirm branch at 11_800, pb-2 arrives at 11_850, then SELECT_FAILED arrives at 11_900
    let stateB = makeAttachedState(0);
    stateB = reduceKioskState(stateB, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 0,
      nowWallMs: wallBase,
    }).state;
    stateB = reduceKioskState(stateB, {
      type: 'KEY_DOWN',
      key: 'RIGHT',
      nowMonoMs: 11_700,
      nowWallMs: wallBase + 11_700,
    }).state;
    stateB = reduceKioskState(stateB, {
      type: 'KEY_UP',
      key: 'RIGHT',
      nowMonoMs: 11_720,
      nowWallMs: wallBase + 11_720,
    }).state;
    const confirmB = reduceKioskState(stateB, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 11_800,
      nowWallMs: wallBase + 11_800,
    });
    stateB = reduceKioskState(confirmB.state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 11_820,
      nowWallMs: wallBase + 11_820,
    }).state;

    // Unrelated episode pb-2 replaces pb-1 while branch select for item-2 (actually say item-3) is in flight
    stateB = reduceKioskState(stateB, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      snapshot: makeSnapshot({
        revision: 2,
        playback: {
          playbackId: 'pb-2',
          itemId: 'item-3',
          assetSha256: SHA_C,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
      }),
      nowMonoMs: 11_850,
    }).state;

    const failReplaced = reduceKioskState(stateB, {
      type: 'SELECT_FAILED',
      surfaceEpoch: confirmB.state.surfaceEpoch,
      itemId: 'item-2',
      nowMonoMs: 11_900,
      nowWallMs: wallBase + 11_900,
    });
    expect(failReplaced.state.surface).toBe('playing');
    expect(failReplaced.state.endCard).toBeNull();
    expect(failReplaced.state.playback?.playbackId).toBe('pb-2');

    const laterTick = reduceKioskState(failReplaced.state, {
      type: 'TICK',
      nowMonoMs: 12_500,
      nowWallMs: wallBase + 12_500,
    });
    expect(laterTick.effects).toEqual([]);
  });

  it('preserves 1.5s OK barrier when next-episode snapshot arrives BEFORE TICK (and when wake-up arrives late at 14s)', () => {
    const wallBase = 1_764_759_600_000;

    // Case A: Snapshot for pb-2 arrives at t=12_050 BEFORE any TICK(12_000)
    let stateA = makeAttachedState(0);
    stateA = reduceKioskState(stateA, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 0,
      nowWallMs: wallBase,
    }).state;

    stateA = reduceKioskState(stateA, {
      type: 'KEY_DOWN',
      key: 'RIGHT',
      nowMonoMs: 11_000,
      nowWallMs: wallBase + 11_000,
    }).state;
    stateA = reduceKioskState(stateA, {
      type: 'KEY_UP',
      key: 'RIGHT',
      nowMonoMs: 11_050,
      nowWallMs: wallBase + 11_050,
    }).state;

    // Snapshot arrives ahead of TICK!
    stateA = reduceKioskState(stateA, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      snapshot: makeSnapshot({
        revision: 2,
        playback: {
          playbackId: 'pb-2',
          itemId: 'item-2',
          assetSha256: SHA_B,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
      }),
      nowMonoMs: 12_050,
      nowWallMs: wallBase + 12_050,
    }).state;
    expect(stateA.surface).toBe('playing');
    expect(stateA.okBarrierUntilMonoMs).toBe(13_550);

    // t=13_000 OK MUST still be swallowed!
    const res13 = reduceKioskState(stateA, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 13_000,
      nowWallMs: wallBase + 13_000,
    });
    expect(res13.state.playback?.playIntent).toBe('playing');
    expect(res13.effects.some((e) => e.type === 'SET_PLAY_INTENT')).toBe(false);

    // Case B: No TICK until wake-up OK arrives at t=14_000 (past 13_500)
    let stateB = makeAttachedState(0);
    stateB = reduceKioskState(stateB, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 0,
      nowWallMs: wallBase,
    }).state;

    const wakeRes = reduceKioskState(stateB, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 14_000,
      nowWallMs: wallBase + 14_000,
    });
    expect(wakeRes.state.surface).toBe('playing');
    expect(wakeRes.state.okBarrierUntilMonoMs).toBe(15_500);
    // Must emit AUTO_ADVANCE, MUST NOT pause pb-1 in the same turn
    expect(wakeRes.effects).toContainEqual({
      type: 'AUTO_ADVANCE',
      surfaceEpoch: wakeRes.state.surfaceEpoch,
      sourcePlaybackId: 'pb-1',
      nextItemId: 'item-2',
      reason: 'end_card_timeout',
    });
    expect(wakeRes.effects.some((e) => e.type === 'SET_PLAY_INTENT')).toBe(false);
  });

  it('ignores duplicate PLAYER_ENDED for same playbackId, cancels end_card on null playback, and blocks stale connections', () => {
    const wallBase = 1_764_759_600_000;
    let state = makeAttachedState(0, makeSnapshot(), 2);

    // Stale connectionSeq (1 < 2) cannot roll back state even with isAttachResponse or new epoch
    const staleAttach = reduceKioskState(state, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      isAttachResponse: true,
      snapshot: makeSnapshot({
        daemonEpoch: 'epoch-old',
        revision: 99,
        playback: {
          playbackId: 'pb-stale',
          itemId: 'item-3',
          assetSha256: SHA_C,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
      }),
      nowMonoMs: 100,
    });
    expect(staleAttach.state.daemonEpoch).toBe('epoch-1');
    expect(staleAttach.state.playback?.playbackId).toBe('pb-1');

    // Open end_card for pb-1 and time out at 12s
    state = reduceKioskState(state, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 1_000,
      nowWallMs: wallBase + 1_000,
    }).state;
    state = reduceKioskState(state, {
      type: 'TICK',
      nowMonoMs: 13_000,
      nowWallMs: wallBase + 13_000,
    }).state;
    expect(state.surface).toBe('playing');

    // Duplicate PLAYER_ENDED('pb-1') while pb-1 is still in snapshot MUST NOT reopen end_card
    const dupEnd = reduceKioskState(state, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 13_200,
      nowWallMs: wallBase + 13_200,
    });
    expect(dupEnd.state.surface).toBe('playing');
    expect(dupEnd.state.endCard).toBeNull();
    expect(dupEnd.effects).toEqual([]);

    // Open end_card for pb-2, then receive playback: null -> cancels end_card & timer
    state = reduceKioskState(state, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 2,
      snapshot: makeSnapshot({
        revision: 2,
        playback: {
          playbackId: 'pb-2',
          itemId: 'item-2',
          assetSha256: SHA_B,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
      }),
      nowMonoMs: 14_000,
    }).state;
    state = reduceKioskState(state, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-2',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-3',
      nowMonoMs: 15_000,
      nowWallMs: wallBase + 15_000,
    }).state;
    expect(state.surface).toBe('end_card');

    state = reduceKioskState(state, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 2,
      snapshot: makeSnapshot({ revision: 3, playback: null }),
      nowMonoMs: 16_000,
    }).state;
    expect(state.surface).toBe('playing');
    expect(state.endCard).toBeNull();

    const laterTick = reduceKioskState(state, {
      type: 'TICK',
      nowMonoMs: 30_000,
      nowWallMs: wallBase + 30_000,
    });
    expect(laterTick.effects).toEqual([]);
  });

  it('records chosen branch role (not fixed left/right) when confirmed within 12s window', () => {
    const wallBase = 1_764_759_600_000;
    let state = makeAttachedState(0);
    state = reduceKioskState(state, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-1',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 0,
      nowWallMs: wallBase,
    }).state;

    // RIGHT -> counter; RIGHT again -> bridge
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'RIGHT',
      nowMonoMs: 10_500,
      nowWallMs: wallBase + 10_500,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'RIGHT',
      nowMonoMs: 10_550,
      nowWallMs: wallBase + 10_550,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'RIGHT',
      nowMonoMs: 11_000,
      nowWallMs: wallBase + 11_000,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'RIGHT',
      nowMonoMs: 11_050,
      nowWallMs: wallBase + 11_050,
    }).state;

    expect(state.endCard?.focusedRole).toBe('bridge');

    const res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 11_500,
      nowWallMs: wallBase + 11_500,
    });
    expect(res.state.surface).toBe('playing');
    expect(res.effects).toContainEqual({
      type: 'REQUEST_SELECT',
      surfaceEpoch: res.state.surfaceEpoch,
      daemonEpoch: 'epoch-1',
      revision: 1,
      itemId: 'item-3',
      startMode: 'fromStart',
      origin: 'user_app_key',
      chosenBranchRole: 'bridge',
    });

    const telemetry = collectTelemetry(res.effects);
    expect(telemetry).toHaveLength(1);
    expect(classifyTelemetryEvent(telemetry[0]!)).toBe('strong_intent');
  });

  it('prevents OK from pausing old playback while awaiting manual select snapshot, targets new playbackId once confirmed, and recovers on SELECT_FAILED', () => {
    const wallBase = 1_764_759_600_000;
    let state = makeAttachedState(0);

    // UP opens shelf focused on pinned continue_watching
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 1_000,
      nowWallMs: wallBase + 1_000,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'UP',
      nowMonoMs: 1_050,
      nowWallMs: wallBase + 1_050,
    }).state;
    expect(state.surface).toBe('shelf');
    expect(state.shelfFocusId).toBe(CONTINUE_WATCHING_FOCUS_ID);

    // DOWN -> item-1, DOWN -> item-2
    for (const t of [1_200, 1_400]) {
      state = reduceKioskState(state, {
        type: 'KEY_DOWN',
        key: 'DOWN',
        nowMonoMs: t,
        nowWallMs: wallBase + t,
      }).state;
      state = reduceKioskState(state, {
        type: 'KEY_UP',
        key: 'DOWN',
        nowMonoMs: t + 50,
        nowWallMs: wallBase + t + 50,
      }).state;
    }
    expect(state.shelfFocusId).toBe('item-2');

    // OK selects item-2 and enters pendingSelect
    let res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 1_600,
      nowWallMs: wallBase + 1_600,
    });
    state = res.state;
    const selectEpoch = state.surfaceEpoch;
    expect(state.surface).toBe('playing');
    expect(state.okBarrierUntilMonoMs).toBeNull();
    expect(state.pendingSelect?.itemId).toBe('item-2');
    expect(res.effects).toContainEqual({
      type: 'REQUEST_SELECT',
      surfaceEpoch: selectEpoch,
      daemonEpoch: 'epoch-1',
      revision: 1,
      itemId: 'item-2',
      startMode: 'resume',
      origin: 'user_app_key',
    });

    // While OK is still held across transition, both repeat:true AND repeat:false are blocked by requireKeyUpBeforeAccept
    expect(
      reduceKioskState(state, {
        type: 'KEY_DOWN',
        key: 'OK',
        repeat: true,
        nowMonoMs: 1_650,
        nowWallMs: wallBase + 1_650,
      }).effects,
    ).toEqual([]);
    expect(
      reduceKioskState(state, {
        type: 'KEY_DOWN',
        key: 'OK',
        repeat: false,
        nowMonoMs: 1_660,
        nowWallMs: wallBase + 1_660,
      }).effects,
    ).toEqual([]);

    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 1_700,
      nowWallMs: wallBase + 1_700,
    }).state;

    // Before pb-2 snapshot arrives, pressing OK MUST NOT pause the old pb-1
    res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 1_750,
      nowWallMs: wallBase + 1_750,
    });
    expect(res.effects.some((e) => e.type === 'SET_PLAY_INTENT')).toBe(false);
    expect(res.state.playback?.playbackId).toBe('pb-1');
    expect(res.state.playback?.playIntent).toBe('playing');
    state = reduceKioskState(res.state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 1_780,
      nowWallMs: wallBase + 1_780,
    }).state;

    // Test SELECT_FAILED restores shelf & focus, then re-select and confirm pb-2 snapshot
    const failedRes = reduceKioskState(state, {
      type: 'SELECT_FAILED',
      surfaceEpoch: selectEpoch,
      itemId: 'item-2',
      nowMonoMs: 1_800,
      nowWallMs: wallBase + 1_800,
    });
    expect(failedRes.state.surface).toBe('shelf');
    expect(failedRes.state.shelfFocusId).toBe('item-2');
    expect(failedRes.state.pendingSelect).toBeNull();

    // Re-select item-2 and confirm with pb-2 snapshot
    state = reduceKioskState(failedRes.state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 1_850,
      nowWallMs: wallBase + 1_850,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 1_880,
      nowWallMs: wallBase + 1_880,
    }).state;

    state = reduceKioskState(state, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      snapshot: makeSnapshot({
        revision: 2,
        playback: {
          playbackId: 'pb-2',
          itemId: 'item-2',
          assetSha256: SHA_B,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: true,
        },
      }),
      nowMonoMs: 1_900,
    }).state;
    expect(state.pendingSelect).toBeNull();

    // Immediately after new snapshot arrives, OK pauses pb-2 specifically
    res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 1_920,
      nowWallMs: wallBase + 1_920,
    });
    expect(res.state.playback?.playIntent).toBe('paused');
    expect(res.effects).toContainEqual({
      type: 'SET_PLAY_INTENT',
      surfaceEpoch: res.state.surfaceEpoch,
      playbackId: 'pb-2',
      playIntent: 'paused',
    });
  });

  it('ignores stale playbackId on PLAYER_ENDED and handles BACK short vs 5s long press', () => {
    const wallBase = 1_764_759_600_000;
    let state = makeAttachedState(0);

    // Stale playbackId must be ignored
    const staleEnd = reduceKioskState(state, {
      type: 'PLAYER_ENDED',
      playbackId: 'pb-old',
      branches: SAMPLE_BRANCHES,
      nextAutoItemId: 'item-2',
      nowMonoMs: 1_000,
      nowWallMs: wallBase + 1_000,
    });
    expect(staleEnd.state.surface).toBe('playing');
    expect(staleEnd.effects).toEqual([]);

    // Open shelf and press BACK (< 5s): commits only on KEY_UP
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 2_000,
      nowWallMs: wallBase + 2_000,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'UP',
      nowMonoMs: 2_050,
      nowWallMs: wallBase + 2_050,
    }).state;
    expect(state.surface).toBe('shelf');

    let res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'BACK',
      nowMonoMs: 2_200,
      nowWallMs: wallBase + 2_200,
    });
    state = res.state;
    expect(state.surface).toBe('shelf');

    res = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'BACK',
      nowMonoMs: 2_400,
      nowWallMs: wallBase + 2_400,
    });
    state = res.state;
    expect(state.surface).toBe('playing');

    // 5s BACK long press triggers restart once and swallows release
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'BACK',
      nowMonoMs: 5_000,
      nowWallMs: wallBase + 5_000,
    }).state;

    res = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'BACK',
      repeat: true,
      nowMonoMs: 7_000,
      nowWallMs: wallBase + 7_000,
    });
    expect(res.effects).toEqual([]);
    state = res.state;

    res = reduceKioskState(state, {
      type: 'TICK',
      nowMonoMs: 5_000 + BACK_LONG_PRESS_MS,
      nowWallMs: wallBase + 5_000 + BACK_LONG_PRESS_MS,
    });
    state = res.state;
    expect(res.effects).toContainEqual({
      type: 'REQUEST_KIOSK_RESTART',
      surfaceEpoch: state.surfaceEpoch,
      reason: 'back_long_press_5s',
    });

    const upRes = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'BACK',
      nowMonoMs: 10_500,
      nowWallMs: wallBase + 10_500,
    });
    expect(upRes.effects).toEqual([]);
  });

  it('guarantees Redline 1 through production reducer: 6 hours of auto_playout + synthetic_healthcheck yield 0 strong-intent credit', () => {
    const startWallMs = Date.parse('2026-12-03T18:00:00+08:00');
    const sixHoursMs = 6 * 60 * 60 * 1000;
    const episodeDurationMs = 30 * 60 * 1000;

    let state = makeAttachedState(0);
    const collectedTelemetry: TelemetryEventInput[] = [];
    let autoAdvanceCount = 0;
    let requestSelectCount = 0;
    let syntheticCheckCount = 0;
    let revision = 1;

    const recordEffects = (effects: readonly KioskEffect[]) => {
      for (const eff of effects) {
        if (eff.type === 'EMIT_TELEMETRY') collectedTelemetry.push(eff.event);
        if (eff.type === 'AUTO_ADVANCE') autoAdvanceCount += 1;
        if (eff.type === 'REQUEST_SELECT') requestSelectCount += 1;
        if (eff.type === 'SYNTHETIC_NAV_CHECK') syntheticCheckCount += 1;
      }
    };

    // Drive real production FSM across 6 simulated hours (12 episodes + periodic synthetic navigation)
    for (let t = 0; t < sixHoursMs; t += episodeDurationMs) {
      const wall = startWallMs + t;

      // Synthetic healthcheck navigation through real shelf -> select path (must not create real credit!)
      for (const ev of [
        { type: 'KEY_DOWN', key: 'UP', origin: 'synthetic_healthcheck', nowMonoMs: t + 100, nowWallMs: wall + 100 } as const,
        { type: 'KEY_UP', key: 'UP', origin: 'synthetic_healthcheck', nowMonoMs: t + 150, nowWallMs: wall + 150 } as const,
        { type: 'KEY_DOWN', key: 'DOWN', origin: 'synthetic_healthcheck', nowMonoMs: t + 200, nowWallMs: wall + 200 } as const,
        { type: 'KEY_UP', key: 'DOWN', origin: 'synthetic_healthcheck', nowMonoMs: t + 250, nowWallMs: wall + 250 } as const,
        { type: 'KEY_DOWN', key: 'OK', origin: 'synthetic_healthcheck', nowMonoMs: t + 300, nowWallMs: wall + 300 } as const,
        { type: 'KEY_UP', key: 'OK', origin: 'synthetic_healthcheck', nowMonoMs: t + 350, nowWallMs: wall + 350 } as const,
      ]) {
        const res = reduceKioskState(state, ev);
        state = res.state;
        recordEffects(res.effects);
      }

      // Episode ends naturally -> enters end_card
      const currentPb = state.playback!.playbackId;
      const endCardOpenedAt = t + episodeDurationMs - END_CARD_TIMEOUT_MS;
      const endRes = reduceKioskState(state, {
        type: 'PLAYER_ENDED',
        playbackId: currentPb,
        branches: SAMPLE_BRANCHES,
        nextAutoItemId: 'item-2',
        nowMonoMs: endCardOpenedAt,
        nowWallMs: startWallMs + endCardOpenedAt,
      });
      state = endRes.state;
      recordEffects(endRes.effects);

      // Synthetic branch probe while real end_card is open MUST NOT close end_card or cancel 12s AUTO_ADVANCE
      for (const ev of [
        {
          type: 'KEY_DOWN',
          key: 'RIGHT',
          origin: 'synthetic_healthcheck',
          nowMonoMs: endCardOpenedAt + 1_000,
          nowWallMs: startWallMs + endCardOpenedAt + 1_000,
        } as const,
        {
          type: 'KEY_UP',
          key: 'RIGHT',
          origin: 'synthetic_healthcheck',
          nowMonoMs: endCardOpenedAt + 1_050,
          nowWallMs: startWallMs + endCardOpenedAt + 1_050,
        } as const,
        {
          type: 'KEY_DOWN',
          key: 'OK',
          origin: 'synthetic_healthcheck',
          nowMonoMs: endCardOpenedAt + 1_100,
          nowWallMs: startWallMs + endCardOpenedAt + 1_100,
        } as const,
        {
          type: 'KEY_UP',
          key: 'OK',
          origin: 'synthetic_healthcheck',
          nowMonoMs: endCardOpenedAt + 1_150,
          nowWallMs: startWallMs + endCardOpenedAt + 1_150,
        } as const,
      ]) {
        const res = reduceKioskState(state, ev);
        state = res.state;
        recordEffects(res.effects);
      }
      expect(state.surface).toBe('end_card');

      const tickRes = reduceKioskState(state, {
        type: 'TICK',
        nowMonoMs: t + episodeDurationMs,
        nowWallMs: wall + episodeDurationMs,
      });
      state = tickRes.state;
      recordEffects(tickRes.effects);

      revision += 1;
      state = reduceKioskState(state, {
        type: 'APPLY_SNAPSHOT',
        connectionSeq: 1,
        snapshot: makeSnapshot({
          revision,
          playback: {
            playbackId: `pb-${revision}`,
            itemId: 'item-2',
            assetSha256: SHA_B,
            resumePositionMs: 0,
            playIntent: 'playing',
            manualOwnership: false,
          },
        }),
        nowMonoMs: t + episodeDurationMs + 50,
        nowWallMs: wall + episodeDurationMs + 50,
      }).state;
    }

    // Also include 6 hours of periodic 5s auto_playout checkpoints
    const checkpointEvents: TelemetryEventInput[] = [];
    for (let offset = 0; offset < sixHoursMs; offset += 5_000) {
      checkpointEvents.push({
        occurredAtMs: startWallMs + offset,
        kind: 'checkpoint',
        origin: 'auto_playout',
        itemId: 'item-1',
        topicKey: '河道讲古',
      });
    }

    const summary = summarizeHonestTelemetry([...collectedTelemetry, ...checkpointEvents]);
    expect(autoAdvanceCount).toBe(12);
    expect(syntheticCheckCount).toBe(24);
    expect(requestSelectCount).toBe(0);
    expect(summary.strongIntentEventCount).toBe(0);
    expect(summary.totalPreferenceCredit).toBe(0);
    expect(summary.distinctStrongIntentNights).toEqual([]);
  });

  it('enforces Redline 4 & subtopic dedup: 23:58 + 00:03 across different series in the same subtopic merge into 1 night credit', () => {
    const beforeMidnight = Date.parse('2026-12-03T23:58:00+08:00');
    const afterMidnight = Date.parse('2026-12-04T00:03:00+08:00');
    const beforeNoon = Date.parse('2026-12-04T11:59:59+08:00');
    const atNoon = Date.parse('2026-12-04T12:00:00+08:00');

    expect(computeNightId(beforeMidnight)).toBe('2026-12-03');
    expect(computeNightId(afterMidnight)).toBe('2026-12-03');
    expect(computeNightId(beforeNoon)).toBe('2026-12-03');
    expect(computeNightId(atNoon)).toBe('2026-12-04');

    // Leap year, non-leap year, and year-boundary rollbacks
    expect(computeNightId(Date.parse('2024-03-01T00:03:00+08:00'))).toBe('2024-02-29');
    expect(computeNightId(Date.parse('2026-03-01T00:03:00+08:00'))).toBe('2026-02-28');
    expect(computeNightId(Date.parse('2026-01-01T00:03:00+08:00'))).toBe('2025-12-31');

    // Drive production reducer selecting item-1 (series '河道讲古') and item-3 (series '生活造物')
    // mapped to the SAME subtopic across midnight in the same business night
    const telemetry: TelemetryEventInput[] = [];
    let state = makeAttachedState(0);

    // 23:58 select item-1 from shelf
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 100,
      nowWallMs: beforeMidnight,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'UP',
      nowMonoMs: 120,
      nowWallMs: beforeMidnight + 20,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'DOWN',
      nowMonoMs: 140,
      nowWallMs: beforeMidnight + 40,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'DOWN',
      nowMonoMs: 160,
      nowWallMs: beforeMidnight + 60,
    }).state;
    const sel1 = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 200,
      nowWallMs: beforeMidnight + 100,
    });
    state = sel1.state;
    telemetry.push(...collectTelemetry(sel1.effects));
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'OK',
      nowMonoMs: 220,
      nowWallMs: beforeMidnight + 120,
    }).state;

    // 00:03 open shelf and select item-3 (different series '生活造物', same subtopic 'subtopic-fluid')
    state = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 300_000,
      nowWallMs: afterMidnight,
    }).state;
    state = reduceKioskState(state, {
      type: 'KEY_UP',
      key: 'UP',
      nowMonoMs: 300_020,
      nowWallMs: afterMidnight + 20,
    }).state;
    for (const t of [300_040, 300_080]) {
      state = reduceKioskState(state, {
        type: 'KEY_DOWN',
        key: 'DOWN',
        nowMonoMs: t,
        nowWallMs: afterMidnight + (t - 300_000),
      }).state;
      state = reduceKioskState(state, {
        type: 'KEY_UP',
        key: 'DOWN',
        nowMonoMs: t + 20,
        nowWallMs: afterMidnight + (t + 20 - 300_000),
      }).state;
    }
    expect(state.shelfFocusId).toBe('item-3');
    const sel2 = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 300_120,
      nowWallMs: afterMidnight + 120,
    });
    telemetry.push(...collectTelemetry(sel2.effects));

    const subtopicByItem: Record<string, string> = {
      'item-1': 'subtopic-fluid',
      'item-3': 'subtopic-fluid',
    };
    const summary = summarizeHonestTelemetry(telemetry, {
      resolveTopicKey: (itemId) => subtopicByItem[itemId],
    });
    expect(summary.strongIntentEventCount).toBe(2);
    expect(summary.distinctStrongIntentNights).toEqual(['2026-12-03']);
    expect(summary.activeNightsByTopic['subtopic-fluid']).toEqual(['2026-12-03']);
    expect(summary.totalPreferenceCredit).toBe(1);

    // Events without topicKey or resolver are preserved without inflating credit per episode
    const unresolvedSummary = summarizeHonestTelemetry([
      { occurredAtMs: beforeMidnight, kind: 'select_item', origin: 'user_app_key', itemId: 'ep-x' },
      { occurredAtMs: afterMidnight, kind: 'select_item', origin: 'user_app_key', itemId: 'ep-y' },
    ]);
    expect(unresolvedSummary.totalPreferenceCredit).toBe(0);
    expect(unresolvedSummary.unresolvedStrongIntentEvents).toHaveLength(2);
  });
});
