import { describe, expect, it } from 'vitest';
import {
  MAX_NDJSON_LINE_BYTES,
  parseClientMessage,
  parseDaemonMessage,
  parseMediaManifest,
  PROTOCOL_VERSION,
  serializeNdjsonMessage,
  shouldAcceptSnapshot,
  type CatalogItemSnapshot,
  type DaemonMessage,
  type SnapshotPayload,
} from './index.js';

const VALID_SHA256 = 'a'.repeat(64);
const utf8Encoder = new TextEncoder();

function makeSnapshot(overrides?: Partial<SnapshotPayload>): SnapshotPayload {
  return {
    protocolVersion: PROTOCOL_VERSION,
    daemonEpoch: 'epoch-1',
    revision: 1,
    generatedAtMs: 1_764_700_000_000,
    catalog: [
      {
        itemId: 'item-1',
        sourceKey: 'local-authorized',
        externalKey: 'waterways-s01e01',
        title: '河水点解会转弯',
        series: '河道讲古',
        seriesOrder: 10,
        assetSha256: VALID_SHA256,
        bytes: 398_742_016,
        durationMs: 1_428_200,
        resumePositionMs: 0,
        readyState: 'ready',
      },
    ],
    continueWatching: null,
    playback: {
      playbackId: 'pb-1',
      itemId: 'item-1',
      assetSha256: VALID_SHA256,
      resumePositionMs: 0,
      playIntent: 'playing',
      manualOwnership: false,
    },
    ...overrides,
  };
}

