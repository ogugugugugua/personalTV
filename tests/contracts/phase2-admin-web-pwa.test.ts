import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdminApiClient,
  AdminApiError,
  evaluatePluginMatrix,
  formatDeliveryStatusLabel,
  formatInboxStatusLabel,
  formatMinutesHHMM,
  validateCampaignDraftInput,
} from '@laodou/admin-web';
import { createDefaultAdminConfig } from '@laodou/contracts';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ADMIN_WEB_DIST = path.join(REPO_ROOT, 'apps/admin-web/dist');
const TEST_TOKEN = 'test-slice24-admin-web-bearer-2026';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const SHA_3 = '3'.repeat(64);

function rawRequest(params: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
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
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Phase 2 Slice 2.4: Admin Web 3-Tab PWA & Same-Origin Static Hosting', () => {
  const tempDirs: string[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];

  async function bootWithAdminWeb() {
    const dir = fs.mkdtempSync('/tmp/ldtv-p2-web-');
    tempDirs.push(dir);
    const mediaRoot = path.join(dir, 'media');
    fs.mkdirSync(mediaRoot, { recursive: true });
    fs.writeFileSync(
      path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
      JSON.stringify({ volumeId: 'vol-p2-web' }),
    );

    const runtime = await startEdgeDaemon({
      dbPath: path.join(dir, 'laodou.sqlite'),
      mediaRoot,
      controlSocketPath: path.join(dir, 'run/control.sock'),
      adminSocketPath: path.join(dir, 'run/admin.sock'),
      adminHttp: {
        host: '127.0.0.1',
        port: 0,
        staticDir: ADMIN_WEB_DIST,
        auth: { bearerTokens: [TEST_TOKEN] },
      },
      daemonEpoch: 'epoch-web-test',
      volumeOptions: { requireMountpoint: false, expectedVolumeId: 'vol-p2-web' },
      nowMs: () => Date.parse('2026-12-04T19:30:00+08:00'),
    });
    runtimes.push(runtime);

    runtime.repository.upsertSource({
      sourceKey: 'local-authorized',
      displayName: 'Local Authorized',
      licenseState: 'offline_authorized',
      permissionNote: 'Public domain',
      createdAtMs: 1000,
    });
    runtime.repository.commitBatchItemsTransaction(
      [
        {
          itemId: 'item-w-1',
          sourceKey: 'local-authorized',
          externalKey: 'w-1',
          title: '海底光缆第一夜',
          series: '海底光缆',
          seriesOrder: 1,
          assetSha256: SHA_1,
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-w-2',
          sourceKey: 'local-authorized',
          externalKey: 'w-2',
          title: '海底光缆第二夜',
          series: '海底光缆',
          seriesOrder: 2,
          assetSha256: SHA_2,
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
        {
          itemId: 'item-w-3',
          sourceKey: 'local-authorized',
          externalKey: 'w-3',
          title: '海底光缆第三夜',
          series: '海底光缆',
          seriesOrder: 3,
          assetSha256: SHA_3,
          bytes: 4096,
          durationMs: 300_000,
          integratedLufs: -16.0,
          truePeakDbtp: -1.8,
        },
      ],
      1000,
    );
    runtime.playoutService.notifyCatalogUpdated();

    return { runtime, baseUrl: runtime.adminHttpServer!.getAddress()!.baseUrl };
  }

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('serves bundled 3-tab PWA shell with strict CSP, blocks traversal/bad Host/wrong methods, and keeps /api/admin/* Bearer-locked', async () => {
    const { baseUrl } = await bootWithAdminWeb();

    const assets: Array<{ path: string; contentType: string }> = [
      { path: '/', contentType: 'text/html' },
      { path: '/app.js', contentType: 'application/javascript' },
      { path: '/styles.css', contentType: 'text/css' },
      { path: '/manifest.webmanifest', contentType: 'application/manifest+json' },
      { path: '/icon.svg', contentType: 'image/svg+xml' },
    ];

    for (const asset of assets) {
      const res = await rawRequest({ url: `${baseUrl}${asset.path}` });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain(asset.contentType);
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.text).not.toContain(TEST_TOKEN);
    }

    const headRoot = await rawRequest({ url: `${baseUrl}/`, method: 'HEAD' });
    expect(headRoot.status).toBe(200);
    expect(headRoot.text).toBe('');

    const manifestRes = await rawRequest({ url: `${baseUrl}/manifest.webmanifest` });
    const manifestJson = JSON.parse(manifestRes.text) as { display: string; start_url: string };
    expect(manifestJson.display).toBe('standalone');
    expect(manifestJson.start_url).toBe('/');

    // Path traversal, missing static files, wrong HTTP method, and disallowed Host
    expect((await rawRequest({ url: `${baseUrl}/../package.json` })).status).toBe(404);
    expect((await rawRequest({ url: `${baseUrl}/%2e%2e/package.json` })).status).toBe(404);
    expect((await rawRequest({ url: `${baseUrl}/missing.js` })).status).toBe(404);
    expect((await rawRequest({ url: `${baseUrl}/`, method: 'POST' })).status).toBe(405);
    expect(
      (await rawRequest({ url: `${baseUrl}/`, headers: { Host: 'evil.example.com' } })).status,
    ).toBe(403);

    // API remains strictly gated by Bearer auth even when static shell is open
    const unauthApi = await rawRequest({ url: `${baseUrl}/api/admin/status` });
    expect(unauthApi.status).toBe(401);
  });

  it('exercises AdminApiClient and pure view-models end-to-end across all 3 Tabs against live daemon', async () => {
    const { baseUrl } = await bootWithAdminWeb();

    // Pure view-models & 3-state plugin matrix
    const defaultCfg = createDefaultAdminConfig();
    const matrix = evaluatePluginMatrix({
      ...defaultCfg,
      plugins: {
        ...defaultCfg.plugins,
        mini_series_post_episode_hook: { enabled: true },
        mini_series_soft_slot: { ...defaultCfg.plugins.mini_series_soft_slot, enabled: true },
      },
    });
    expect(matrix.find((r) => r.key === 'mini_series_shelf')?.effective).toBe(true);
    expect(matrix.find((r) => r.key === 'mini_series_post_episode_hook')?.effective).toBe(false);
    expect(matrix.find((r) => r.key === 'mini_series_post_episode_hook')?.reason).toContain('Phase 3');
    expect(matrix.find((r) => r.key === 'mini_series_soft_slot')?.reason).toContain('parent_consent_recorded=false');

    expect(formatInboxStatusLabel('verified')).toBe('已通过校验');
    expect(formatDeliveryStatusLabel('committed')).toBe('已入库');
    expect(formatMinutesHHMM(19 * 60 + 30)).toBe('19:30');
    expect(validateCampaignDraftInput({ campaignId: 'x', title: 't', firstNightId: '2026-12-04', episodes: [] }).ok).toBe(false);

    // Unauthenticated AdminApiClient fails cleanly with AdminApiError(401)
    let token: string | null = 'wrong-token';
    const client = new AdminApiClient({ baseUrl, getToken: () => token });
    await expect(client.getStatus()).rejects.toMatchObject({
      name: 'AdminApiError',
      status: 401,
    } satisfies Partial<AdminApiError>);

    // Authenticate with valid Bearer token and exercise all 3 Tabs
    token = TEST_TOKEN;
    const status = await client.getStatus();
    expect(status.playableItemCount).toBe(3);

    // Tab 1: Inbox
    const submitted = await client.submitInbox({
      submissionId: 'web-sub-1',
      rawUrl: 'https://example.com/cable-guide',
      senderLabel: '儿子',
      userNote: '爸爸晚上看看海底光缆',
      pinned: true,
    });
    expect(submitted.deduplicated).toBe(false);
    const inboxList = await client.listInbox();
    expect(inboxList).toHaveLength(1);
    const updatedInbox = await client.updateInbox('web-sub-1', {
      status: 'verified',
      itemId: 'item-w-1',
    });
    expect(updatedInbox.status).toBe('verified');

    // Tab 2: Catalog, Draft, Preflight, Publish, Schedule, Withdraw & Deliveries
    const catalog = await client.getCatalog();
    expect(catalog).toHaveLength(3);
    expect('resumePositionMs' in catalog[0]!).toBe(false);

    const draft = await client.saveCampaignDraft({
      campaignId: 'camp-web-1',
      title: '海底光缆三夜专题',
      firstNightId: '2026-12-04',
      episodes: [
        { episodeNo: 1, itemId: 'item-w-1', expectedContentHash: SHA_1, shortTitle: '点铺落去', questionText: 'Q1', evidence: ['E1'] },
        { episodeNo: 2, itemId: 'item-w-2', expectedContentHash: SHA_2, shortTitle: '断咗点揾', questionText: 'Q2', evidence: ['E2'] },
        { episodeNo: 3, itemId: 'item-w-3', expectedContentHash: SHA_3, shortTitle: '点接返', questionText: 'Q3', evidence: ['E3'] },
      ],
    });
    const preflight = await client.preflightCampaign(draft.campaignId, draft.revision);
    expect(preflight.readyToPublish).toBe(true);

    const published = await client.publishCampaign(draft.campaignId, draft.revision, draft.editVersion);
    expect(published.state).toBe('published');

    const schedule = await client.getCampaignSchedule();
    expect(schedule.shelfQuota.campaignSlots).toBe(1);
    expect(schedule.activeCampaign?.campaign.campaignId).toBe('camp-web-1');

    const withdrawn = await client.withdrawCampaign(
      published.campaignId,
      published.revision,
      published.editVersion,
    );
    expect(withdrawn.state).toBe('withdrawn');
    expect(await client.listDeliveries()).toEqual([]);

    // Tab 3: Config Diff, Publish, Rollback
    const cfgBefore = await client.getConfig();
    const modifiedCfg = {
      ...cfgBefore.active.config,
      review_policy: { ...cfgBefore.active.config.review_policy, mode: 'risk_tiered' as const },
    };
    const diff = await client.diffConfig(modifiedCfg);
    expect(diff.diffSummary).toEqual([
      { path: 'review_policy.mode', oldValue: 'beginner_all_review', newValue: 'risk_tiered' },
    ]);
    const rev2 = await client.publishConfig(cfgBefore.active.revision, modifiedCfg);
    expect(rev2.revision).toBe(2);

    const rev3 = await client.rollbackConfig(rev2.revision, 1);
    expect(rev3.revision).toBe(3);
    expect(rev3.rollbackFromRevision).toBe(1);
    expect(rev3.config.review_policy.mode).toBe('beginner_all_review');
  });
});
