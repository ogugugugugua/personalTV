import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultAdminConfig } from '@laodou/contracts';
import {
  AdminHttpServer,
  BINARY_SCHEMA_VERSION,
  EdgeRepository,
  MAX_ADMIN_JSON_BYTES,
  MEDIA_VOLUME_MARKER_FILENAME,
  openDatabase,
  Phase2Repository,
  resolveDefaultEdgeDaemonConfig,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const SHA_3 = '3'.repeat(64);
const SHA_4 = '4'.repeat(64);
const SHA_5 = '5'.repeat(64);
const SHA_6 = '6'.repeat(64);

const TEST_BEARER_TOKEN = 'test-laodou-admin-secret-2026';

interface HttpCallResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  json: Record<string, unknown> | null;
}

function rawHttpRequest(params: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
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

function seedCatalog(edgeRepo: EdgeRepository) {
  edgeRepo.upsertSource({
    sourceKey: 'local-authorized',
    displayName: 'Local Authorized',
    licenseState: 'offline_authorized',
    permissionNote: 'Public domain',
    createdAtMs: 1000,
  });
  edgeRepo.commitBatchItemsTransaction(
    [
      {
        itemId: 'ep-1',
        sourceKey: 'local-authorized',
        externalKey: 'ext-ep-1',
        title: '第一集',
        series: '老码头',
        seriesOrder: 1,
        assetSha256: SHA_1,
        bytes: 4096,
        durationMs: 300_000,
        integratedLufs: -16.0,
        truePeakDbtp: -1.8,
      },
      {
        itemId: 'ep-2',
        sourceKey: 'local-authorized',
        externalKey: 'ext-ep-2',
        title: '第二集',
        series: '老码头',
        seriesOrder: 2,
        assetSha256: SHA_2,
        bytes: 4096,
        durationMs: 300_000,
        integratedLufs: -16.0,
        truePeakDbtp: -1.8,
      },
      {
        itemId: 'ep-3',
        sourceKey: 'local-authorized',
        externalKey: 'ext-ep-3',
        title: '第三集',
        series: '老码头',
        seriesOrder: 3,
        assetSha256: SHA_3,
        bytes: 4096,
        durationMs: 300_000,
        integratedLufs: -16.0,
        truePeakDbtp: -1.8,
      },
      {
        itemId: 'ep-4',
        sourceKey: 'local-authorized',
        externalKey: 'ext-ep-4',
        title: '接档一',
        series: '古桥',
        seriesOrder: 1,
        assetSha256: SHA_4,
        bytes: 4096,
        durationMs: 300_000,
        integratedLufs: -16.0,
        truePeakDbtp: -1.8,
      },
      {
        itemId: 'ep-5',
        sourceKey: 'local-authorized',
        externalKey: 'ext-ep-5',
        title: '接档二',
        series: '古桥',
        seriesOrder: 2,
        assetSha256: SHA_5,
        bytes: 4096,
        durationMs: 300_000,
        integratedLufs: -16.0,
        truePeakDbtp: -1.8,
      },
      {
        itemId: 'ep-6',
        sourceKey: 'local-authorized',
        externalKey: 'ext-ep-6',
        title: '接档三',
        series: '古桥',
        seriesOrder: 3,
        assetSha256: SHA_6,
        bytes: 4096,
        durationMs: 300_000,
        integratedLufs: -16.0,
        truePeakDbtp: -1.8,
      },
    ],
    1000,
  );
}

describe('Phase 2 Slice 2.2: Loopback Admin HTTP API & Authentication', () => {
  const tempDirs: string[] = [];
  const servers: AdminHttpServer[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-p2-http-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (runtimes.length > 0) {
      await runtimes.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('refuses non-loopback bindings and missing auth credentials, and guards against unauthenticated access, spoofed Tailscale headers, and DNS rebinding', async () => {
    const dir = makeTempDir();
    const db = openDatabase(path.join(dir, 'laodou.sqlite'));
    const repo = new EdgeRepository(db);
    const p2Repo = new Phase2Repository(db);
    seedCatalog(repo);

    // Loopback + fail-closed constructor checks
    expect(
      () =>
        new AdminHttpServer({
          host: '0.0.0.0',
          port: 0,
          auth: { bearerTokens: [TEST_BEARER_TOKEN] },
          repository: repo,
          phase2Repository: p2Repo,
        }),
    ).toThrow(/loopback/i);
    expect(
      () =>
        new AdminHttpServer({
          host: '192.168.1.50',
          port: 0,
          auth: { bearerTokens: [TEST_BEARER_TOKEN] },
          repository: repo,
          phase2Repository: p2Repo,
        }),
    ).toThrow(/loopback/i);
    expect(
      () =>
        new AdminHttpServer({
          port: 0,
          auth: { bearerTokens: [] },
          repository: repo,
          phase2Repository: p2Repo,
        }),
    ).toThrow(/bearerTokens/i);
    expect(
      () =>
        new AdminHttpServer({
          port: 0,
          auth: { bearerTokens: ['   '] },
          repository: repo,
          phase2Repository: p2Repo,
        }),
    ).toThrow(/non-empty trimmed strings/i);
    expect(
      () =>
        new AdminHttpServer({
          port: 0,
          auth: { bearerTokens: [' abc '] },
          repository: repo,
          phase2Repository: p2Repo,
        }),
    ).toThrow(/non-empty trimmed strings/i);

    const server = new AdminHttpServer({
      host: '127.0.0.1',
      port: 0,
      auth: { bearerTokens: [TEST_BEARER_TOKEN] },
      repository: repo,
      phase2Repository: p2Repo,
      nowMs: () => Date.parse('2026-12-03T19:45:00+08:00'),
    });
    servers.push(server);
    const addr = await server.start();
    expect(addr.host).toBe('127.0.0.1');

    // Every endpoint rejects unauthenticated requests with 401 + WWW-Authenticate and mutates zero DB state
    const unauthChecks: Array<{ method: string; path: string; body?: string }> = [
      { method: 'GET', path: '/api/admin/status' },
      { method: 'GET', path: '/api/admin/catalog' },
      { method: 'GET', path: '/api/admin/inbox' },
      {
        method: 'POST',
        path: '/api/admin/inbox',
        body: JSON.stringify({
          submissionId: 'unauth-sub',
          rawUrl: 'https://example.com/blocked',
          senderLabel: 'attacker',
        }),
      },
      { method: 'GET', path: '/api/admin/config' },
      {
        method: 'POST',
        path: '/api/admin/config/publish',
        body: JSON.stringify({ expectedRevision: 1, config: createDefaultAdminConfig() }),
      },
      { method: 'GET', path: '/api/admin/campaigns' },
      { method: 'GET', path: '/api/admin/campaigns/schedule' },
      { method: 'POST', path: '/api/admin/campaigns/drafts', body: '{}' },
    ];

    for (const check of unauthChecks) {
      const res = await rawHttpRequest({
        url: `${addr.baseUrl}${check.path}`,
        method: check.method,
        headers: {
          ...(check.body ? { 'Content-Type': 'application/json' } : {}),
          // Spoofing Tailscale header when allowTailscaleIdentityHeader is false must still 401
          'Tailscale-User-Login': 'admin@tailnet.ts.net',
        },
        ...(check.body !== undefined ? { body: check.body } : {}),
      });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('Bearer');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
    }
    expect(p2Repo.getInboxItem('unauth-sub')).toBeNull();

    // Wrong bearer token / Basic auth / empty bearer -> 401
    for (const authVal of ['Bearer wrong-token', 'Bearer ', 'Basic YWRtaW46cGFzcw==']) {
      const badAuth = await rawHttpRequest({
        url: `${addr.baseUrl}/api/admin/status`,
        headers: { Authorization: authVal },
      });
      expect(badAuth.status).toBe(401);
    }

    // DNS rebinding Host header guard -> 403
    const evilHost = await rawHttpRequest({
      url: `${addr.baseUrl}/api/admin/status`,
      headers: {
        Host: 'evil.example.com',
        Authorization: `Bearer ${TEST_BEARER_TOKEN}`,
      },
    });
    expect(evilHost.status).toBe(403);

    // Valid Bearer test credential succeeds
    const authed = await rawHttpRequest({
      url: `${addr.baseUrl}/api/admin/status`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(authed.status).toBe(200);
    expect(authed.json?.ok).toBe(true);
    const data = authed.json?.data as Record<string, unknown>;
    expect(data.schemaVersion).toBe(BINARY_SCHEMA_VERSION);
    expect(data.currentNightId).toBe('2026-12-03');
    expect(data.currentLocalMinutes).toBe(19 * 60 + 45);
    expect(data.playableItemCount).toBe(6);

    // Separate server with allowedHosts confirms Tailscale identity header alone is NEVER trusted without Bearer
    const hostAllowServer = new AdminHttpServer({
      host: '127.0.0.1',
      port: 0,
      allowedHosts: ['laodou-tv.tailnet.ts.net'],
      auth: {
        bearerTokens: [TEST_BEARER_TOKEN],
      },
      repository: repo,
      phase2Repository: p2Repo,
    });
    servers.push(hostAllowServer);
    const hostAllowAddr = await hostAllowServer.start();

    const tsHeaderWithoutBearer = await rawHttpRequest({
      url: `${hostAllowAddr.baseUrl}/api/admin/status`,
      headers: {
        Host: 'laodou-tv.tailnet.ts.net',
        'Tailscale-User-Login': 'son@example.com',
      },
    });
    expect(tsHeaderWithoutBearer.status).toBe(401);

    const allowedHostWithBearer = await rawHttpRequest({
      url: `${hostAllowAddr.baseUrl}/api/admin/status`,
      headers: {
        Host: 'laodou-tv.tailnet.ts.net',
        'Tailscale-User-Login': 'son@example.com',
        Authorization: `Bearer ${TEST_BEARER_TOKEN}`,
      },
    });
    expect(allowedHostWithBearer.status).toBe(200);

    db.close();
  });

  it('exercises full Admin HTTP lifecycle via live startEdgeDaemon (inbox, config revisions/rollback, campaign scheduling, Scheme A, and input hardening)', async () => {
    const dir = makeTempDir();
    const mediaRoot = path.join(dir, 'media');
    fs.mkdirSync(mediaRoot, { recursive: true });
    fs.writeFileSync(
      path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
      JSON.stringify({ volumeId: 'vol-p2-http' }),
    );

    let fakeNowMs = Date.parse('2026-12-03T19:00:00+08:00');
    const runtime = await startEdgeDaemon({
      dbPath: path.join(dir, 'laodou.sqlite'),
      mediaRoot,
      controlSocketPath: path.join(dir, 'run/control.sock'),
      adminSocketPath: path.join(dir, 'run/admin.sock'),
      adminHttp: {
        host: '127.0.0.1',
        port: 0,
        auth: { bearerTokens: [TEST_BEARER_TOKEN] },
      },
      daemonEpoch: 'epoch-http-test',
      volumeOptions: { requireMountpoint: false, expectedVolumeId: 'vol-p2-http' },
      nowMs: () => fakeNowMs,
    });
    runtimes.push(runtime);
    seedCatalog(runtime.repository);
    runtime.playoutService.notifyCatalogUpdated();

    const baseUrl = runtime.adminHttpServer!.getAddress()!.baseUrl;
    const authHeaders = {
      Authorization: `Bearer ${TEST_BEARER_TOKEN}`,
      'Content-Type': 'application/json',
    };

    // Seed playback checkpoint on ep-1 so we can prove /api/admin/catalog omits watch receipts
    const snap = runtime.playoutService.getSnapshot();
    const sel = runtime.playoutService.handleSelect({
      commandId: 'cmd-seed-progress',
      daemonEpoch: snap.daemonEpoch,
      revision: snap.revision,
      itemId: 'ep-1',
      startMode: 'fromStart',
    });
    expect(sel.ok).toBe(true);
    if (sel.ok) {
      runtime.playoutService.handleReport({
        playbackId: sel.playbackId,
        observation: { kind: 'checkpoint', positionMs: 55_000, playIntent: 'playing' },
      });
    }

    const catalogRes = await rawHttpRequest({
      url: `${baseUrl}/api/admin/catalog`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(catalogRes.status).toBe(200);
    const catItems = (catalogRes.json?.data as { items: Array<Record<string, unknown>> }).items;
    expect(catItems).toHaveLength(6);
    for (const item of catItems) {
      expect('resumePositionMs' in item).toBe(false);
    }

    // 1. Inbox CRUD + idempotency + conflict + FK check + 404
    const createInbox = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        submissionId: 'http-sub-1',
        rawUrl: 'https://example.com/cable-ep1',
        senderLabel: '儿子',
        userNote: '今晚试试这套专题',
        pinned: true,
      }),
    });
    expect(createInbox.status).toBe(201);
    expect((createInbox.json?.data as { deduplicated: boolean }).deduplicated).toBe(false);

    const retryInbox = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        submissionId: 'http-sub-1',
        rawUrl: 'https://example.com/cable-ep1',
        senderLabel: '儿子',
        userNote: '今晚试试这套专题',
        pinned: true,
      }),
    });
    expect(retryInbox.status).toBe(200);
    expect((retryInbox.json?.data as { deduplicated: boolean }).deduplicated).toBe(true);

    const conflictInbox = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        submissionId: 'http-sub-1',
        rawUrl: 'https://example.com/tampered',
        senderLabel: '儿子',
      }),
    });
    expect(conflictInbox.status).toBe(409);

    const listInbox = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox?status=received`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(listInbox.status).toBe(200);
    expect((listInbox.json?.data as { items: unknown[] }).items).toHaveLength(1);

    const badLink = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox/http-sub-1`,
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ status: 'verified', itemId: 'non-existent-item' }),
    });
    expect(badLink.status).toBe(400);

    const okLink = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox/http-sub-1`,
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ status: 'verified', itemId: 'ep-1' }),
    });
    expect(okLink.status).toBe(200);
    expect((okLink.json?.data as { item: { status: string; itemId: string } }).item).toMatchObject({
      status: 'verified',
      itemId: 'ep-1',
    });

    const missingInbox = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox/does-not-exist`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(missingInbox.status).toBe(404);

    // 2. Config read -> diff preview -> publish -> conflict/validation -> rollback -> 404
    const cfgInitial = await rawHttpRequest({
      url: `${baseUrl}/api/admin/config`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(cfgInitial.status).toBe(200);
    const activeCfg = (cfgInitial.json?.data as { active: { revision: number; config: ReturnType<typeof createDefaultAdminConfig> } }).active;
    expect(activeCfg.revision).toBe(1);

    const modifiedCfg = {
      ...activeCfg.config,
      review_policy: { ...activeCfg.config.review_policy, mode: 'risk_tiered' as const },
      budget_guard: { ...activeCfg.config.budget_guard, monthly_api_cap_cny: 150 },
    };

    const diffPreview = await rawHttpRequest({
      url: `${baseUrl}/api/admin/config/diff`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ config: modifiedCfg }),
    });
    expect(diffPreview.status).toBe(200);
    expect((diffPreview.json?.data as { baseRevision: number; diffSummary: unknown[] }).baseRevision).toBe(1);
    expect((diffPreview.json?.data as { diffSummary: unknown[] }).diffSummary).toHaveLength(2);

    const cfgPublish = await rawHttpRequest({
      url: `${baseUrl}/api/admin/config/publish`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedRevision: 1, config: modifiedCfg }),
    });
    expect(cfgPublish.status).toBe(201);
    expect((cfgPublish.json?.data as { revision: { revision: number } }).revision.revision).toBe(2);

    const cfgStale = await rawHttpRequest({
      url: `${baseUrl}/api/admin/config/publish`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedRevision: 1, config: modifiedCfg }),
    });
    expect(cfgStale.status).toBe(409);

    const cfgBadScheme = await rawHttpRequest({
      url: `${baseUrl}/api/admin/config/publish`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        expectedRevision: 2,
        config: {
          ...modifiedCfg,
          privacy_and_telemetry: {
            ...modifiedCfg.privacy_and_telemetry,
            campaign_view_stats_scheme: 'scheme_b',
          },
        },
      }),
    });
    expect(cfgBadScheme.status).toBe(400);

    const cfgRollback = await rawHttpRequest({
      url: `${baseUrl}/api/admin/config/rollback`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedRevision: 2, targetRevision: 1 }),
    });
    expect(cfgRollback.status).toBe(201);
    expect(
      (cfgRollback.json?.data as { revision: { revision: number; rollbackFromRevision: number } }).revision,
    ).toMatchObject({ revision: 3, rollbackFromRevision: 1 });

    const cfgRollbackMissing = await rawHttpRequest({
      url: `${baseUrl}/api/admin/config/rollback`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedRevision: 3, targetRevision: 99 }),
    });
    expect(cfgRollbackMissing.status).toBe(404);

    // 3. Campaigns draft -> lock -> invalid date -> publish -> overlap -> schedule -> delete degradation -> withdraw
    const badDateRes = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: 'camp-bad-date',
        title: 'Bad Date',
        firstNightId: '2026-02-30',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: 'S1', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: 'S2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: 'S3', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });
    expect(badDateRes.status).toBe(400);

    const draft1Create = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: 'camp-1',
        title: '老码头三集初稿',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: '第一夜', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: '第二夜', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: '第三夜', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });
    expect(draft1Create.status).toBe(201);

    const draft1Update = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: 'camp-1',
        revision: 1,
        expectedEditVersion: 1,
        title: '老码头三夜定稿',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: '第一夜', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: '第二夜', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: '第三夜', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });
    expect(draft1Update.status).toBe(200);

    const staleDraft = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: 'camp-1',
        revision: 1,
        expectedEditVersion: 1,
        title: 'Stale',
        firstNightId: '2026-12-03',
        episodes: [
          { episodeNo: 1, itemId: 'ep-1', expectedContentHash: SHA_1, shortTitle: 'A', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-2', expectedContentHash: SHA_2, shortTitle: 'B', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-3', expectedContentHash: SHA_3, shortTitle: 'C', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });
    expect(staleDraft.status).toBe(409);

    const pub1 = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-1/revisions/1/publish`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedEditVersion: 2 }),
    });
    expect(pub1.status).toBe(200);

    // Overlap guard via HTTP -> 409
    await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: 'camp-overlap',
        title: '撞期专题',
        firstNightId: '2026-12-05',
        episodes: [
          { episodeNo: 1, itemId: 'ep-4', expectedContentHash: SHA_4, shortTitle: 'N1', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-5', expectedContentHash: SHA_5, shortTitle: 'N2', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-6', expectedContentHash: SHA_6, shortTitle: 'N3', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });
    const overlapPub = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-overlap/revisions/1/publish`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedEditVersion: 1 }),
    });
    expect(overlapPub.status).toBe(409);

    // Consecutive campaign starting 2026-12-06 (inside camp-1 catch-up) succeeds
    await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/drafts`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: 'camp-2',
        title: '古桥三夜专题',
        firstNightId: '2026-12-06',
        episodes: [
          { episodeNo: 1, itemId: 'ep-4', expectedContentHash: SHA_4, shortTitle: '古桥一', questionText: 'Q1', evidence: ['E1'] },
          { episodeNo: 2, itemId: 'ep-5', expectedContentHash: SHA_5, shortTitle: '古桥二', questionText: 'Q2', evidence: ['E2'] },
          { episodeNo: 3, itemId: 'ep-6', expectedContentHash: SHA_6, shortTitle: '古桥三', questionText: 'Q3', evidence: ['E3'] },
        ],
      }),
    });
    const pub2 = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-2/revisions/1/publish`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedEditVersion: 1 }),
    });
    expect(pub2.status).toBe(200);

    // Schedule at fakeNowMs = 19:00 on Day 1 -> 3+2+1+0, activeCampaign = null
    const schedPre = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/schedule`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(schedPre.status).toBe(200);
    expect((schedPre.json?.data as { shelfQuota: unknown; activeCampaign: unknown })).toEqual(
      expect.objectContaining({
        shelfQuota: { familiarSlots: 3, bridgeSlots: 2, noveltySlots: 1, campaignSlots: 0 },
        activeCampaign: null,
      }),
    );

    // Schedule at Day 1 19:30 -> 3+1+1+1, Ep 1 available
    const day1At1930 = Date.parse('2026-12-03T19:30:00+08:00');
    const sched1930 = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/schedule?atMs=${day1At1930}`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(sched1930.status).toBe(200);
    const s1930 = sched1930.json?.data as {
      shelfQuota: { campaignSlots: number };
      activeCampaign: { campaign: { campaignId: string }; view: { tonightEpisode: { episodeNo: number; status: string } } };
    };
    expect(s1930.shelfQuota.campaignSlots).toBe(1);
    expect(s1930.activeCampaign.campaign.campaignId).toBe('camp-1');
    expect(s1930.activeCampaign.view.tonightEpisode).toMatchObject({ episodeNo: 1, status: 'available' });

    // Schedule post-midnight 00:30 -> remains business night 2026-12-03 with Ep 1 active
    const day1AfterMidnight = Date.parse('2026-12-04T00:30:00+08:00');
    const schedMidnight = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/schedule?atMs=${day1AfterMidnight}`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(schedMidnight.status).toBe(200);
    const sMidnight = schedMidnight.json?.data as {
      currentNightId: string;
      activeCampaign: { view: { tonightEpisode: { episodeNo: number; status: string } } };
    };
    expect(sMidnight.currentNightId).toBe('2026-12-03');
    expect(sMidnight.activeCampaign.view.tonightEpisode).toMatchObject({ episodeNo: 1, status: 'available' });

    // Day 4 (2026-12-06 19:30): camp-2 primary beats camp-1 catch-up as activeCampaign
    const day4At1930 = Date.parse('2026-12-06T19:30:00+08:00');
    const schedDay4 = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/schedule?atMs=${day4At1930}`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(schedDay4.status).toBe(200);
    const sDay4 = schedDay4.json?.data as {
      activeCampaign: { campaign: { campaignId: string } };
      publishedCampaigns: Array<{ campaign: { campaignId: string }; view: { inCatchUpWindow: boolean } }>;
    };
    expect(sDay4.activeCampaign.campaign.campaignId).toBe('camp-2');
    expect(
      sDay4.publishedCampaigns.find((c) => c.campaign.campaignId === 'camp-1')?.view.inCatchUpWindow,
    ).toBe(true);

    // Deleting ep-2 marks camp-1 ep-2 'unavailable' without promoting ep-3
    runtime.db.prepare('DELETE FROM items WHERE item_id = ?').run('ep-2');
    const detailCamp1 = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-1/revisions/1?nightId=2026-12-04&localMinutes=1170`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(detailCamp1.status).toBe(200);
    const previewEps = (
      detailCamp1.json?.data as {
        schedulePreview: { episodes: Array<{ episodeNo: number; status: string }> };
      }
    ).schedulePreview.episodes;
    expect(previewEps.map((e) => ({ no: e.episodeNo, status: e.status }))).toEqual([
      { no: 1, status: 'available' },
      { no: 2, status: 'unavailable' },
      { no: 3, status: 'upcoming' },
    ]);

    // Withdraw camp-2 -> transitions withdrawn
    const withdraw2 = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns/camp-2/revisions/1/withdraw`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ expectedEditVersion: 2 }),
    });
    expect(withdraw2.status).toBe(200);
    expect((withdraw2.json?.data as { campaign: { state: string } }).campaign.state).toBe('withdrawn');

    // Scheme A check on campaigns list & status
    const campsList = await rawHttpRequest({
      url: `${baseUrl}/api/admin/campaigns?state=published`,
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(campsList.status).toBe(200);
    expect(campsList.bodyText).not.toMatch(/viewCount|clickCount|watchedSeconds|resumePositionMs/);

    // 4. HTTP input hardening (malformed JSON 400, wrong Content-Type 415, oversized 413, unsupported method 405)
    const badJson = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox`,
      method: 'POST',
      headers: authHeaders,
      body: '{not-valid-json',
    });
    expect(badJson.status).toBe(400);

    const wrongCt = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox`,
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}`, 'Content-Type': 'text/plain' },
      body: '{}',
    });
    expect(wrongCt.status).toBe(415);

    const tooBig = await rawHttpRequest({
      url: `${baseUrl}/api/admin/inbox`,
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        submissionId: 'too-big',
        rawUrl: 'https://example.com/' + 'a'.repeat(MAX_ADMIN_JSON_BYTES + 1024),
        senderLabel: '儿子',
      }),
    });
    expect(tooBig.status).toBe(413);

    const methodNotAllowed = await rawHttpRequest({
      url: `${baseUrl}/api/admin/status`,
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
    });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.allow).toBe('GET');
  });

  it('resolves LAODOU_ADMIN_HTTP_* environment variables fail-closed with Bearer-only requirement', () => {
    const prevPort = process.env.LAODOU_ADMIN_HTTP_PORT;
    const prevToken = process.env.LAODOU_ADMIN_TOKEN;
    try {
      process.env.LAODOU_ADMIN_HTTP_PORT = '19700';
      process.env.LAODOU_ADMIN_TOKEN = 'env-token-1, env-token-2';

      const cfg = resolveDefaultEdgeDaemonConfig();
      expect(cfg.adminHttp).toEqual({
        host: '127.0.0.1',
        port: 19700,
        auth: {
          bearerTokens: ['env-token-1', 'env-token-2'],
        },
      });

      // Missing LAODOU_ADMIN_TOKEN refuses to configure HTTP server
      delete process.env.LAODOU_ADMIN_TOKEN;
      expect(() => resolveDefaultEdgeDaemonConfig()).toThrow(/requires non-empty LAODOU_ADMIN_TOKEN/);
    } finally {
      if (prevPort === undefined) delete process.env.LAODOU_ADMIN_HTTP_PORT;
      else process.env.LAODOU_ADMIN_HTTP_PORT = prevPort;
      if (prevToken === undefined) delete process.env.LAODOU_ADMIN_TOKEN;
      else process.env.LAODOU_ADMIN_TOKEN = prevToken;
    }
  });
});
