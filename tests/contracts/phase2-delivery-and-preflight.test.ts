import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';
import { prepareMediaBatch } from '@laodou/prepare-media';

const execFileAsync = promisify(execFile);
const TEST_TOKEN = 'test-slice23-delivery-bearer-2026';

const REAL_XINWEN_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../raw/xinwen-lianbo',
);
const REAL_XINWEN_SAMPLE = fs.existsSync(REAL_XINWEN_DIR)
  ? fs
      .readdirSync(REAL_XINWEN_DIR)
      .filter((f) => f.toLowerCase().endsWith('.mp4'))
      .sort()
      .map((f) => path.join(REAL_XINWEN_DIR, f))[0]
  : undefined;

interface HttpCallResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  json: Record<string, unknown> | null;
}

function httpRequest(params: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<HttpCallResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(params.url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: params.method ?? 'GET',
        headers: params.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(bodyText) as Record<string, unknown>;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (params.body !== undefined) {
      req.write(params.body);
    }
    req.end();
  });
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function generateMp4Fixture(outPath: string, mode: 'compliant' | 'too-loud'): Promise<void> {
  const af =
    mode === 'compliant'
      ? 'aformat=sample_rates=48000:channel_layouts=stereo,loudnorm=I=-16:TP=-2:LRA=11'
      : 'aformat=sample_rates=48000:channel_layouts=stereo,volume=+20.5dB';

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30:duration=1.2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1.2',
      '-vf',
      'setsar=1,format=yuv420p',
      '-af',
      af,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'high',
      '-level:v',
      '4.1',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-colorspace',
      'bt709',
      '-c:a',
      'aac',
      '-profile:a',
      'aac_low',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      '-brand',
      'isom',
      outPath,
    ],
    { timeout: 30_000 },
  );
}

