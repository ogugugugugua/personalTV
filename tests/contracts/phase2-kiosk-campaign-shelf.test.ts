import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultAdminConfig,
  parseDaemonMessage,
  PROTOCOL_VERSION,
  serializeNdjsonMessage,
  type CatalogItemSnapshot,
  type ClientMessage,
  type DaemonMessage,
  type SnapshotCampaignShelf,
  type SnapshotPayload,
} from '@laodou/contracts';
import {
  CAMPAIGN_TONIGHT_FOCUS_ID,
  campaignEpisodeFocusId,
  createInitialKioskState,
  reduceKioskState,
} from '@laodou/domain';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';
import {
  buildShelfCards,
  formatShelfQuotaLabel,
  sliceVisibleCards,
} from '../../apps/tv-kiosk/src/renderer/app.js';

const TEST_BEARER_TOKEN = 'test-laodou-slice25-token';
const SHA_FAM = 'a'.repeat(64);
const SHA_EP1 = 'b'.repeat(64);
const SHA_EP2 = 'c'.repeat(64);
const SHA_EP3 = 'd'.repeat(64);

class NdjsonControlClient {
  private readonly socket: net.Socket;
  private buffer = '';
  private readonly queue: DaemonMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: DaemonMessage) => boolean;
    resolve: (msg: DaemonMessage) => void;
    reject: (err: Error) => void;
  }> = [];

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      while (true) {
        const nl = this.buffer.indexOf('\n');
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const parsed = parseDaemonMessage(line);
        if (!parsed.ok) {
          this.failAll(new Error(`Bad daemon frame: ${parsed.error}`));
          return;
        }
        const idx = this.waiters.findIndex((w) => w.predicate(parsed.value));
        if (idx !== -1) {
          const waiter = this.waiters.splice(idx, 1)[0]!;
          waiter.resolve(parsed.value);
        } else {
          this.queue.push(parsed.value);
        }
      }
    });
    socket.on('error', (err) => this.failAll(err));
    socket.on('close', () => this.failAll(new Error('Control socket closed')));
  }

  static connect(socketPath: string): Promise<NdjsonControlClient> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      sock.once('connect', () => resolve(new NdjsonControlClient(sock)));
      sock.once('error', reject);
    });
  }

  private failAll(err: Error): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  send(msg: ClientMessage): void {
    this.socket.write(serializeNdjsonMessage(msg), 'utf8');
  }

  waitFor(
    predicate: (msg: DaemonMessage) => boolean,
    timeoutMs = 3_000,
  ): Promise<DaemonMessage> {
    const existingIdx = this.queue.findIndex(predicate);
    if (existingIdx !== -1) {
      return Promise.resolve(this.queue.splice(existingIdx, 1)[0]!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error('Timed out waiting for daemon message'));
      }, timeoutMs);

      const wrappedResolve = (msg: DaemonMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiters.push({
        predicate,
        resolve: wrappedResolve,
        reject: wrappedReject,
      });
    });
  }

  async waitForSnapshot(predicate: (snapshot: SnapshotPayload) => boolean): Promise<SnapshotPayload> {
    const msg = await this.waitFor(
      (m) => m.type === 'snapshot' && predicate(m.snapshot),
    );
    if (msg.type !== 'snapshot') {
      throw new Error(`Expected snapshot, got ${msg.type}`);
    }
    return msg.snapshot;
  }

  close(): void {
    this.socket.destroy();
  }
}