describe('contracts: NDJSON RPC protocol', () => {
  it('round-trips attach, select, and all 3 report observations', () => {
    const messages = [
      { method: 'attach', requestId: 'req-1', protocolVersion: 1 },
      {
        method: 'select',
        requestId: 'req-2',
        commandId: 'cmd-1',
        daemonEpoch: 'epoch-1',
        revision: 1,
        itemId: 'item-1',
        startMode: 'resume',
      },
      {
        method: 'report',
        requestId: 'req-3',
        playbackId: 'pb-1',
        seq: 1,
        observation: { kind: 'checkpoint', positionMs: 5000, playIntent: 'playing' },
      },
      {
        method: 'report',
        requestId: 'req-4',
        playbackId: 'pb-1',
        seq: 2,
        observation: { kind: 'ended', positionMs: 1_428_200 },
      },
      {
        method: 'report',
        requestId: 'req-5',
        playbackId: 'pb-1',
        seq: 3,
        observation: {
          kind: 'failed',
          positionMs: 1200,
          errorCode: 'MEDIA_DECODE_ERROR',
          errorMessage: 'Decoder stalled',
        },
      },
    ] as const;

    for (const msg of messages) {
      const line = serializeNdjsonMessage(msg);
      expect(line.endsWith('\n')).toBe(true);
      const parsed = parseClientMessage(line.slice(0, -1));
      expect(parsed).toEqual({ ok: true, value: msg });
    }
  });

  it('round-trips daemon acks, errors, and snapshot pushes', () => {
    const snapshot = makeSnapshot();
    const daemonMessages = [
      {
        type: 'attach_ack',
        requestId: 'req-1',
        ok: true,
        protocolVersion: 1,
        snapshot,
      },
      {
        type: 'select_ack',
        requestId: 'req-2',
        ok: true,
        commandId: 'cmd-1',
        playbackId: 'pb-2',
        daemonEpoch: 'epoch-1',
        revision: 2,
        deduplicated: false,
      },
      {
        type: 'report_ack',
        requestId: 'req-3',
        ok: true,
        accepted: true,
        stalePlayback: false,
        playbackId: 'pb-2',
        seq: 1,
      },
      {
        type: 'error',
        requestId: 'req-9',
        ok: false,
        error: { code: 'STALE_REVISION', message: 'Revision is stale' },
      },
      {
        type: 'snapshot',
        snapshot,
      },
    ] as const;

    for (const msg of daemonMessages) {
      const line = serializeNdjsonMessage(msg);
      const parsed = parseDaemonMessage(line.slice(0, -1));
      expect(parsed).toEqual({ ok: true, value: msg });
    }
  });

  it('rejects unknown RPC methods, extra fields, malformed SHA-256, and exact MAX_NDJSON_LINE_BYTES + 1', () => {
    expect(parseClientMessage(JSON.stringify({ method: 'delete', requestId: 'r1' })).ok).toBe(false);
    expect(
      parseClientMessage(
        JSON.stringify({
          method: 'attach',
          requestId: 'r1',
          protocolVersion: 1,
          extraField: true,
        }),
      ).ok,
    ).toBe(false);
    expect(parseClientMessage('{"method":"attach"}\n{"method":"attach"}').ok).toBe(false);

    // Build a schema-valid snapshot message of EXACTLY MAX_NDJSON_LINE_BYTES UTF-8 bytes
    const baseItem = makeSnapshot().catalog[0]!;
    const items: CatalogItemSnapshot[] = [];
    for (let i = 0; i < 2900; i += 1) {
      items.push({
        ...baseItem,
        itemId: `item-${String(i).padStart(4, '0')}`,
        externalKey: `ep-${String(i).padStart(4, '0')}`,
        title: 't'.repeat(120),
      });
    }
    const buildMsg = (catalogItems: CatalogItemSnapshot[]): DaemonMessage => ({
      type: 'snapshot',
      snapshot: makeSnapshot({ catalog: catalogItems }),
    });

    while (utf8Encoder.encode(JSON.stringify(buildMsg(items))).byteLength < MAX_NDJSON_LINE_BYTES - 150) {
      const idx = items.length;
      items.push({
        ...baseItem,
        itemId: `item-${String(idx).padStart(4, '0')}`,
        externalKey: `ep-${String(idx).padStart(4, '0')}`,
        title: 't'.repeat(120),
      });
    }
    while (utf8Encoder.encode(JSON.stringify(buildMsg(items))).byteLength > MAX_NDJSON_LINE_BYTES - 10) {
      items.pop();
    }
    // Fine-tune exact byte count using valid title lengths in [1, 199] across items
    let deficit = MAX_NDJSON_LINE_BYTES - utf8Encoder.encode(JSON.stringify(buildMsg(items))).byteLength;
    for (let i = items.length - 1; i >= 0 && deficit > 0; i -= 1) {
      const item = items[i]!;
      const room = 199 - item.title.length;
      if (room <= 0) continue;
      const add = Math.min(room, deficit);
      items[i] = { ...item, title: `${item.title}${'t'.repeat(add)}` };
      deficit -= add;
    }

    const exactMsg = buildMsg(items);
    const exactJson = JSON.stringify(exactMsg);
    expect(utf8Encoder.encode(exactJson).byteLength).toBe(MAX_NDJSON_LINE_BYTES);
    expect(parseDaemonMessage(exactJson).ok).toBe(true);
    expect(serializeNdjsonMessage(exactMsg).endsWith('\n')).toBe(true);

    // Adding 1 byte (still schema-valid title <= 200) MUST trigger frame size rejection
    const overItems = [...items];
    overItems[overItems.length - 1] = {
      ...items[items.length - 1]!,
      title: `${items[items.length - 1]!.title}x`,
    };
    const overMsg = buildMsg(overItems);
    const overJson = JSON.stringify(overMsg);
    expect(utf8Encoder.encode(overJson).byteLength).toBe(MAX_NDJSON_LINE_BYTES + 1);
    const overParsed = parseDaemonMessage(overJson);
    expect(overParsed.ok).toBe(false);
    if (!overParsed.ok) {
      expect(overParsed.error).toContain('MAX_NDJSON_LINE_BYTES');
    }
    expect(() => serializeNdjsonMessage(overMsg)).toThrow(/MAX_NDJSON_LINE_BYTES/);

    const badSnapshot = makeSnapshot({
      playback: {
        playbackId: 'pb-1',
        itemId: 'item-1',
        assetSha256: 'Z'.repeat(64),
        resumePositionMs: 0,
        playIntent: 'playing',
        manualOwnership: false,
      },
    });
    expect(parseDaemonMessage(JSON.stringify({ type: 'snapshot', snapshot: badSnapshot })).ok).toBe(false);
  });

  it('enforces strict snapshot ordering across connectionSeq, daemonEpoch, and revision', () => {
    const cursor = { connectionSeq: 2, daemonEpoch: 'epoch-1', revision: 5 };

    expect(
      shouldAcceptSnapshot(null, { connectionSeq: 1, daemonEpoch: 'epoch-1', revision: 0 }, { isAttachResponse: true }),
    ).toBe(true);

    // Same connectionSeq: monotonic revision only, no epoch swap, no attach rollback
    expect(shouldAcceptSnapshot(cursor, { connectionSeq: 2, daemonEpoch: 'epoch-1', revision: 5 })).toBe(false);
    expect(shouldAcceptSnapshot(cursor, { connectionSeq: 2, daemonEpoch: 'epoch-1', revision: 4 })).toBe(false);
    expect(shouldAcceptSnapshot(cursor, { connectionSeq: 2, daemonEpoch: 'epoch-1', revision: 6 })).toBe(true);
    expect(shouldAcceptSnapshot(cursor, { connectionSeq: 2, daemonEpoch: 'epoch-2', revision: 0 })).toBe(false);
    expect(
      shouldAcceptSnapshot(cursor, { connectionSeq: 2, daemonEpoch: 'epoch-1', revision: 2 }, { isAttachResponse: true }),
    ).toBe(false);

    // Stale connectionSeq (even with new epoch or isAttachResponse) MUST be rejected
    expect(shouldAcceptSnapshot(cursor, { connectionSeq: 1, daemonEpoch: 'epoch-2', revision: 99 })).toBe(false);
    expect(
      shouldAcceptSnapshot(cursor, { connectionSeq: 1, daemonEpoch: 'epoch-2', revision: 99 }, { isAttachResponse: true }),
    ).toBe(false);

    // Newer connectionSeq requires isAttachResponse and never rolls back same-epoch revision
    expect(shouldAcceptSnapshot(cursor, { connectionSeq: 3, daemonEpoch: 'epoch-1', revision: 6 })).toBe(false);
    expect(
      shouldAcceptSnapshot(cursor, { connectionSeq: 3, daemonEpoch: 'epoch-1', revision: 4 }, { isAttachResponse: true }),
    ).toBe(false);
    expect(
      shouldAcceptSnapshot(cursor, { connectionSeq: 3, daemonEpoch: 'epoch-1', revision: 5 }, { isAttachResponse: true }),
    ).toBe(true);
    expect(
      shouldAcceptSnapshot(cursor, { connectionSeq: 3, daemonEpoch: 'epoch-2', revision: 0 }, { isAttachResponse: true }),
    ).toBe(true);
  });
});

