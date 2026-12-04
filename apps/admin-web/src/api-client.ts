import type {
  AdminConfig,
  CampaignDraftInput,
  CampaignPreflightResult,
  CampaignRevisionRecord,
  CampaignState,
  ConfigDiffEntry,
  DeliveryRecord,
  DeliveryStatus,
  InboxRecord,
  InboxStatus,
  InboxSubmissionInput,
  InboxUpdateInput,
  NightId,
} from '@laodou/contracts';
import type { CampaignNightView, ShelfQuota } from '@laodou/domain';

export class AdminApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface AdminCatalogItem {
  itemId: string;
  sourceKey: string;
  externalKey: string;
  title: string;
  series: string | null;
  seriesOrder: number | null;
  assetSha256: string;
  bytes: number;
  durationMs: number;
  readyState: 'ready' | 'disabled';
}

export interface AdminConfigRevisionRecord {
  revision: number;
  config: AdminConfig;
  diffSummary: ConfigDiffEntry[];
  appliedAtMs: number;
  isActive: boolean;
  rollbackFromRevision: number | null;
}

export interface AdminCampaignScheduleEntry {
  campaign: CampaignRevisionRecord;
  view: CampaignNightView;
}

export interface AdminCampaignScheduleData {
  currentNightId: NightId;
  currentLocalMinutes: number;
  shelfQuota: ShelfQuota;
  activeCampaign: AdminCampaignScheduleEntry | null;
  publishedCampaigns: AdminCampaignScheduleEntry[];
}

export interface AdminStatusData {
  schemaVersion: number;
  daemonEpoch: string | null;
  nowMs: number;
  currentNightId: NightId;
  currentLocalMinutes: number;
  playableItemCount: number;
  lastSuccessfulPlayMs: number | null;
  activeConfigRevision: number;
  shelfQuota: ShelfQuota;
  activeCampaign: AdminCampaignScheduleEntry | null;
}

export interface AdminApiClientOptions {
  baseUrl?: string;
  getToken: () => string | null;
  fetchImpl?: typeof fetch;
}

interface ApiEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
}

export class AdminApiClient {
  private readonly baseUrl: string;
  private readonly getToken: () => string | null;
  private readonly fetchFn: typeof fetch;

  constructor(options: AdminApiClientOptions) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.getToken = options.getToken;
    this.fetchFn = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const token = this.getToken()?.trim() ?? '';
    const headers: Record<string, string> = {};
    if (token.length > 0) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    let envelope: ApiEnvelope<T> | null = null;
    try {
      envelope = (await res.json()) as ApiEnvelope<T>;
    } catch {
      envelope = null;
    }

    if (!res.ok || !envelope?.ok) {
      const errCode = envelope?.error?.code ?? `HTTP_${res.status}`;
      const errMsg = envelope?.error?.message ?? `Request failed with status ${res.status}`;
      throw new AdminApiError(res.status, errCode, errMsg, envelope?.error?.details);
    }