async function adminJson(params: {
  baseUrl: string;
  pathname: string;
  method?: string;
  body?: unknown;
}): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(params.pathname, params.baseUrl);
    const bodyText = params.body !== undefined ? JSON.stringify(params.body) : undefined;
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: params.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${TEST_BEARER_TOKEN}`,
          ...(bodyText !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(bodyText),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(text) as Record<string, unknown>,
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

function makeCatalogItem(id: string, title: string, sha: string): CatalogItemSnapshot {
  return {
    itemId: id,
    sourceKey: 'local-auth',
    externalKey: id,
    title,
    series: null,
    seriesOrder: null,
    assetSha256: sha,
    bytes: 1_000_000,
    durationMs: 120_000,
    resumePositionMs: 0,
    readyState: 'ready',
  };
}

function makeSampleCampaignShelf(overrides?: Partial<SnapshotCampaignShelf>): SnapshotCampaignShelf {
  return {
    campaignId: 'camp_cable',
    revision: 1,
    title: '海底光缆',
    firstNightId: '2026-12-03',
    inCatchUpWindow: false,
    catchUpEndsNightId: '2026-12-12',
    shelfQuota: {
      familiarSlots: 3,
      bridgeSlots: 1,
      noveltySlots: 1,
      campaignSlots: 1,
    },
    tonightEpisode: {
      episodeNo: 2,
      itemId: 'ep-2',
      shortTitle: '断咗点揾',
      questionText: '海底光缆断咗点精确定位？',
      releaseNightId: '2026-12-04',
      status: 'available',
    },
    episodes: [
      {
        episodeNo: 1,
        itemId: 'ep-1',
        shortTitle: '点铺落去',
        questionText: '几千公里海底光缆点样放落海？',
        releaseNightId: '2026-12-03',
        status: 'available',
      },
      {
        episodeNo: 2,
        itemId: 'ep-2',
        shortTitle: '断咗点揾',
        questionText: '海底光缆断咗点精确定位？',
        releaseNightId: '2026-12-04',
        status: 'available',
      },
      {
        episodeNo: 3,
        itemId: 'ep-3',
        shortTitle: '点接返',
        questionText: '捞上水面后点接返两根光纤？',
        releaseNightId: '2026-12-05',
        status: 'upcoming',
      },
    ],
    ...overrides,
  };
}

describe('Phase 2 Slice 2.5 — TV Kiosk「今晚专题」直入卡与动态配额切换', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('never hijacks initial shelf focus away from continue_watching or regular items while showing campaign_tonight in the 3-card window', () => {
    const campaignShelf = makeSampleCampaignShelf();
    const catalog = [
      makeCatalogItem('fam-1', '粤剧选段 · 帝女花', SHA_FAM),
      makeCatalogItem('fam-2', '广府早茶手艺', SHA_FAM),
      makeCatalogItem('ep-1', '点铺落去', SHA_EP1),
      makeCatalogItem('ep-2', '断咗点揾', SHA_EP2),
      makeCatalogItem('ep-3', '点接返', SHA_EP3),
    ];

    // Case A: continueWatching present -> initial focus stays on continue_watching, campaign_tonight is 2nd card
    let stateA = createInitialKioskState();
    stateA = reduceKioskState(stateA, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      isAttachResponse: true,
      nowMonoMs: 100,
      snapshot: {
        protocolVersion: PROTOCOL_VERSION,
        daemonEpoch: 'ep-a',
        revision: 1,
        generatedAtMs: 1_000,
        catalog,
        continueWatching: {
          itemId: 'fam-1',
          title: '粤剧选段 · 帝女花',
          series: null,
          assetSha256: SHA_FAM,
          positionMs: 25_000,
          durationMs: 120_000,
          updatedAtMs: 900,
        },
        playback: {
          playbackId: 'pb-1',
          itemId: 'fam-1',
          assetSha256: SHA_FAM,
          resumePositionMs: 25_000,
          playIntent: 'playing',
          manualOwnership: false,
        },
        shelfQuota: campaignShelf.shelfQuota,
        campaignShelf,
      },
    }).state;

    stateA = reduceKioskState(stateA, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 200,
      nowWallMs: 2_000,
    }).state;

    expect(stateA.surface).toBe('shelf');
    expect(stateA.shelfFocusId).toBe('continue_watching');
    expect(formatShelfQuotaLabel(stateA)).toBe('3熟 + 1桥 + 1新 + 1专题');
    const cardsA = buildShelfCards(stateA);
    const visibleA = sliceVisibleCards(cardsA, stateA.shelfFocusId);
    expect(visibleA.map((c) => c.focusId)).toEqual([
      'continue_watching',
      CAMPAIGN_TONIGHT_FOCUS_ID,
      'fam-1',
    ]);

    // Case B: continueWatching = null -> initial focus lands on fam-1 (first regular item), NOT campaign_tonight,
    // yet campaign_tonight still appears on the very first 3-card screen!
    let stateB = createInitialKioskState();
    stateB = reduceKioskState(stateB, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      isAttachResponse: true,
      nowMonoMs: 100,
      snapshot: {
        protocolVersion: PROTOCOL_VERSION,
        daemonEpoch: 'ep-b',
        revision: 1,
        generatedAtMs: 1_000,
        catalog,
        continueWatching: null,
        playback: {
          playbackId: 'pb-1',
          itemId: 'fam-1',
          assetSha256: SHA_FAM,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
        shelfQuota: campaignShelf.shelfQuota,
        campaignShelf,
      },
    }).state;

    stateB = reduceKioskState(stateB, {
      type: 'KEY_DOWN',
      key: 'UP',
      nowMonoMs: 200,
      nowWallMs: 2_000,
    }).state;

    expect(stateB.shelfFocusId).toBe('fam-1');
    const visibleB = sliceVisibleCards(buildShelfCards(stateB), stateB.shelfFocusId);
    expect(visibleB.map((c) => c.focusId)).toEqual([
      CAMPAIGN_TONIGHT_FOCUS_ID,
      'fam-1',
      'fam-2',
    ]);
  });

  it('does not force-mutate an already-open shelf at 19:30 and handles 0s select vs unavailable/upcoming placeholders without episode substitution', () => {
    const night1Campaign = makeSampleCampaignShelf({
      tonightEpisode: {
        episodeNo: 1,
        itemId: 'ep-1',
        shortTitle: '点铺落去',
        questionText: '几千公里海底光缆点样放落海？',
        releaseNightId: '2026-12-03',
        status: 'available',
      },
      episodes: [
        {
          episodeNo: 1,
          itemId: 'ep-1',
          shortTitle: '点铺落去',
          questionText: '几千公里海底光缆点样放落海？',
          releaseNightId: '2026-12-03',
          status: 'available',
        },
        {
          episodeNo: 2,
          itemId: null,
          shortTitle: '断咗点揾',
          questionText: '海底光缆断咗点精确定位？',
          releaseNightId: '2026-12-04',
          status: 'unavailable',
        },
        {
          episodeNo: 3,
          itemId: 'ep-3',
          shortTitle: '点接返',
          questionText: '捞上水面后点接返两根光纤？',
          releaseNightId: '2026-12-05',
          status: 'upcoming',
        },
      ],
    });

    const night2Campaign = makeSampleCampaignShelf({
      tonightEpisode: {
        episodeNo: 2,
        itemId: null,
        shortTitle: '断咗点揾',
        questionText: '海底光缆断咗点精确定位？',
        releaseNightId: '2026-12-04',
        status: 'unavailable',
      },
      episodes: night1Campaign.episodes,
    });

    const catalog = [
      makeCatalogItem('fam-1', '粤剧选段', SHA_FAM),
      makeCatalogItem('ep-1', '点铺落去', SHA_EP1),
      makeCatalogItem('ep-3', '点接返', SHA_EP3),
    ];

    let state = createInitialKioskState();
    state = reduceKioskState(state, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      isAttachResponse: true,
      nowMonoMs: 100,
      snapshot: {
        protocolVersion: PROTOCOL_VERSION,
        daemonEpoch: 'ep-1930',
        revision: 1,
        generatedAtMs: 1_000,
        catalog,
        continueWatching: null,
        playback: {
          playbackId: 'pb-1',
          itemId: 'fam-1',
          assetSha256: SHA_FAM,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
        shelfQuota: night1Campaign.shelfQuota,
        campaignShelf: night1Campaign,
      },
    }).state;

    // Open shelf before 19:30 (night 1 active) and step UP onto campaign_tonight
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'UP', nowMonoMs: 200, nowWallMs: 2_000 }).state;
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'UP', nowMonoMs: 220, nowWallMs: 2_020 }).state;
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'UP', nowMonoMs: 300, nowWallMs: 2_100 }).state;
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'UP', nowMonoMs: 320, nowWallMs: 2_120 }).state;
    expect(state.shelfFocusId).toBe(CAMPAIGN_TONIGHT_FOCUS_ID);

    // 19:30 push arrives while shelf is open -> frozen view MUST NOT jolt!
    state = reduceKioskState(state, {
      type: 'APPLY_SNAPSHOT',
      connectionSeq: 1,
      nowMonoMs: 400,
      snapshot: {
        protocolVersion: PROTOCOL_VERSION,
        daemonEpoch: 'ep-1930',
        revision: 2,
        generatedAtMs: 2_200,
        catalog,
        continueWatching: null,
        playback: {
          playbackId: 'pb-1',
          itemId: 'fam-1',
          assetSha256: SHA_FAM,
          resumePositionMs: 0,
          playIntent: 'playing',
          manualOwnership: false,
        },
        shelfQuota: night2Campaign.shelfQuota,
        campaignShelf: night2Campaign,
      },
    }).state;

    expect(state.shelfFrozenCampaignShelf?.tonightEpisode.episodeNo).toBe(1);
    expect(state.campaignShelf?.tonightEpisode.episodeNo).toBe(2);

    // Close and reopen shelf -> now refreshes to Night 2 (ep 2 unavailable) and keeps focus on campaign_tonight!
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'BACK', nowMonoMs: 500, nowWallMs: 2_300 }).state;
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'BACK', nowMonoMs: 520, nowWallMs: 2_320 }).state;
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'UP', nowMonoMs: 600, nowWallMs: 2_400 }).state;
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'UP', nowMonoMs: 620, nowWallMs: 2_420 }).state;
    expect(state.surface).toBe('shelf');
    expect(state.shelfFrozenCampaignShelf?.tonightEpisode.episodeNo).toBe(2);
    expect(state.shelfFocusId).toBe(CAMPAIGN_TONIGHT_FOCUS_ID);

    // Pressing OK on unavailable tonight episode (ep 2) -> MUST NOT emit REQUEST_SELECT or substitute ep 3!
    const unavailableCard = buildShelfCards(state).find((c) => c.focusId === CAMPAIGN_TONIGHT_FOCUS_ID);
    expect(unavailableCard?.variant).toBe('unavailable');
    expect(unavailableCard?.tag).toContain('第 2 集');

    const okOnUnavailable = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 750,
      nowWallMs: 2_550,
    });
    state = okOnUnavailable.state;
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'OK', nowMonoMs: 770, nowWallMs: 2_570 }).state;
    expect(okOnUnavailable.effects.some((e) => e.type === 'REQUEST_SELECT')).toBe(false);
    expect(state.surface).toBe('shelf');
    expect(state.shelfNotice).toContain('第 2 集暂不可用');

    // Step down to ep 3 (upcoming) -> notice clears, pressing OK again emits zero REQUEST_SELECT
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'DOWN', nowMonoMs: 800, nowWallMs: 2_600 }).state; // fam-1
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'DOWN', nowMonoMs: 805, nowWallMs: 2_605 }).state;
    expect(state.shelfNotice).toBeNull();
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'DOWN', nowMonoMs: 820, nowWallMs: 2_620 }).state; // ep:1
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'DOWN', nowMonoMs: 825, nowWallMs: 2_625 }).state;
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'DOWN', nowMonoMs: 840, nowWallMs: 2_640 }).state; // ep:3
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'DOWN', nowMonoMs: 845, nowWallMs: 2_645 }).state;
    expect(state.shelfFocusId).toBe(campaignEpisodeFocusId(3));
    const okOnUpcoming = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 860,
      nowWallMs: 2_660,
    });
    state = okOnUpcoming.state;
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'OK', nowMonoMs: 870, nowWallMs: 2_670 }).state;
    expect(okOnUpcoming.effects.some((e) => e.type === 'REQUEST_SELECT')).toBe(false);
    expect(state.shelfNotice).toContain('第 3 集将于 2026-12-05 19:30 上线');

    // Step back UP to past available ep 1 (`campaign_ep:1`) -> OK enters 0s directly!
    state = reduceKioskState(state, { type: 'KEY_DOWN', key: 'UP', nowMonoMs: 900, nowWallMs: 2_700 }).state;
    state = reduceKioskState(state, { type: 'KEY_UP', key: 'UP', nowMonoMs: 910, nowWallMs: 2_710 }).state;
    expect(state.shelfFocusId).toBe(campaignEpisodeFocusId(1));
    const okOnPastAvailable = reduceKioskState(state, {
      type: 'KEY_DOWN',
      key: 'OK',
      nowMonoMs: 950,
      nowWallMs: 2_750,
    });
    expect(okOnPastAvailable.state.surface).toBe('playing');
    expect(okOnPastAvailable.state.shelfNotice).toBeNull();
    expect(okOnPastAvailable.effects).toContainEqual(
      expect.objectContaining({
        type: 'REQUEST_SELECT',
        itemId: 'ep-1',
        startMode: 'resume',
      }),
    );
  });

  it('streams live campaignShelf, config toggle (3+1+1+1 vs 3+2+1+0), unavailable episode placeholder, and withdraw over real edge-daemon + control.sock', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'laodou-slice25-'));
    const mediaRoot = path.join(tmpDir, 'media');
    const objectsDir = path.join(mediaRoot, 'objects');
    fs.mkdirSync(objectsDir, { recursive: true });
    fs.writeFileSync(path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME), 'vol-slice25\n', 'utf8');

    for (const sha of [SHA_FAM, SHA_EP1, SHA_EP2, SHA_EP3]) {
      fs.writeFileSync(path.join(objectsDir, `${sha}.mp4`), Buffer.from(`fake-mp4-${sha.slice(0, 6)}`));
    }

    // Start at 2026-12-04 20:00:00 Asia/Shanghai (UTC+8 = 12:00 UTC)
    let fakeNowMs = Date.UTC(2026, 11, 4, 12, 0, 0);

    const runtime: EdgeDaemonRuntime = await startEdgeDaemon({
      dbPath: path.join(tmpDir, 'laodou.sqlite'),
      mediaRoot,
      controlSocketPath: path.join(tmpDir, 'control.sock'),
      adminSocketPath: path.join(tmpDir, 'admin.sock'),
      adminHttp: {
        host: '127.0.0.1',
        port: 0,
        auth: { bearerTokens: [TEST_BEARER_TOKEN] },
      },
      volumeOptions: { requireMountpoint: false, expectedVolumeId: 'vol-slice25' },
      nowMs: () => fakeNowMs,
    });

    const client = await NdjsonControlClient.connect(path.join(tmpDir, 'control.sock'));
    cleanups.push(async () => {
      client.close();
      await runtime.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    runtime.repository.upsertSource({
      sourceKey: 'local-auth',
      displayName: 'Authorized',
      licenseState: 'offline_authorized',
      permissionNote: 'CC-BY-4.0',
      createdAtMs: fakeNowMs,
    });
    runtime.repository.commitBatchItemsTransaction(
      [
        {
          itemId: 'fam-1',
          sourceKey: 'local-auth',
          externalKey: 'fam-1',
          title: '广府老字号茶楼',
          series: null,
          seriesOrder: null,
          assetSha256: SHA_FAM,
          bytes: 1_000,
          durationMs: 60_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'ep-1',
          sourceKey: 'local-auth',
          externalKey: 'ep-1',
          title: '海底光缆 第1集',
          series: '海底光缆',
          seriesOrder: 1,
          assetSha256: SHA_EP1,
          bytes: 1_000,
          durationMs: 60_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'ep-2',
          sourceKey: 'local-auth',
          externalKey: 'ep-2',
          title: '海底光缆 第2集',
          series: '海底光缆',
          seriesOrder: 2,
          assetSha256: SHA_EP2,
          bytes: 1_000,
          durationMs: 60_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'ep-3',
          sourceKey: 'local-auth',
          externalKey: 'ep-3',
          title: '海底光缆 第3集',
          series: '海底光缆',
          seriesOrder: 3,
          assetSha256: SHA_EP3,
          bytes: 1_000,
          durationMs: 60_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
      ],
      fakeNowMs,
    );
    runtime.playoutService.notifyCatalogUpdated();

    // Attach to control.sock and inspect baseline quota (3+2+1+0, campaignShelf=null)
    client.send({
      method: 'attach',
      requestId: 'req-attach-1',
      protocolVersion: PROTOCOL_VERSION,
    });
    const attachAck = await client.waitFor((m) => m.type === 'attach_ack');
    if (attachAck.type !== 'attach_ack') throw new Error('Expected attach_ack');
    expect(attachAck.snapshot.campaignShelf).toBeNull();
    expect(attachAck.snapshot.shelfQuota).toEqual({
      familiarSlots: 3,
      bridgeSlots: 2,
      noveltySlots: 1,
      campaignSlots: 0,
    });

    const baseUrl = runtime.adminHttpServer!.getAddress()!.baseUrl;

    // 1. Create & publish 3-episode campaign (firstNightId = 2026-12-03 -> tonight on 2026-12-04 20:00 is ep 2)
    const draftRes = await adminJson({
      baseUrl,
      pathname: '/api/admin/campaigns/drafts',
      method: 'POST',
      body: {
        campaignId: 'camp_subsea',
        title: '海底光缆专题周',
        firstNightId: '2026-12-03',
        episodes: [
          {
            episodeNo: 1,
            itemId: 'ep-1',
            expectedContentHash: SHA_EP1,
            shortTitle: '条线点铺落去',
            questionText: '海底条线点铺落去？',
            evidence: ['00:01-00:05 铺缆船放缆实景'],
          },
          {
            episodeNo: 2,
            itemId: 'ep-2',
            expectedContentHash: SHA_EP2,
            shortTitle: '断咗点揾',
            questionText: '条线断咗点揾到？',
            evidence: ['00:02-00:06 声纳探测仪定位'],
          },
          {
            episodeNo: 3,
            itemId: 'ep-3',
            expectedContentHash: SHA_EP3,
            shortTitle: '捞起之后点接返',
            questionText: '捞起之后点接返？',
            evidence: ['00:01-00:05 无尘室熔接光纤'],
          },
        ],
      },
    });
    expect(draftRes.status).toBe(201);

    const publishRes = await adminJson({
      baseUrl,
      pathname: '/api/admin/campaigns/camp_subsea/revisions/1/publish',
      method: 'POST',
      body: { expectedEditVersion: 1 },
    });
    expect(publishRes.status).toBe(200);

    const publishedPush = await client.waitForSnapshot(
      (s) => s.campaignShelf?.campaignId === 'camp_subsea',
    );
    expect(publishedPush.shelfQuota).toEqual({
      familiarSlots: 3,
      bridgeSlots: 1,
      noveltySlots: 1,
      campaignSlots: 1,
    });
    expect(publishedPush.campaignShelf?.tonightEpisode.episodeNo).toBe(2);
    expect(publishedPush.campaignShelf?.tonightEpisode.status).toBe('available');
    expect(publishedPush.campaignShelf?.episodes.map((e) => e.status)).toEqual([
      'available',
      'available',
      'upcoming',
    ]);

    // 2. Disable plugins.mini_series_shelf via Admin HTTP -> live snapshot drops campaignShelf & restores 3+2+1+0
    const nextCfg = createDefaultAdminConfig();
    nextCfg.plugins.mini_series_shelf.enabled = false;
    const disableRes = await adminJson({
      baseUrl,
      pathname: '/api/admin/config/publish',
      method: 'POST',
      body: { config: nextCfg, expectedRevision: 1 },
    });
    expect(disableRes.status).toBe(201);

    const disabledPush = await client.waitForSnapshot(
      (s) => s.revision > publishedPush.revision && s.campaignShelf === null,
    );
    expect(disabledPush.shelfQuota).toEqual({
      familiarSlots: 3,
      bridgeSlots: 2,
      noveltySlots: 1,
      campaignSlots: 0,
    });

    // 3. Rollback config back to rev 1 -> restores campaignShelf & 3+1+1+1
    const rollbackRes = await adminJson({
      baseUrl,
      pathname: '/api/admin/config/rollback',
      method: 'POST',
      body: { targetRevision: 1, expectedRevision: 2 },
    });
    expect(rollbackRes.status).toBe(201);

    const reenabledPush = await client.waitForSnapshot(
      (s) => s.revision > disabledPush.revision && s.campaignShelf !== null,
    );
    expect(reenabledPush.shelfQuota?.campaignSlots).toBe(1);

    // 4. Delete ep-2 item in SQLite (ON DELETE SET NULL) -> episode 2 stays at episodeNo 2 with status='unavailable'
    runtime.db.prepare('DELETE FROM items WHERE item_id = ?').run('ep-2');
    runtime.playoutService.notifyCatalogUpdated();

    const brokenPush = await client.waitForSnapshot(
      (s) => s.revision > reenabledPush.revision,
    );
    expect(brokenPush.campaignShelf?.tonightEpisode.episodeNo).toBe(2);
    expect(brokenPush.campaignShelf?.tonightEpisode.status).toBe('unavailable');
    expect(brokenPush.campaignShelf?.tonightEpisode.itemId).toBeNull();
    expect(brokenPush.campaignShelf?.episodes.map((e) => [e.episodeNo, e.status])).toEqual([
      [1, 'available'],
      [2, 'unavailable'],
      [3, 'upcoming'],
    ]);

    // 5. Advance night to 2026-12-05 20:00 and verify refreshScheduleIfChanged pushes night 3
    fakeNowMs = Date.UTC(2026, 11, 5, 12, 0, 0);
    expect(runtime.playoutService.refreshScheduleIfChanged()).toBe(true);
    const night3Push = await client.waitForSnapshot(
      (s) => s.revision > brokenPush.revision && s.campaignShelf?.tonightEpisode.episodeNo === 3,
    );
    expect(night3Push.campaignShelf?.episodes.map((e) => [e.episodeNo, e.status])).toEqual([
      [1, 'available'],
      [2, 'unavailable'],
      [3, 'available'],
    ]);

    // 6. Withdraw campaign -> live snapshot removes campaignShelf and restores 3+2+1+0
    const withdrawRes = await adminJson({
      baseUrl,
      pathname: '/api/admin/campaigns/camp_subsea/revisions/1/withdraw',
      method: 'POST',
      body: { expectedEditVersion: 2 },
    });
    expect(withdrawRes.status).toBe(200);

    const withdrawnPush = await client.waitForSnapshot(
      (s) => s.revision > night3Push.revision && s.campaignShelf === null,
    );
    expect(withdrawnPush.shelfQuota).toEqual({
      familiarSlots: 3,
      bridgeSlots: 2,
      noveltySlots: 1,
      campaignSlots: 0,
    });
  });
});
