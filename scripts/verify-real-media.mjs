import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  startEdgeDaemon,
} from '../apps/edge-daemon/dist/index.js';
import { prepareMediaBatch } from '../tools/media/dist/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const AUTH_TOKEN = 'real-media-e2e-bearer-token-2026';
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const SOURCE_KEY = 'local-authorized';

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function httpRequest(params) {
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
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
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

async function uploadFileInChunks(baseUrl, deliveryId, filePath, testWrongOffset = false) {
  const total = fs.statSync(filePath).size;
  const fd = fs.openSync(filePath, 'r');
  try {
    let offset = 0;
    let firstChunk = true;
    while (offset < total) {
      const len = Math.min(CHUNK_SIZE_BYTES, total - offset);
      const buf = Buffer.allocUnsafe(len);
      let readTotal = 0;
      while (readTotal < len) {
        const n = fs.readSync(fd, buf, readTotal, len - readTotal, offset + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      const chunk = readTotal === len ? buf : buf.subarray(0, readTotal);

      if (testWrongOffset && !firstChunk && total - offset > 128) {
        const badStart = offset + 64;
        const badEnd = offset + chunk.byteLength - 1;
        const badRes = await httpRequest({
          url: `${baseUrl}/api/admin/deliveries/${deliveryId}/chunks`,
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${AUTH_TOKEN}`,
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${badStart}-${badEnd}/${total}`,
          },
          body: chunk.subarray(64),
        });
        assert.equal(badRes.status, 409, 'Expected 409 on wrong chunk offset');
        assert.equal(
          badRes.json?.error?.details?.expectedOffset,
          offset,
          'Expected expectedOffset to match exact flushed offset',
        );
      }

      const end = offset + chunk.byteLength - 1;
      const res = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/${deliveryId}/chunks`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${AUTH_TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${offset}-${end}/${total}`,
        },
        body: chunk,
      });
      assert.equal(res.status, 200, `Chunk upload failed at ${offset}-${end}: ${res.text}`);
      offset += chunk.byteLength;
      firstChunk = false;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function deriveMetaFromFilename(filename, idx) {
  const base = path.basename(filename, path.extname(filename));
  const match = /^(\d{8})_(\d{2})_(.+)$/.exec(base);
  if (match) {
    return {
      externalKey: `xinwen-${match[1]}-${match[2]}`,
      title: match[3].slice(0, 120),
    };
  }
  return {
    externalKey: `xinwen-clip-${idx + 1}`,
    title: base.slice(0, 120),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const reusePrepared = args.includes('--reuse-prepared');
  const dirArg = args.find((a) => !a.startsWith('--'));
  const inputDir = path.resolve(REPO_ROOT, dirArg ?? 'raw/xinwen-lianbo');

  if (!fs.existsSync(inputDir)) {
    throw new Error(`Input media directory does not exist: ${inputDir}`);
  }

  const rawFiles = fs
    .readdirSync(inputDir)
    .filter((name) => name.toLowerCase().endsWith('.mp4'))
    .sort()
    .map((name) => path.join(inputDir, name));

  if (rawFiles.length < 5) {
    throw new Error(`Expected >= 5 .mp4 files in ${inputDir}, found ${rawFiles.length}`);
  }

  const sandboxRoot = path.join(REPO_ROOT, '.tmp', 'real-media-e2e');
  const preparedDir = path.join(sandboxRoot, 'prepared');
  const runtimeRoot = path.join(sandboxRoot, 'runtime');
  const negDir = path.join(sandboxRoot, 'neg-probe');
  const batchId = 'xinwen-20261204';
  const batchOutDir = path.join(preparedDir, batchId);

  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  fs.rmSync(negDir, { recursive: true, force: true });

  // Phase A: Raw broadcast clip without --assume-sdr-color MUST be rejected cleanly
  console.log('[Phase A] Verifying unmodified raw clip without --assume-sdr-color is rejected...');
  await assert.rejects(
    () =>
      prepareMediaBatch({
        batchId: 'neg-raw-check',
        outDir: negDir,
        items: [
          {
            inputPath: rawFiles[0],
            sourceKey: SOURCE_KEY,
            externalKey: 'neg-raw-1',
            title: 'Raw Ambiguous Color Check',
          },
        ],
      }),
    /color_primaries|Missing color/i,
  );
  fs.rmSync(negDir, { recursive: true, force: true });

  // Phase B: Standardize all 5 real videos with production prepareMediaBatch
  let preparedResult;
  if (reusePrepared && fs.existsSync(path.join(batchOutDir, 'manifest.json'))) {
    console.log(`[Phase B] Reusing prepared batch at ${batchOutDir}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(batchOutDir, 'manifest.json'), 'utf8'));
    preparedResult = {
      batchDir: batchOutDir,
      manifestPath: path.join(batchOutDir, 'manifest.json'),
      manifest,
      itemReports: manifest.items.map((item) => ({
        externalKey: item.externalKey,
        title: item.title,
        sha256: item.sha256,
        bytes: item.bytes,
        durationMs: item.durationMs,
        integratedLufs: item.audio.integratedLufs,
        truePeakDbtp: item.audio.truePeakDbtp,
        lraLu: item.audio.lraLu,
        outputFilePath: path.join(batchOutDir, 'files', `${item.sha256}.mp4`),
      })),
    };
  } else {
    fs.rmSync(batchOutDir, { recursive: true, force: true });
    console.log(`[Phase B] Normalizing ${rawFiles.length} real MP4 files with prepareMediaBatch...`);
    const t0 = Date.now();
    preparedResult = await prepareMediaBatch({
      batchId,
      outDir: preparedDir,
      items: rawFiles.map((filePath, idx) => {
        const meta = deriveMetaFromFilename(filePath, idx);
        return {
          inputPath: filePath,
          sourceKey: SOURCE_KEY,
          externalKey: meta.externalKey,
          title: meta.title,
          series: '新闻联播',
          order: idx + 1,
          assumeSdrColor: 'bt709',
        };
      }),
    });
    console.log(`[Phase B] Normalized ${preparedResult.itemReports.length} files in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }

  for (const r of preparedResult.itemReports) {
    console.log(
      `  - ${r.externalKey} | ${(r.durationMs / 1000).toFixed(2)}s | ${(r.bytes / (1024 * 1024)).toFixed(2)} MiB | sha=${r.sha256.slice(0, 12)} | ${r.integratedLufs} LUFS | TP=${r.truePeakDbtp} dBTP | LRA=${r.lraLu} LU`,
    );
  }

  // Phase C: Start live edge-daemon and exercise raw rejection + Phase 1 BatchImporter + Phase 2.3 HTTP Delivery
  const mediaRoot = path.join(runtimeRoot, 'media');
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.writeFileSync(
    path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
    JSON.stringify({ volumeId: 'vol-real-e2e' }),
  );

  const runtime = await startEdgeDaemon({
    dbPath: path.join(runtimeRoot, 'laodou.sqlite'),
    mediaRoot,
    controlSocketPath: path.join(runtimeRoot, 'run/control.sock'),
    adminSocketPath: path.join(runtimeRoot, 'run/admin.sock'),
    adminHttp: {
      host: '127.0.0.1',
      port: 0,
      auth: { bearerTokens: [AUTH_TOKEN] },
    },
    daemonEpoch: 'epoch-real-e2e',
    volumeOptions: { requireMountpoint: false, expectedVolumeId: 'vol-real-e2e' },
    // Simulate a healthy 1 TiB N100 media volume at 20% capacity so host Mac SSD usage does not trigger 507
    getVolumeUsage: () => {
      const totalBytes = 1024 ** 4;
      const availableBytes = Math.floor(totalBytes * 0.8);
      return { totalBytes, availableBytes };
    },
    nowMs: () => Date.parse('2026-12-04T19:15:00+08:00'),
  });

  try {
    runtime.repository.upsertSource({
      sourceKey: SOURCE_KEY,
      displayName: 'Local Authorized Test Media',
      licenseState: 'offline_authorized',
      permissionNote: 'Local developer E2E verification media',
      createdAtMs: 1000,
    });

    const baseUrl = runtime.adminHttpServer.getAddress().baseUrl;
    const jsonHeaders = {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'Content-Type': 'application/json',
    };

    // Unauthenticated call fails closed
    const unauthStatus = await httpRequest({ url: `${baseUrl}/api/admin/status` });
    assert.equal(unauthStatus.status, 401);

    // Phase C1: Raw unmodified MP4 delivered over HTTP MUST fail pre-check & leave objects/ clean
    console.log('[Phase C1] Verifying DeliveryIngestor rejects unmodified raw MP4...');
    const raw0Path = rawFiles[0];
    const raw0Size = fs.statSync(raw0Path).size;
    const raw0Sha = await sha256File(raw0Path);
    const rawInit = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        delivery_id: 'dlv_raw_unmodified',
        source_key: SOURCE_KEY,
        source_url: 'https://example.local/raw-unmodified',
        canonical_work_id: 'work_raw_unmodified',
        license_state: 'offline_authorized',
        permission_note: 'Negative probe',
        file_size_bytes: raw0Size,
        sha256: raw0Sha,
        title: 'Raw Unmodified Probe',
      }),
    });
    assert.equal(rawInit.status, 201);
    await uploadFileInChunks(baseUrl, 'dlv_raw_unmodified', raw0Path, false);
    const rawCommit = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_raw_unmodified/commit`,
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    assert.equal(rawCommit.status, 400, `Expected 400 on raw unmodified MP4, got ${rawCommit.status}: ${rawCommit.text}`);
    assert.equal(fs.readdirSync(path.join(mediaRoot, 'objects')).length, 0);
    const delRaw = await httpRequest({
      url: `${baseUrl}/api/admin/deliveries/dlv_raw_unmodified`,
      method: 'DELETE',
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(delRaw.status, 200);

    // Phase C2: BatchImporter imports first 2 normalized items
    console.log('[Phase C2] Importing first 2 normalized clips via Phase 1 BatchImporter...');
    const p1BatchId = 'xinwen-batch-p1';
    const p1Dir = path.join(mediaRoot, 'incoming', p1BatchId);
    const p1FilesDir = path.join(p1Dir, 'files');
    fs.mkdirSync(p1FilesDir, { recursive: true });
    const firstTwo = preparedResult.manifest.items.slice(0, 2);
    for (const item of firstTwo) {
      fs.copyFileSync(
        path.join(preparedResult.batchDir, 'files', `${item.sha256}.mp4`),
        path.join(p1FilesDir, `${item.sha256}.mp4`),
      );
    }
    fs.writeFileSync(
      path.join(p1Dir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: preparedResult.manifest.manifestVersion,
        batchId: p1BatchId,
        profile: preparedResult.manifest.profile,
        items: firstTwo,
      }),
    );
    const batchRes = await runtime.batchImporter.importBatch(p1BatchId);
    assert.equal(batchRes.insertedCount, 2);

    // Phase C3: Resumable HTTP delivery for the remaining 3 normalized items + Inbox linkage
    console.log('[Phase C3] Delivering remaining 3 normalized clips via Slice 2.3 HTTP chunked DeliveryIngestor...');
    const deliveredItems = [];
    const remainingThree = preparedResult.itemReports.slice(2, 5);
    for (let i = 0; i < remainingThree.length; i += 1) {
      const report = remainingThree[i];
      const submissionId = `sub-xinwen-${i + 1}`;
      const deliveryId = `dlv_xinwen_${i + 1}`;

      const inboxRes = await httpRequest({
        url: `${baseUrl}/api/admin/inbox`,
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          submissionId,
          rawUrl: `https://example.local/xinwen/${report.externalKey}`,
          senderLabel: '儿子',
          userNote: `第 ${i + 1} 夜：${report.title}`,
          targetCampaignDraftId: 'camp_xinwen_20261204',
        }),
      });
      assert.equal(inboxRes.status, 201);

      const dlvInit = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries`,
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          delivery_id: deliveryId,
          source_key: SOURCE_KEY,
          source_url: `https://example.local/xinwen/${report.externalKey}`,
          canonical_work_id: report.externalKey,
          license_state: 'offline_authorized',
          permission_note: 'Normalized real test media',
          file_size_bytes: report.bytes,
          sha256: report.sha256,
          title: report.title,
          series: '新闻联播',
          series_order: i + 3,
          inbox_submission_id: submissionId,
        }),
      });
      assert.equal(dlvInit.status, 201);

      await uploadFileInChunks(baseUrl, deliveryId, report.outputFilePath, i === 0);

      const commitRes = await httpRequest({
        url: `${baseUrl}/api/admin/deliveries/${deliveryId}/commit`,
        method: 'POST',
        headers: jsonHeaders,
        body: '{}',
      });
      assert.equal(commitRes.status, 200, `Commit failed for ${deliveryId}: ${commitRes.text}`);
      const delivery = commitRes.json?.data?.delivery;
      assert.equal(delivery.status, 'committed');
      assert.ok(delivery.integratedLufs >= -17 && delivery.integratedLufs <= -15);
      assert.ok(delivery.truePeakDbtp <= -1.5);

      const inboxAfter = await httpRequest({
        url: `${baseUrl}/api/admin/inbox/${submissionId}`,
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      });
      assert.equal(inboxAfter.status, 200);
      assert.equal(inboxAfter.json?.data?.item?.status, 'verified');
      assert.equal(inboxAfter.json?.data?.item?.itemId, delivery.itemId);

      deliveredItems.push({ ...report, itemId: delivery.itemId });
    }

    // Phase D: Mini-Series Campaign Draft -> Preflight -> Publish -> Schedule Gate Check
    console.log('[Phase D] Running 3-episode campaign preflight, publish, and schedule verification...');
    const draftRes = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        campaignId: 'camp_xinwen_20261204',
        title: '新闻联播三夜专题',
        firstNightId: '2026-12-04',
        episodes: deliveredItems.map((item, idx) => ({
          episodeNo: idx + 1,
          itemId: item.itemId,
          expectedContentHash: item.sha256,
          shortTitle: `第 ${idx + 1} 夜：${item.title.slice(0, 20)}`,
          questionText: `第 ${idx + 1} 集关注边个重点？`,
          evidence: [`原片时长 ${(item.durationMs / 1000).toFixed(1)} 秒`, `响度 ${item.integratedLufs} LUFS`],
        })),
      }),
    });
    assert.equal(draftRes.status, 201);

    const preflightRes = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp_xinwen_20261204/revisions/1/preflight`,
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(preflightRes.status, 200);
    assert.equal(preflightRes.json?.data?.readyToPublish, true);

    const publishRes = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp_xinwen_20261204/revisions/1/publish`,
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ expectedEditVersion: 1 }),
    });
    assert.equal(publishRes.status, 200);

    // Pre-19:30 -> 3+2+1+0
    const sched1900 = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/schedule?atMs=${Date.parse('2026-12-04T19:00:00+08:00')}`,
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(sched1900.json?.data?.shelfQuota?.campaignSlots, 0);
    assert.equal(sched1900.json?.data?.activeCampaign, null);

    // 19:30 -> 3+1+1+1, Ep 1 available
    const sched1930 = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/schedule?atMs=${Date.parse('2026-12-04T19:30:00+08:00')}`,
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(sched1930.json?.data?.shelfQuota?.campaignSlots, 1);
    assert.equal(sched1930.json?.data?.activeCampaign?.view?.tonightEpisode?.episodeNo, 1);
    assert.equal(sched1930.json?.data?.activeCampaign?.view?.tonightEpisode?.status, 'available');

    // Post-midnight 00:30 -> remains business night 2026-12-04, Ep 1 still available
    const sched0030 = await httpRequest({
      url: `${baseUrl}/api/admin/campaigns/schedule?atMs=${Date.parse('2026-12-05T00:30:00+08:00')}`,
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(sched0030.json?.data?.currentNightId, '2026-12-04');
    assert.equal(sched0030.json?.data?.activeCampaign?.view?.tonightEpisode?.status, 'available');

    // Verify all 5 items appear in Admin catalog (without resumePositionMs) & PlayoutService snapshot
    const catalogRes = await httpRequest({
      url: `${baseUrl}/api/admin/catalog`,
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogRes.json?.data?.items?.length, 5);
    for (const item of catalogRes.json.data.items) {
      assert.equal('resumePositionMs' in item, false);
    }
    assert.equal(runtime.playoutService.getSnapshot().catalog.length, 5);

    console.log('REAL MEDIA E2E PASSED (5 real clips normalized, imported/delivered, and scheduled cleanly).');
  } finally {
    await runtime.close();
  }
}

main().catch((err) => {
  console.error('REAL MEDIA E2E FAILED:', err);
  process.exit(1);
});