    return envelope.data as T;
  }

  getStatus(): Promise<AdminStatusData> {
    return this.request<AdminStatusData>('GET', '/api/admin/status');
  }

  async getCatalog(): Promise<AdminCatalogItem[]> {
    const data = await this.request<{ items: AdminCatalogItem[] }>('GET', '/api/admin/catalog');
    return data.items;
  }

  async listInbox(params?: { status?: InboxStatus; limit?: number }): Promise<InboxRecord[]> {
    const qs = new URLSearchParams();
    if (params?.status !== undefined) qs.set('status', params.status);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const data = await this.request<{ items: InboxRecord[] }>('GET', `/api/admin/inbox${suffix}`);
    return data.items;
  }

  submitInbox(
    input: InboxSubmissionInput,
  ): Promise<{ deduplicated: boolean; item: InboxRecord }> {
    return this.request<{ deduplicated: boolean; item: InboxRecord }>(
      'POST',
      '/api/admin/inbox',
      input,
    );
  }

  async updateInbox(submissionId: string, patch: InboxUpdateInput): Promise<InboxRecord> {
    const data = await this.request<{ item: InboxRecord }>(
      'PATCH',
      `/api/admin/inbox/${encodeURIComponent(submissionId)}`,
      patch,
    );
    return data.item;
  }

  getConfig(
    historyLimit = 20,
  ): Promise<{ active: AdminConfigRevisionRecord; history: AdminConfigRevisionRecord[] }> {
    return this.request<{ active: AdminConfigRevisionRecord; history: AdminConfigRevisionRecord[] }>(
      'GET',
      `/api/admin/config?historyLimit=${historyLimit}`,
    );
  }

  diffConfig(
    config: AdminConfig,
  ): Promise<{ baseRevision: number; diffSummary: ConfigDiffEntry[] }> {
    return this.request<{ baseRevision: number; diffSummary: ConfigDiffEntry[] }>(
      'POST',
      '/api/admin/config/diff',
      { config },
    );
  }

  async publishConfig(
    expectedRevision: number,
    config: AdminConfig,
  ): Promise<AdminConfigRevisionRecord> {
    const data = await this.request<{ revision: AdminConfigRevisionRecord }>(
      'POST',
      '/api/admin/config/publish',
      { expectedRevision, config },
    );
    return data.revision;
  }

  async rollbackConfig(
    expectedRevision: number,
    targetRevision: number,
  ): Promise<AdminConfigRevisionRecord> {
    const data = await this.request<{ revision: AdminConfigRevisionRecord }>(
      'POST',
      '/api/admin/config/rollback',
      { expectedRevision, targetRevision },
    );
    return data.revision;
  }

  async listCampaigns(state?: CampaignState): Promise<CampaignRevisionRecord[]> {
    const suffix = state !== undefined ? `?state=${encodeURIComponent(state)}` : '';
    const data = await this.request<{ campaigns: CampaignRevisionRecord[] }>(
      'GET',
      `/api/admin/campaigns${suffix}`,
    );
    return data.campaigns;
  }

  getCampaignSchedule(query?: {
    atMs?: number;
    nightId?: NightId;
    localMinutes?: number;
  }): Promise<AdminCampaignScheduleData> {
    const qs = new URLSearchParams();
    if (query?.atMs !== undefined) {
      qs.set('atMs', String(query.atMs));
    } else if (query?.nightId !== undefined && query?.localMinutes !== undefined) {
      qs.set('nightId', query.nightId);
      qs.set('localMinutes', String(query.localMinutes));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<AdminCampaignScheduleData>('GET', `/api/admin/campaigns/schedule${suffix}`);
  }

  async saveCampaignDraft(input: CampaignDraftInput): Promise<CampaignRevisionRecord> {
    const data = await this.request<{ campaign: CampaignRevisionRecord }>(
      'POST',
      '/api/admin/campaigns/drafts',
      input,
    );
    return data.campaign;
  }

  preflightCampaign(campaignId: string, revision: number): Promise<CampaignPreflightResult> {
    return this.request<CampaignPreflightResult>(
      'GET',
      `/api/admin/campaigns/${encodeURIComponent(campaignId)}/revisions/${revision}/preflight`,
    );
  }

  async publishCampaign(
    campaignId: string,
    revision: number,
    expectedEditVersion: number,
  ): Promise<CampaignRevisionRecord> {
    const data = await this.request<{ campaign: CampaignRevisionRecord }>(
      'POST',
      `/api/admin/campaigns/${encodeURIComponent(campaignId)}/revisions/${revision}/publish`,
      { expectedEditVersion },
    );
    return data.campaign;
  }

  async withdrawCampaign(
    campaignId: string,
    revision: number,
    expectedEditVersion: number,
  ): Promise<CampaignRevisionRecord> {
    const data = await this.request<{ campaign: CampaignRevisionRecord }>(
      'POST',
      `/api/admin/campaigns/${encodeURIComponent(campaignId)}/revisions/${revision}/withdraw`,
      { expectedEditVersion },
    );
    return data.campaign;
  }

  async listDeliveries(status?: DeliveryStatus): Promise<DeliveryRecord[]> {
    const suffix = status !== undefined ? `?status=${encodeURIComponent(status)}` : '';
    const data = await this.request<{ deliveries: DeliveryRecord[] }>(
      'GET',
      `/api/admin/deliveries${suffix}`,
    );
    return data.deliveries;
  }

  deleteDelivery(deliveryId: string): Promise<{ deleted: boolean; deliveryId: string }> {
    return this.request<{ deleted: boolean; deliveryId: string }>(
      'DELETE',
      `/api/admin/deliveries/${encodeURIComponent(deliveryId)}`,
    );
  }
}