describe('Phase 2 Slice 2.3: Resumable External Media Delivery, Pre-Check & Campaign Preflight', () => {
  let fixtureDir = '';
  let compliantBuf = Buffer.alloc(0);
  let compliantSha = '';
  let loudBuf = Buffer.alloc(0);
  let loudSha = '';

  const tempDirs: string[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-p2-dlv-');
    tempDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    fixtureDir = fs.mkdtempSync('/tmp/ldtv-p2-dlv-fix-');
    const compliantPath = path.join(fixtureDir, 'compliant.mp4');
    const loudPath = path.join(fixtureDir, 'loud.mp4');
    await Promise.all([
      generateMp4Fixture(compliantPath, 'compliant'),
      generateMp4Fixture(loudPath, 'too-loud'),
    ]);
    compliantBuf = fs.readFileSync(compliantPath);
    compliantSha = sha256Buffer(compliantBuf);
    loudBuf = fs.readFileSync(loudPath);
    loudSha = sha256Buffer(loudBuf);
  });

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (fixtureDir) {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  async function bootTestDaemon(opts?: {
    maxVolumeUsedRatio?: number;
    usedRatioSimulated?: number;
    useHostStatfs?: boolean;
  }) {
    const dir = makeTempDir();
    const mediaRoot = path.join(dir, 'media');
    fs.mkdirSync(mediaRoot, { recursive: true });
    fs.writeFileSync(
      path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
      JSON.stringify({ volumeId: 'vol-p2-dlv' }),
    );

    const simulatedRatio = opts?.useHostStatfs === true ? undefined : (opts?.usedRatioSimulated ?? 0.25);

    const runtime = await startEdgeDaemon({
      dbPath: path.join(dir, 'laodou.sqlite'),
      mediaRoot,
      controlSocketPath: path.join(dir, 'run/control.sock'),
      adminSocketPath: path.join(dir, 'run/admin.sock'),
      adminHttp: {
        host: '127.0.0.1',
        port: 0,
        auth: { bearerTokens: [TEST_TOKEN] },
      },
      daemonEpoch: 'epoch-dlv-test',
      volumeOptions: { requireMountpoint: false, expectedVolumeId: 'vol-p2-dlv' },
      ...(opts?.maxVolumeUsedRatio !== undefined
        ? { maxVolumeUsedRatio: opts.maxVolumeUsedRatio }
        : {}),
      ...(simulatedRatio !== undefined
        ? {
            getVolumeUsage: () => {
              const total = 100 * 1024 * 1024;
              const used = Math.floor(total * simulatedRatio);
              return { totalBytes: total, availableBytes: total - used };
            },
          }
        : {}),
      nowMs: () => Date.parse('2026-12-03T16:00:00+08:00'),
    });
    runtimes.push(runtime);

    runtime.repository.upsertSource({
      sourceKey: 'creator-cc-by',
      displayName: 'Authorized Creator',
      licenseState: 'offline_authorized',
      permissionNote: 'CC-BY 4.0 offline granted',
      createdAtMs: 1000,
    });
    runtime.repository.upsertSource({
      sourceKey: 'pending-source',
      displayName: 'Pending Source',
      licenseState: 'pending_review',
      permissionNote: 'Not yet authorized',
      createdAtMs: 1000,
    });

    const baseUrl = runtime.adminHttpServer!.getAddress()!.baseUrl;
    return { dir, mediaRoot, runtime, baseUrl };
  }

  it('requires Bearer auth on Slice 2.3 routes, performs multi-chunk resumable delivery, FFmpeg/loudnorm check, atomic commit, and auto-links inbox', async () => {
    const { mediaRoot, runtime, baseUrl } = await bootTestDaemon();
    const jsonHeaders = {
      Authorization: `Bearer ${TEST_TOKEN}`,
      'Content-Type': 'application/json',
    };

    // Unauthenticated access to all Slice 2.3 endpoints MUST fail with 401
    for (const check of [
      { method: 'GET', path: '/api/admin/deliveries' },
      { method: 'POST', path: '/api/admin/deliveries', body: '{}' },
      { method: 'GET', path: '/api/admin/deliveries/dlv_1' },
      { method: 'PUT', path: '/api/admin/deliveries/dlv_1/chunks' },
      { method: 'POST', path: '/api/admin/deliveries/dlv_1/commit', body: '{}' },
      { method: 'GET', path: '/api/admin/campaigns/camp-1/revisions/1/preflight' },
    ]) {
      const unauth = await httpRequest({
        url: `${baseUrl}${check.path}`,
        method: check.method,
        ...(check.body ? { headers: { 'Content-Type': 'application/json' }, body: check.body } : {}),
      });
      expect(unauth.status).toBe(401);
    }

    // Create inbox submission to link upon delivery commit
    const subRes = await httpRequest({
      url: `${baseUrl}/api/admin/inbox`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        submissionId: 'sub-dlv-1',
        rawUrl: 'https://example.com/cable-ep1',
        senderLabel: '儿子',
        targetCampaignDraftId: 'camp_cable',
      }),
    });
    expect(subRes.status).toBe(201);

    const manifest = {
      delivery_id: 'dlv_20261203_cable_ep1',
      source_key: 'creator-cc-by',
      source_url: 'https://example.com/cable-ep1',
      canonical_work_id: 'work_cable_ep1',
      license_state: 'offline_authorized' as const,
      permission_note: 'CC-BY 4.0 creator export',
      file_size_bytes: compliantBuf.byteLength,
      sha256: compliantSha,
      title: '海底光缆点铺落去？',
      series: '海底工程',
      series_order: 1,
      primary_subtopic: '海洋工程',
      emotional_intensity: 'calm' as const,
      target_campaign_draft_id: 'camp_cable',
      inbox_submission_id: 'sub-dlv-1',
    };

    // Reject unknown or non-offline_authorized source
    const badSource = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ ...manifest, delivery_id: 'dlv_bad_src', source_key: 'pending-source' }),
    });
    expect(badSource.status).toBe(400);

    // Init delivery -> 201
    const init1 = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(manifest),
    });
    expect(init1.status).toBe(201);
    expect((init1.json?.data as { deduplicated: boolean }).deduplicated).toBe(false);

    // Idempotent retry -> 200 deduplicated: true
    const initRetry = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(manifest),
    });
    expect(initRetry.status).toBe(200);
    expect((initRetry.json?.data as { deduplicated: boolean }).deduplicated).toBe(true);

    // Conflicting manifest with same delivery_id -> 409
    const initConflict = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ ...manifest, title: 'Tampered Title' }),
    });
    expect(initConflict.status).toBe(409);

    // Split MP4 into 2 chunks and test wrong-offset resume rejection
    const mid = Math.floor(compliantBuf.byteLength / 2);
    const chunk1 = compliantBuf.subarray(0, mid);
    const chunk2 = compliantBuf.subarray(mid);

    // Reject commit before upload is complete
    const earlyCommit = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}/commit`,
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(earlyCommit.status).toBe(409);

    // Upload chunk 1
    const put1 = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}/chunks`,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes 0-${mid - 1}/${compliantBuf.byteLength}`,
      },
      body: chunk1,
    });
    expect(put1.status).toBe(200);
    expect((put1.json?.data as { delivery: { receivedBytes: number } }).delivery.receivedBytes).toBe(mid);

    // Query GET status for resumable offset after "disconnect"
    const statusMid = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}`,
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(statusMid.status).toBe(200);
    expect((statusMid.json?.data as { delivery: { receivedBytes: number } }).delivery.receivedBytes).toBe(mid);

    // Out-of-order / wrong offset chunk rejected with 409 + expectedOffset
    const wrongOffset = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}/chunks`,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${mid + 10}-${compliantBuf.byteLength - 1}/${compliantBuf.byteLength}`,
      },
      body: chunk2.subarray(10),
    });
    expect(wrongOffset.status).toBe(409);
    expect((wrongOffset.json?.error as { details: { expectedOffset: number } }).details.expectedOffset).toBe(mid);

    // Resume chunk 2 at exact expectedOffset
    const put2 = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}/chunks`,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${mid}-${compliantBuf.byteLength - 1}/${compliantBuf.byteLength}`,
      },
      body: chunk2,
    });
    expect(put2.status).toBe(200);
    expect((put2.json?.data as { delivery: { receivedBytes: number } }).delivery.receivedBytes).toBe(
      compliantBuf.byteLength,
    );

    // Commit runs SHA-256 + real ffprobe + real ffmpeg loudness check + atomic rename -> objects/ + SQLite
    const commitRes = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}/commit`,
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(commitRes.status).toBe(200);
    const committed = (
      commitRes.json?.data as {
        deduplicated: boolean;
        delivery: {
          status: string;
          itemId: string;
          durationMs: number;
          integratedLufs: number;
          truePeakDbtp: number;
        };
      }
    );
    expect(committed.deduplicated).toBe(false);
    expect(committed.delivery.status).toBe('committed');
    expect(committed.delivery.durationMs).toBeGreaterThan(900);
    expect(committed.delivery.integratedLufs).toBeGreaterThanOrEqual(-17);
    expect(committed.delivery.integratedLufs).toBeLessThanOrEqual(-15);
    expect(committed.delivery.truePeakDbtp).toBeLessThanOrEqual(-1.5);

    // Verified object exists in objects/<sha256>.mp4, item appears in catalog, inbox auto-linked
    expect(fs.existsSync(path.join(mediaRoot, 'objects', `${compliantSha}.mp4`))).toBe(true);
    const catalogRes = await httpRequest({
      url: `${baseUrl}/api/admin/catalog`,
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(catalogRes.status).toBe(200);
    const catalogItems = (catalogRes.json?.data as { items: Array<{ itemId: string; assetSha256: string }> }).items;
    expect(catalogItems).toHaveLength(1);
    expect(catalogItems[0]!.assetSha256).toBe(compliantSha);

    const linkedInbox = runtime.phase2Repository.getInboxItem('sub-dlv-1');
    expect(linkedInbox?.status).toBe('verified');
    expect(linkedInbox?.itemId).toBe(committed.delivery.itemId);

    // Re-commit is idempotent -> 200 deduplicated: true
    const commitAgain = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}/commit`,
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(commitAgain.status).toBe(200);
    expect((commitAgain.json?.data as { deduplicated: boolean }).deduplicated).toBe(true);

    // Deleting committed delivery refuses with 409
    const delCommitted = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/${manifest.delivery_id}`,
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(delCommitted.status).toBe(409);
  });

  it('rejects SHA-256 mismatch and excessive True Peak loudness without polluting objects/ or SQLite, and cleans up failed deliveries', async () => {
    const { mediaRoot, baseUrl } = await bootTestDaemon();
    const jsonHeaders = {
      Authorization: `Bearer ${TEST_TOKEN}`,
      'Content-Type': 'application/json',
    };

    // Case 1: SHA-256 mismatch
    const badShaRes = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        delivery_id: 'dlv_bad_sha',
        source_key: 'creator-cc-by',
        source_url: 'https://example.com/bad-sha',
        canonical_work_id: 'work_bad_sha',
        license_state: 'offline_authorized',
        permission_note: 'Test',
        file_size_bytes: compliantBuf.byteLength,
        sha256: '0'.repeat(64),
        title: 'Bad SHA',
      }),
    });
    expect(badShaRes.status).toBe(201);
    await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_bad_sha/chunks`,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes 0-${compliantBuf.byteLength - 1}/${compliantBuf.byteLength}`,
      },
      body: compliantBuf,
    });
    const badShaCommit = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_bad_sha/commit`,
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(badShaCommit.status).toBe(400);

    // Clean up failed delivery via DELETE
    const delBadSha = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_bad_sha`,
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(delBadSha.status).toBe(200);

    // Case 2: Excessive True Peak / loud audio (> -1.5 dBTP)
    const loudInit = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        delivery_id: 'dlv_too_loud',
        source_key: 'creator-cc-by',
        source_url: 'https://example.com/loud',
        canonical_work_id: 'work_too_loud',
        license_state: 'offline_authorized',
        permission_note: 'Test',
        file_size_bytes: loudBuf.byteLength,
        sha256: loudSha,
        title: 'Too Loud Clip',
      }),
    });
    expect(loudInit.status).toBe(201);
    await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_too_loud/chunks`,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes 0-${loudBuf.byteLength - 1}/${loudBuf.byteLength}`,
      },
      body: loudBuf,
    });
    const loudCommit = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_too_loud/commit`,
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(loudCommit.status).toBe(400);

    const loudMeta = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_too_loud`,
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect((loudMeta.json?.data as { delivery: { status: string } }).delivery.status).toBe('failed');

    // Zero leakage into objects/ or catalog
    expect(fs.readdirSync(path.join(mediaRoot, 'objects'))).toEqual([]);
    const cat = await httpRequest({
      url: `${baseUrl}/api/admin/catalog`,
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect((cat.json?.data as { items: unknown[] }).items).toEqual([]);
  });

  it('enforces the 85% media volume watermark guard with HTTP 507 (both simulated and real statfsSync)', async () => {
    const { baseUrl } = await bootTestDaemon({
      maxVolumeUsedRatio: 0.85,
      usedRatioSimulated: 0.8495,
    });

    const overCap = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        delivery_id: 'dlv_over_cap',
        source_key: 'creator-cc-by',
        source_url: 'https://example.com/big',
        canonical_work_id: 'work_big',
        license_state: 'offline_authorized',
        permission_note: 'Test',
        file_size_bytes: compliantBuf.byteLength,
        sha256: compliantSha,
        title: 'Over Capacity',
      }),
    });
    expect(overCap.status).toBe(507);

    // Also verify default fs.statfsSync path against a ceiling below live disk ratio
    const stat = fs.statfsSync('/tmp');
    const liveUsedRatio = (Number(stat.blocks) - Number(stat.bavail)) / Number(stat.blocks);
    const { baseUrl: hostBaseUrl } = await bootTestDaemon({
      useHostStatfs: true,
      maxVolumeUsedRatio: Math.max(0.01, liveUsedRatio - 0.01),
    });
    const hostOverCap = await httpRequest({
      url: `${hostBaseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        delivery_id: 'dlv_host_over_cap',
        source_key: 'creator-cc-by',
        source_url: 'https://example.com/big',
        canonical_work_id: 'work_big_host',
        license_state: 'offline_authorized',
        permission_note: 'Test',
        file_size_bytes: compliantBuf.byteLength,
        sha256: compliantSha,
        title: 'Host Over Capacity',
      }),
    });
    expect(hostOverCap.status).toBe(507);
  });

  it('evaluates campaign preflight readiness, hash mismatches, and window overlaps before publish', async () => {
    const { runtime, baseUrl } = await bootTestDaemon();
    const jsonHeaders = {
      Authorization: `Bearer ${TEST_TOKEN}`,
      'Content-Type': 'application/json',
    };

    // Seed 2 items directly + deliver 3rd item via DeliveryIngestor HTTP pipeline
    runtime.repository.commitBatchItemsTransaction(
      [
        {
          itemId: 'item-pre-1',
          sourceKey: 'creator-cc-by',
          externalKey: 'pre-1',
          title: 'Pre 1',
          series: '预检',
          seriesOrder: 1,
          assetSha256: 'a'.repeat(64),
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-pre-2',
          sourceKey: 'creator-cc-by',
          externalKey: 'pre-2',
          title: 'Pre 2',
          series: '预检',
          seriesOrder: 2,
          assetSha256: 'b'.repeat(64),
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-pub-1',
          sourceKey: 'creator-cc-by',
          externalKey: 'pub-1',
          title: 'Pub 1',
          series: '占档',
          seriesOrder: 1,
          assetSha256: 'c'.repeat(64),
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-pub-2',
          sourceKey: 'creator-cc-by',
          externalKey: 'pub-2',
          title: 'Pub 2',
          series: '占档',
          seriesOrder: 2,
          assetSha256: 'd'.repeat(64),
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-pub-3',
          sourceKey: 'creator-cc-by',
          externalKey: 'pub-3',
          title: 'Pub 3',
          series: '占档',
          seriesOrder: 3,
          assetSha256: 'e'.repeat(64),
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
      ],
      1000,
    );

    // Publish blocker campaign on 2026-12-03..2026-12-05
    const blocker = runtime.phase2Repository.saveCampaignDraft(
      {
        campaignId: 'camp-blocker',
        title: '在档专题',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'item-pub-1', expectedContentHash: 'c'.repeat(64), shortTitle: 'B1', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'item-pub-2', expectedContentHash: 'd'.repeat(64), shortTitle: 'B2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'item-pub-3', expectedContentHash: 'e'.repeat(64), shortTitle: 'B3', questionText: 'Q3', evidence: ['E3'] },
        ],
      },
      1500,
    );
    runtime.phase2Repository.publishCampaignRevision('camp-blocker', 1, blocker.editVersion, 1600);

    // Deliver ep-3 via HTTP
    await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        delivery_id: 'dlv_pre_3',
        source_key: 'creator-cc-by',
        source_url: 'https://example.com/pre-3',
        canonical_work_id: 'work_pre_3',
        license_state: 'offline_authorized',
        permission_note: 'Test',
        file_size_bytes: compliantBuf.byteLength,
        sha256: compliantSha,
        title: 'Pre 3 Delivered',
      }),
    });
    await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_pre_3/chunks`,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes 0-${compliantBuf.byteLength - 1}/${compliantBuf.byteLength}`,
      },
      body: compliantBuf,
    });
    const pre3Commit = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_pre_3/commit`,
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    const deliveredItemId = (pre3Commit.json?.data as { delivery: { itemId: string } }).delivery.itemId;

    // Create draft overlapping blocker (2026-12-05) AND with wrong hash on episode 3
    await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        campaignId: 'camp-check',
        title: '待预检专题',
        firstNightId: '2026-12-05',
        episodes: [
          { episodeNo: 1, itemId: 'item-pre-1', expectedContentHash: 'a'.repeat(64), shortTitle: 'P1', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'item-pre-2', expectedContentHash: 'b'.repeat(64), shortTitle: 'P2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: deliveredItemId, expectedContentHash: 'f'.repeat(64), shortTitle: 'P3', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });

    const preflightBad = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-check/revisions/1/preflight`,
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(preflightBad.status).toBe(200);
    const badData = preflightBad.json?.data as {
      readyToPublish: boolean;
      episodes: Array<{ episodeNo: number; ready: boolean }>;
      windowConflicts: Array<{ campaignId: string }>;
    };
    expect(badData.readyToPublish).toBe(false);
    expect(badData.episodes.find((e) => e.episodeNo === 3)?.ready).toBe(false);
    expect(badData.windowConflicts.map((c) => c.campaignId)).toEqual(['camp-blocker']);

    // Fix date to 2026-12-06 and use verified sha256 -> readyToPublish true -> publish succeeds
    await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        campaignId: 'camp-check',
        revision: 1,
        expectedEditVersion: 1,
        title: '待预检专题',
        firstNightId: '2026-12-06',
        episodes: [
          { episodeNo: 1, itemId: 'item-pre-1', expectedContentHash: 'a'.repeat(64), shortTitle: 'P1', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'item-pre-2', expectedContentHash: 'b'.repeat(64), shortTitle: 'P2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: deliveredItemId, expectedContentHash: compliantSha, shortTitle: 'P3', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });

    const preflightOk = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-check/revisions/1/preflight`,
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(preflightOk.status).toBe(200);
    expect((preflightOk.json?.data as { readyToPublish: boolean }).readyToPublish).toBe(true);

    const publishOk = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-check/revisions/1/publish`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ expectedEditVersion: 2 }),
    });
    expect(publishOk.status).toBe(200);
  });

  it.runIf(Boolean(REAL_XINWEN_SAMPLE))(
    'validates raw rejection and full prepare-media -> resumable HTTP delivery on a real 5s xinwen-lianbo clip',
    async () => {
      const { dir, mediaRoot, baseUrl } = await bootTestDaemon();
      const jsonHeaders = {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      };

      // Stream-copy a fast 5s anchor-speech slice preserving the exact real CCTV H.264/AAC bitstream & missing color tags
      const rawSlicePath = path.join(dir, 'raw-5s-slice.mp4');
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-v',
          'error',
          '-ss',
          '4',
          '-t',
          '5',
          '-i',
          REAL_XINWEN_SAMPLE!,
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          rawSlicePath,
        ],
        { timeout: 15_000 },
      );

      const rawSliceBuf = fs.readFileSync(rawSlicePath);
      const rawSliceSha = sha256Buffer(rawSliceBuf);

      // Unmodified raw broadcast clip MUST fail commit (missing BT.709 tags / raw loudness)
      const rawInit = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries`,
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          delivery_id: 'dlv_real_raw_2s',
          source_key: 'creator-cc-by',
          source_url: 'https://example.local/real-raw-2s',
          canonical_work_id: 'work_real_raw_2s',
          license_state: 'offline_authorized',
          permission_note: 'Local test media',
          file_size_bytes: rawSliceBuf.byteLength,
          sha256: rawSliceSha,
          title: 'Raw 2s Probe',
        }),
      });
      expect(rawInit.status).toBe(201);
      await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/dlv_real_raw_2s/chunks`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-${rawSliceBuf.byteLength - 1}/${rawSliceBuf.byteLength}`,
        },
        body: rawSliceBuf,
      });
      const rawCommit = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/dlv_real_raw_2s/commit`,
        method: 'POST',
        headers: jsonHeaders,
        body: '{}',
      });
      expect(rawCommit.status).toBe(400);
      expect(fs.readdirSync(path.join(mediaRoot, 'objects'))).toEqual([]);
      await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/dlv_real_raw_2s`,
        method: 'DELETE',
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });

      // Normalize the 2s real clip via prepareMediaBatch(assumeSdrColor: 'bt709')
      const preparedOutDir = path.join(dir, 'prepared');
      const prepRes = await prepareMediaBatch(
        {
          batchId: 'xinwen-2s-e2e',
          outDir: preparedOutDir,
          items: [
            {
              inputPath: rawSlicePath,
              sourceKey: 'creator-cc-by',
              externalKey: 'xinwen-2s-sample',
              title: '新闻联播实测样片',
              assumeSdrColor: 'bt709',
            },
          ],
        },
        { preset: 'veryfast' },
      );
      const report = prepRes.itemReports[0]!;
      const normBuf = fs.readFileSync(report.outputFilePath);
      const mid = Math.floor(normBuf.byteLength / 2);

      // Deliver normalized real clip in 2 resumable chunks over 127.0.0.1 Bearer HTTP
      const dlvInit = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries`,
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          delivery_id: 'dlv_real_norm_2s',
          source_key: 'creator-cc-by',
          source_url: 'https://example.local/real-norm-2s',
          canonical_work_id: 'xinwen-2s-sample',
          license_state: 'offline_authorized',
          permission_note: 'Local test media',
          file_size_bytes: normBuf.byteLength,
          sha256: report.sha256,
          title: report.title,
        }),
      });
      expect(dlvInit.status).toBe(201);

      const chunk1Res = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/dlv_real_norm_2s/chunks`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-${mid - 1}/${normBuf.byteLength}`,
        },
        body: normBuf.subarray(0, mid),
      });
      expect(chunk1Res.status).toBe(200);

      const chunk2Res = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/dlv_real_norm_2s/chunks`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${mid}-${normBuf.byteLength - 1}/${normBuf.byteLength}`,
        },
        body: normBuf.subarray(mid),
      });
      expect(chunk2Res.status).toBe(200);

      const normCommit = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/dlv_real_norm_2s/commit`,
        method: 'POST',
        headers: jsonHeaders,
        body: '{}',
      });
      expect(normCommit.status).toBe(200);
      const delivery = (
        normCommit.json?.data as {
          delivery: { status: string; integratedLufs: number; truePeakDbtp: number };
        }
      ).delivery;
      expect(delivery.status).toBe('committed');
      expect(delivery.integratedLufs).toBeGreaterThanOrEqual(-17);
      expect(delivery.integratedLufs).toBeLessThanOrEqual(-15);
      expect(delivery.truePeakDbtp).toBeLessThanOrEqual(-1.5);

      const catRes = await httpRequest({
        url: `${baseUrl}/api/admin/catalog`,
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      expect(catRes.status).toBe(200);
      expect(
        (catRes.json?.data as { items: Array<{ externalKey: string }> }).items.map(
          (i) => i.externalKey,
        ),
      ).toContain('xinwen-2s-sample');
    },
  );
});