describe('contracts: media manifest validation', () => {
  const validManifest = {
    manifestVersion: 1,
    batchId: 'launch-01',
    profile: 'tv-sdr-v1',
    items: [
      {
        sourceKey: 'local-authorized',
        externalKey: 'waterways-s01e01',
        series: '河道讲古',
        title: '河水点解会转弯',
        order: 10,
        sha256: VALID_SHA256,
        bytes: 398_742_016,
        durationMs: 1_428_200,
        audio: {
          integratedLufs: -16.1,
          truePeakDbtp: -1.8,
          lraLu: 8.4,
        },
      },
    ],
  };

  it('accepts valid Phase 1 manifest', () => {
    const parsed = parseMediaManifest(validManifest);
    expect(parsed.ok).toBe(true);
  });

  it('rejects LUFS out of [-17, -15] and True Peak > -1.5 dBTP', () => {
    const tooLoud = structuredClone(validManifest);
    tooLoud.items[0]!.audio.integratedLufs = -14.9;
    expect(parseMediaManifest(tooLoud).ok).toBe(false);

    const tooQuiet = structuredClone(validManifest);
    tooQuiet.items[0]!.audio.integratedLufs = -17.1;
    expect(parseMediaManifest(tooQuiet).ok).toBe(false);

    const overPeak = structuredClone(validManifest);
    overPeak.items[0]!.audio.truePeakDbtp = -1.4;
    expect(parseMediaManifest(overPeak).ok).toBe(false);
  });

  it('rejects path-traversal batchId, duplicate keys, and arbitrary file paths or URLs', () => {
    expect(parseMediaManifest({ ...validManifest, batchId: '../escape' }).ok).toBe(false);
    expect(parseMediaManifest({ ...validManifest, items: [] }).ok).toBe(false);

    const withExtraUrl = {
      ...validManifest,
      items: [{ ...validManifest.items[0], filePath: '/etc/passwd' }],
    };
    expect(parseMediaManifest(withExtraUrl).ok).toBe(false);

    const withTitleUrl = {
      ...validManifest,
      items: [{ ...validManifest.items[0], title: 'https://example.com/video' }],
    };
    expect(parseMediaManifest(withTitleUrl).ok).toBe(false);

    const duplicateKey = {
      ...validManifest,
      items: [
        validManifest.items[0],
        { ...validManifest.items[0], sha256: 'b'.repeat(64) },
      ],
    };
    expect(parseMediaManifest(duplicateKey).ok).toBe(false);
  });
});
