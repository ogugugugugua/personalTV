import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  CampaignActionRequestSchema,
  CampaignStateSchema,
  ConfigDiffRequestSchema,
  ConfigPublishRequestSchema,
  ConfigRollbackRequestSchema,
  DeliveryStatusSchema,
  InboxStatusSchema,
  NightIdSchema,
  type CampaignDraftInput,
  type DeliveryManifestInput,
  type InboxSubmissionInput,
  type InboxUpdateInput,
} from '@laodou/contracts';
import {
  computeShanghaiNightClock,
  parseNightIdToEpochDay,
  type ShanghaiNightClock,
} from '@laodou/domain';
import { BINARY_SCHEMA_VERSION } from '../db/database.js';
import {
  computeConfigDiff,
  Phase2ConflictError,
  Phase2NotFoundError,
  Phase2Repository,
  Phase2ValidationError,
} from '../db/phase2-repository.js';
import type { EdgeRepository } from '../db/repository.js';
import {
  DeliveryCapacityError,
  DeliveryConflictError,
  DeliveryIngestor,
  DeliveryNotFoundError,
  DeliveryValidationError,
} from '../import/delivery-ingestor.js';
import { MediaVolumeError } from '../platform/volume-guard.js';
import type { PlayoutService } from '../playout/playout-service.js';

export const MAX_ADMIN_JSON_BYTES = 256 * 1024;

const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export interface AdminHttpAuthConfig {
  bearerTokens: readonly string[];
}

export interface AdminHttpServerOptions {
  host?: string;
  port: number;
  allowedHosts?: readonly string[];
  staticDir?: string;
  auth: AdminHttpAuthConfig;
  repository: EdgeRepository;
  phase2Repository: Phase2Repository;
  deliveryIngestor?: DeliveryIngestor;
  playoutService?: PlayoutService;
  nowMs?: () => number;
}

export interface AdminHttpServerAddress {
  host: string;
  port: number;
  baseUrl: string;
}

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly headers?: Record<string, string>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'HttpRequestError';
    this.statusCode = statusCode;
    this.code = code;
    if (headers !== undefined) {
      this.headers = headers;
    }
  }
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function parseRequestHostname(hostHeader: string | string[] | undefined): string | null {
  if (typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const inside = trimmed.slice(1, closeIdx);
    const after = trimmed.slice(closeIdx + 1);
    if (after && !/^:\d+$/.test(after)) return null;
    return inside.toLowerCase();
  }

  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    const portPart = trimmed.slice(firstColon + 1);
    if (!/^\d+$/.test(portPart)) return null;
    return trimmed.slice(0, firstColon).toLowerCase();
  }
  if (firstColon !== -1) {
    // Unbracketed IPv6 or malformed multi-colon host
    return trimmed.toLowerCase();
  }
  return trimmed.toLowerCase();
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function decodePathSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded) {
      throw new HttpRequestError(400, 'VALIDATION_ERROR', 'Path segment must not be empty');
    }
    return decoded;
  } catch (err) {
    if (err instanceof HttpRequestError) throw err;
    throw new HttpRequestError(400, 'VALIDATION_ERROR', 'Malformed URL path encoding');
  }
}

function parsePositiveIntStrict(raw: string, fieldName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new HttpRequestError(400, 'VALIDATION_ERROR', `Invalid positive integer for ${fieldName}`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new HttpRequestError(400, 'VALIDATION_ERROR', `Invalid positive integer for ${fieldName}`);
  }
  return num;
}

function parseByteContentRange(
  header: string | string[] | undefined,
): { start: number; end: number; total: number } {
  if (typeof header !== 'string') {
    throw new HttpRequestError(
      400,
      'VALIDATION_ERROR',
      'Expected Content-Range header: bytes <start>-<end>/<total>',
    );
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match || !match[1] || !match[2] || !match[3]) {
    throw new HttpRequestError(
      400,
      'VALIDATION_ERROR',
      `Malformed Content-Range "${header}"; expected bytes <start>-<end>/<total>`,
    );
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) {
    throw new HttpRequestError(400, 'VALIDATION_ERROR', 'Content-Range byte offsets must be safe integers');
  }
  return { start, end, total };
}

function parseClockOverride(
  searchParams: URLSearchParams,
  fallbackNowMs: number,
): ShanghaiNightClock {
  const atMsRaw = searchParams.get('atMs');
  const nightIdRaw = searchParams.get('nightId');
  const localMinutesRaw = searchParams.get('localMinutes');

  if (atMsRaw !== null) {
    if (nightIdRaw !== null || localMinutesRaw !== null) {
      throw new HttpRequestError(
        400,
        'VALIDATION_ERROR',
        'Cannot combine atMs with nightId/localMinutes',
      );
    }
    if (!/^-?\d+$/.test(atMsRaw)) {
      throw new HttpRequestError(400, 'VALIDATION_ERROR', 'atMs must be a finite integer');
    }
    const atMs = Number(atMsRaw);
    if (!Number.isSafeInteger(atMs)) {
      throw new HttpRequestError(400, 'VALIDATION_ERROR', 'atMs must be a safe integer');
    }
    try {
      return computeShanghaiNightClock(atMs);
    } catch (err) {
      throw new HttpRequestError(
        400,
        'VALIDATION_ERROR',
        err instanceof Error ? err.message : 'Invalid atMs timestamp',
      );
    }
  }

  if (nightIdRaw !== null || localMinutesRaw !== null) {
    if (nightIdRaw === null || localMinutesRaw === null) {
      throw new HttpRequestError(
        400,
        'VALIDATION_ERROR',
        'Both nightId and localMinutes must be provided together',
      );
    }
    const nightParsed = NightIdSchema.safeParse(nightIdRaw);
    if (!nightParsed.success) {
      throw new HttpRequestError(400, 'VALIDATION_ERROR', 'nightId must match YYYY-MM-DD');
    }
    try {
      parseNightIdToEpochDay(nightParsed.data);
    } catch (err) {
      throw new HttpRequestError(
        400,
        'VALIDATION_ERROR',
        err instanceof Error ? err.message : 'Invalid calendar date for nightId',
      );
    }
    if (!/^\d+$/.test(localMinutesRaw)) {
      throw new HttpRequestError(400, 'VALIDATION_ERROR', 'localMinutes must be 0..1439');
    }
    const localMinutes = Number(localMinutesRaw);
    if (!Number.isInteger(localMinutes) || localMinutes < 0 || localMinutes >= 1440) {
      throw new HttpRequestError(400, 'VALIDATION_ERROR', 'localMinutes must be 0..1439');
    }
    return { nightId: nightParsed.data, localMinutes };
  }

  return computeShanghaiNightClock(fallbackNowMs);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const contentTypeRaw = req.headers['content-type'];
  if (typeof contentTypeRaw !== 'string') {
    throw new HttpRequestError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Content-Type must be application/json',
    );
  }
  const mime = contentTypeRaw.split(';', 1)[0]?.trim().toLowerCase();
  if (mime !== 'application/json') {
    throw new HttpRequestError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      `Unsupported Content-Type "${mime || contentTypeRaw}"; expected application/json`,
    );
  }

  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && /^\d+$/.test(contentLengthHeader)) {
    const declared = Number(contentLengthHeader);
    if (declared > MAX_ADMIN_JSON_BYTES) {
      req.resume();
      throw new HttpRequestError(
        413,
        'PAYLOAD_TOO_LARGE',
        `JSON payload exceeds limit of ${MAX_ADMIN_JSON_BYTES} bytes`,
        { Connection: 'close' },
      );
    }
  }

  return await new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (err: HttpRequestError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_ADMIN_JSON_BYTES) {
        // Keep draining incoming bytes rather than destroying the socket before 413 flushes
        req.resume();
        fail(
          new HttpRequestError(
            413,
            'PAYLOAD_TOO_LARGE',
            `JSON payload exceeds limit of ${MAX_ADMIN_JSON_BYTES} bytes`,
            { Connection: 'close' },
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawText = Buffer.concat(chunks, totalBytes).toString('utf8');
      if (rawText.trim().length === 0) {
        reject(new HttpRequestError(400, 'INVALID_JSON', 'Request body must be valid JSON'));
        return;
      }
      try {
        resolve(JSON.parse(rawText) as unknown);
      } catch {
        reject(new HttpRequestError(400, 'INVALID_JSON', 'Malformed JSON request body'));
      }
    };

    const onError = () => {
      fail(new HttpRequestError(400, 'INVALID_JSON', 'Failed reading request body'));
    };

    const onAborted = () => {
      fail(new HttpRequestError(400, 'REQUEST_ABORTED', 'Client aborted request body'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function formatZodMessage(issues: ReadonlyArray<{ path: (string | number)[]; message: string }>): string {
  return issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
}

function sendJsonResponse(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(body));
}

const ADMIN_WEB_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";

const ALLOWED_STATIC_EXTENSIONS = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
]);

function resolveStaticContentType(relPath: string): string | null {
  if (relPath.endsWith('.js.map')) {
    return ALLOWED_STATIC_EXTENSIONS.get('.map') ?? null;
  }
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.map') return null;
  return ALLOWED_STATIC_EXTENSIONS.get(ext) ?? null;
}

export class AdminHttpServer {
  private readonly host: string;
  private readonly port: number;
  private readonly allowedHosts: Set<string>;
  private readonly staticRoot: string | null;
  private readonly bearerDigests: Buffer[];
  private readonly repository: EdgeRepository;
  private readonly phase2Repository: Phase2Repository;
  private readonly deliveryIngestor: DeliveryIngestor | undefined;
  private readonly playoutService: PlayoutService | undefined;
  private readonly nowMs: () => number;

  private server: http.Server | null = null;
  private boundAddress: AdminHttpServerAddress | null = null;

  constructor(options: AdminHttpServerOptions) {
    const host = (options.host ?? '127.0.0.1').trim();
    if (!LOOPBACK_BIND_HOSTS.has(host)) {
      throw new Error(
        `AdminHttpServer must bind strictly to loopback (127.0.0.1, ::1, localhost), got "${host}"`,
      );
    }
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
      throw new Error(`Invalid AdminHttpServer port: ${options.port}`);
    }

    const rawTokens = options.auth.bearerTokens;
    if (!Array.isArray(rawTokens) || rawTokens.length === 0) {
      throw new Error(
        'AdminHttpServer refuses to start without non-empty bearerTokens',
      );
    }
    const validTokens: string[] = [];
    for (const token of rawTokens) {
      if (typeof token !== 'string' || token.trim().length === 0 || token !== token.trim()) {
        throw new Error('Bearer tokens must be non-empty trimmed strings');
      }
      validTokens.push(token);
    }

    let staticRoot: string | null = null;
    if (options.staticDir !== undefined) {
      const trimmedDir = options.staticDir.trim();
      if (!trimmedDir || !fs.existsSync(trimmedDir)) {
        throw new Error(`Admin static directory does not exist: ${options.staticDir}`);
      }
      const st = fs.lstatSync(trimmedDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Admin static directory must be a real non-symlink directory: ${options.staticDir}`);
      }
      staticRoot = fs.realpathSync(trimmedDir);
    }

    this.host = host;
    this.port = options.port;
    this.allowedHosts = new Set([
      '127.0.0.1',
      'localhost',
      '::1',
      ...(options.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean),
    ]);
    this.staticRoot = staticRoot;
    this.bearerDigests = validTokens.map(sha256Digest);
    this.repository = options.repository;
    this.phase2Repository = options.phase2Repository;
    this.deliveryIngestor = options.deliveryIngestor;
    this.playoutService = options.playoutService;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getAddress(): AdminHttpServerAddress | null {
    return this.boundAddress;
  }

  async start(): Promise<AdminHttpServerAddress> {
    if (this.server && this.boundAddress) {
      return this.boundAddress;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Unexpected AdminHttpServer address type');
    }

    this.server = server;
    this.boundAddress = {
      host: addr.address,
      port: addr.port,
      baseUrl: `http://${formatHostForUrl(addr.address)}:${addr.port}`,
    };
    return this.boundAddress;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundAddress = null;
    if (!server) return;

    await new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.();
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private authenticate(req: http.IncomingMessage): void {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string') {
      throw new HttpRequestError(401, 'UNAUTHORIZED', 'Bearer authentication required', {
        'WWW-Authenticate': 'Bearer realm="laodou-admin"',
      });
    }
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      throw new HttpRequestError(401, 'UNAUTHORIZED', 'Invalid Bearer Authorization header', {
        'WWW-Authenticate': 'Bearer realm="laodou-admin"',
      });
    }
    const candidateDigest = sha256Digest(match[1]);
    let matched = false;
    for (const expectedDigest of this.bearerDigests) {
      if (crypto.timingSafeEqual(candidateDigest, expectedDigest)) {
        matched = true;
      }
    }
    if (!matched) {
      throw new HttpRequestError(401, 'UNAUTHORIZED', 'Invalid bearer token', {
        'WWW-Authenticate': 'Bearer realm="laodou-admin"',
      });
    }
  }

  private assertAllowedHost(req: http.IncomingMessage): string {
    const hostname = parseRequestHostname(req.headers.host);
    if (!hostname || !this.allowedHosts.has(hostname)) {
      throw new HttpRequestError(403, 'FORBIDDEN', 'Disallowed Host header');
    }
    return hostname;
  }

  private tryServeStaticAsset(
    method: string,
    rawReqUrl: string,
    pathname: string,
    res: http.ServerResponse,
  ): boolean {
    if (!this.staticRoot || pathname.startsWith('/api/')) {
      return false;
    }

    const rawPathOnly = rawReqUrl.split('?', 1)[0] ?? '/';
    if (
      rawPathOnly.includes('..') ||
      /%2e/i.test(rawPathOnly) ||
      rawPathOnly.includes('\\') ||
      rawPathOnly.includes('\u0000')
    ) {
      throw new HttpRequestError(404, 'NOT_FOUND', 'Static asset not found');
    }

    if (method !== 'GET' && method !== 'HEAD') {
      throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
        Allow: 'GET, HEAD',
      });
    }

    const relTarget = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const contentType = resolveStaticContentType(relTarget);
    if (!contentType) {
      throw new HttpRequestError(404, 'NOT_FOUND', 'Static asset not found');
    }

    const candidatePath = path.resolve(this.staticRoot, relTarget);
    if (!candidatePath.startsWith(`${this.staticRoot}${path.sep}`)) {
      throw new HttpRequestError(404, 'NOT_FOUND', 'Static asset not found');
    }
    if (!fs.existsSync(candidatePath)) {
      throw new HttpRequestError(404, 'NOT_FOUND', 'Static asset not found');
    }
    const stat = fs.lstatSync(candidatePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new HttpRequestError(404, 'NOT_FOUND', 'Static asset not found');
    }
    const realFile = fs.realpathSync(candidatePath);
    if (!realFile.startsWith(`${this.staticRoot}${path.sep}`)) {
      throw new HttpRequestError(404, 'NOT_FOUND', 'Static asset not found');
    }

    const payload = fs.readFileSync(realFile);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(payload.byteLength),
      'Content-Security-Policy': ADMIN_WEB_CSP,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(method === 'HEAD' ? undefined : payload);
    return true;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const hostName = this.assertAllowedHost(req);
      const method = (req.method ?? 'GET').toUpperCase();
      const rawReqUrl = req.url ?? '/';
      let url: URL;
      try {
        url = new URL(rawReqUrl, `http://${formatHostForUrl(hostName)}`);
      } catch {
        throw new HttpRequestError(400, 'INVALID_URL', 'Malformed request URL');
      }

      if (this.tryServeStaticAsset(method, rawReqUrl, url.pathname, res)) {
        return;
      }

      this.authenticate(req);

      const result = await this.dispatchRoute(method, url, req);
      sendJsonResponse(res, result.statusCode, { ok: true, data: result.data });
    } catch (err) {
      if (err instanceof HttpRequestError) {
        sendJsonResponse(
          res,
          err.statusCode,
          { ok: false, error: { code: err.code, message: err.message } },
          err.headers,
        );
        return;
      }
      if (err instanceof Phase2NotFoundError || err instanceof DeliveryNotFoundError) {
        sendJsonResponse(res, 404, {
          ok: false,
          error: { code: 'NOT_FOUND', message: err.message },
        });
        return;
      }
      if (err instanceof Phase2ValidationError || err instanceof DeliveryValidationError) {
        sendJsonResponse(res, 400, {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: err.message },
        });
        return;
      }
      if (err instanceof DeliveryConflictError) {
        sendJsonResponse(res, 409, {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        });
        return;
      }
      if (err instanceof Phase2ConflictError) {
        sendJsonResponse(res, 409, {
          ok: false,
          error: { code: 'CONFLICT', message: err.message },
        });
        return;
      }
      if (err instanceof DeliveryCapacityError) {
        sendJsonResponse(res, 507, {
          ok: false,
          error: { code: 'INSUFFICIENT_STORAGE', message: err.message },
        });
        return;
      }
      if (err instanceof MediaVolumeError) {
        sendJsonResponse(res, 503, {
          ok: false,
          error: { code: 'MEDIA_VOLUME_UNAVAILABLE', message: err.message },
        });
        return;
      }

      sendJsonResponse(res, 500, {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
    }
  }

  private async dispatchRoute(
    method: string,
    url: URL,
    req: http.IncomingMessage,
  ): Promise<{ statusCode: number; data: unknown }> {
    const pathname = url.pathname;
    const now = this.nowMs();

    if (pathname === '/api/admin/status') {
      if (method !== 'GET') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'GET',
        });
      }
      const clock = computeShanghaiNightClock(now);
      const activeConfig = this.phase2Repository.getActiveConfig(now);
      const schedule = this.phase2Repository.getPublishedCampaignsSchedule(clock);
      const appState = this.repository.getAppState();
      const playableItemCount = this.repository.listPlayableCatalog().length;
      return {
        statusCode: 200,
        data: {
          schemaVersion: BINARY_SCHEMA_VERSION,
          daemonEpoch: this.playoutService?.getSnapshot().daemonEpoch ?? null,
          nowMs: now,
          currentNightId: clock.nightId,
          currentLocalMinutes: clock.localMinutes,
          playableItemCount,
          lastSuccessfulPlayMs: appState.lastSuccessfulPlayMs,
          activeConfigRevision: activeConfig.revision,
          shelfQuota: schedule.shelfQuota,
          activeCampaign: schedule.activeCampaign,
        },
      };
    }

    if (pathname === '/api/admin/catalog') {
      if (method !== 'GET') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'GET',
        });
      }
      // Strictly strip `resumePositionMs` to maintain zero per-program watch receipt exposure
      const items = this.repository.listPlayableCatalog().map((item) => ({
        itemId: item.itemId,
        sourceKey: item.sourceKey,
        externalKey: item.externalKey,
        title: item.title,
        series: item.series,
        seriesOrder: item.seriesOrder,
        assetSha256: item.assetSha256,
        bytes: item.bytes,
        durationMs: item.durationMs,
        readyState: item.readyState,
      }));
      return { statusCode: 200, data: { items } };
    }

    if (pathname === '/api/admin/inbox') {
      if (method === 'GET') {
        const statusParam = url.searchParams.get('status');
        let statusFilter = undefined;
        if (statusParam !== null) {
          const parsedStatus = InboxStatusSchema.safeParse(statusParam);
          if (!parsedStatus.success) {
            throw new HttpRequestError(400, 'VALIDATION_ERROR', `Invalid inbox status "${statusParam}"`);
          }
          statusFilter = parsedStatus.data;
        }
        const limitParam = url.searchParams.get('limit');
        const limit =
          limitParam !== null ? parsePositiveIntStrict(limitParam, 'limit') : undefined;
        if (limit !== undefined && limit > 200) {
          throw new HttpRequestError(400, 'VALIDATION_ERROR', 'limit must be <= 200');
        }
        const items = this.phase2Repository.listInbox({
          ...(statusFilter !== undefined ? { status: statusFilter } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return { statusCode: 200, data: { items } };
      }

      if (method === 'POST') {
        const body = await readJsonBody(req);
        const result = this.phase2Repository.submitInbox(body as InboxSubmissionInput, now);
        return {
          statusCode: result.deduplicated ? 200 : 201,
          data: { deduplicated: result.deduplicated, item: result.record },
        };
      }

      throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
        Allow: 'GET, POST',
      });
    }

    const inboxItemMatch = /^\/api\/admin\/inbox\/([^/]+)$/.exec(pathname);
    if (inboxItemMatch && inboxItemMatch[1]) {
      const submissionId = decodePathSegment(inboxItemMatch[1]);
      if (method === 'GET') {
        const item = this.phase2Repository.getInboxItem(submissionId);
        if (!item) {
          throw new Phase2NotFoundError(`Inbox submission "${submissionId}" not found`);
        }
        return { statusCode: 200, data: { item } };
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const item = this.phase2Repository.updateInboxItem(
          submissionId,
          body as InboxUpdateInput,
          now,
        );
        return { statusCode: 200, data: { item } };
      }
      throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
        Allow: 'GET, PATCH',
      });
    }

    if (pathname === '/api/admin/config') {
      if (method !== 'GET') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'GET',
        });
      }
      const historyLimitRaw = url.searchParams.get('historyLimit');
      const historyLimit =
        historyLimitRaw !== null ? parsePositiveIntStrict(historyLimitRaw, 'historyLimit') : 20;
      if (historyLimit > 100) {
        throw new HttpRequestError(400, 'VALIDATION_ERROR', 'historyLimit must be <= 100');
      }
      const active = this.phase2Repository.getActiveConfig(now);
      const history = this.phase2Repository.listConfigRevisions(historyLimit);
      return { statusCode: 200, data: { active, history } };
    }

    if (pathname === '/api/admin/config/diff') {
      if (method !== 'POST') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'POST',
        });
      }
      const body = await readJsonBody(req);
      const parsed = ConfigDiffRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpRequestError(400, 'VALIDATION_ERROR', formatZodMessage(parsed.error.issues));
      }
      const active = this.phase2Repository.getActiveConfig(now);
      const diffSummary = computeConfigDiff(active.config, parsed.data.config);
      return { statusCode: 200, data: { baseRevision: active.revision, diffSummary } };
    }

    if (pathname === '/api/admin/config/publish') {
      if (method !== 'POST') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'POST',
        });
      }
      const body = await readJsonBody(req);
      const parsed = ConfigPublishRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpRequestError(400, 'VALIDATION_ERROR', formatZodMessage(parsed.error.issues));
      }
      const revision = this.phase2Repository.publishConfigRevision(
        parsed.data.config,
        parsed.data.expectedRevision,
        now,
      );
      this.playoutService?.notifyCatalogUpdated();
      return { statusCode: 201, data: { revision } };
    }

    if (pathname === '/api/admin/config/rollback') {
      if (method !== 'POST') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'POST',
        });
      }
      const body = await readJsonBody(req);
      const parsed = ConfigRollbackRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpRequestError(400, 'VALIDATION_ERROR', formatZodMessage(parsed.error.issues));
      }
      const revision = this.phase2Repository.rollbackConfigRevision(
        parsed.data.targetRevision,
        parsed.data.expectedRevision,
        now,
      );
      this.playoutService?.notifyCatalogUpdated();
      return { statusCode: 201, data: { revision } };
    }

    if (pathname === '/api/admin/campaigns') {
      if (method !== 'GET') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'GET',
        });
      }
      const stateParam = url.searchParams.get('state');
      let stateFilter = undefined;
      if (stateParam !== null) {
        const parsedState = CampaignStateSchema.safeParse(stateParam);
        if (!parsedState.success) {
          throw new HttpRequestError(400, 'VALIDATION_ERROR', `Invalid campaign state "${stateParam}"`);
        }
        stateFilter = parsedState.data;
      }
      const campaigns = this.phase2Repository.listCampaigns(
        stateFilter !== undefined ? { state: stateFilter } : undefined,
      );
      return { statusCode: 200, data: { campaigns } };
    }

    if (pathname === '/api/admin/campaigns/schedule') {
      if (method !== 'GET') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'GET',
        });
      }
      const clock = parseClockOverride(url.searchParams, now);
      const schedule = this.phase2Repository.getPublishedCampaignsSchedule(clock);
      return { statusCode: 200, data: schedule };
    }

    if (pathname === '/api/admin/campaigns/drafts') {
      if (method !== 'POST') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'POST',
        });
      }
      const body = await readJsonBody(req);
      const campaign = this.phase2Repository.saveCampaignDraft(body as CampaignDraftInput, now);
      const isCreate =
        typeof body === 'object' &&
        body !== null &&
        !Array.isArray(body) &&
        (body as Record<string, unknown>).revision === undefined;
      return { statusCode: isCreate ? 201 : 200, data: { campaign } };
    }

    const campaignRevMatch = /^\/api\/admin\/campaigns\/([^/]+)\/revisions\/([^/]+)$/.exec(pathname);
    if (campaignRevMatch && campaignRevMatch[1] && campaignRevMatch[2]) {
      if (method !== 'GET') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'GET',
        });
      }
      const campaignId = decodePathSegment(campaignRevMatch[1]);
      const revision = parsePositiveIntStrict(decodePathSegment(campaignRevMatch[2]), 'revision');
      const clock = parseClockOverride(url.searchParams, now);
      const campaign = this.phase2Repository.getCampaignRevision(campaignId, revision);
      if (!campaign) {
        throw new Phase2NotFoundError(`Campaign (${campaignId}, rev=${revision}) not found`);
      }
      const schedulePreview = this.phase2Repository.getCampaignScheduleView(
        campaignId,
        revision,
        clock,
      );
      return { statusCode: 200, data: { campaign, schedulePreview } };
    }

    const campaignActionMatch =
      /^\/api\/admin\/campaigns\/([^/]+)\/revisions\/([^/]+)\/(publish|withdraw)$/.exec(pathname);
    if (
      campaignActionMatch &&
      campaignActionMatch[1] &&
      campaignActionMatch[2] &&
      campaignActionMatch[3]
    ) {
      if (method !== 'POST') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'POST',
        });
      }
      const campaignId = decodePathSegment(campaignActionMatch[1]);
      const revision = parsePositiveIntStrict(decodePathSegment(campaignActionMatch[2]), 'revision');
      const action = campaignActionMatch[3];
      const body = await readJsonBody(req);
      const parsed = CampaignActionRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpRequestError(400, 'VALIDATION_ERROR', formatZodMessage(parsed.error.issues));
      }
      const campaign =
        action === 'publish'
          ? this.phase2Repository.publishCampaignRevision(
              campaignId,
              revision,
              parsed.data.expectedEditVersion,
              now,
            )
          : this.phase2Repository.withdrawCampaignRevision(
              campaignId,
              revision,
              parsed.data.expectedEditVersion,
            );
      this.playoutService?.notifyCatalogUpdated();
      return { statusCode: 200, data: { campaign } };
    }

    const campaignPreflightMatch =
      /^\/api\/admin\/campaigns\/([^/]+)\/revisions\/([^/]+)\/preflight$/.exec(pathname);
    if (campaignPreflightMatch && campaignPreflightMatch[1] && campaignPreflightMatch[2]) {
      if (method !== 'GET') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'GET',
        });
      }
      const campaignId = decodePathSegment(campaignPreflightMatch[1]);
      const revision = parsePositiveIntStrict(decodePathSegment(campaignPreflightMatch[2]), 'revision');
      const preflight = this.phase2Repository.preflightCampaignRevision(campaignId, revision);
      if (!preflight) {
        throw new Phase2NotFoundError(`Campaign (${campaignId}, rev=${revision}) not found`);
      }
      return { statusCode: 200, data: preflight };
    }

    if (pathname === '/api/admin/deliveries') {
      const ingestor = this.requireDeliveryIngestor();
      if (method === 'GET') {
        const statusParam = url.searchParams.get('status');
        let statusFilter = undefined;
        if (statusParam !== null) {
          const parsedStatus = DeliveryStatusSchema.safeParse(statusParam);
          if (!parsedStatus.success) {
            throw new HttpRequestError(400, 'VALIDATION_ERROR', `Invalid delivery status "${statusParam}"`);
          }
          statusFilter = parsedStatus.data;
        }
        const deliveries = ingestor.listDeliveries(
          statusFilter !== undefined ? { status: statusFilter } : undefined,
        );
        return { statusCode: 200, data: { deliveries } };
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const result = ingestor.initDelivery(body as DeliveryManifestInput);
        return {
          statusCode: result.deduplicated ? 200 : 201,
          data: { deduplicated: result.deduplicated, delivery: result.delivery },
        };
      }
      throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
        Allow: 'GET, POST',
      });
    }

    const deliveryItemMatch = /^\/api\/admin\/deliveries\/([^/]+)$/.exec(pathname);
    if (deliveryItemMatch && deliveryItemMatch[1]) {
      const ingestor = this.requireDeliveryIngestor();
      const deliveryId = decodePathSegment(deliveryItemMatch[1]);
      if (method === 'GET') {
        const delivery = ingestor.getDelivery(deliveryId);
        if (!delivery) {
          throw new DeliveryNotFoundError(`Delivery "${deliveryId}" not found`);
        }
        return { statusCode: 200, data: { delivery } };
      }
      if (method === 'DELETE') {
        ingestor.deleteDelivery(deliveryId);
        return { statusCode: 200, data: { deleted: true, deliveryId } };
      }
      throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
        Allow: 'GET, DELETE',
      });
    }

    const deliveryChunksMatch = /^\/api\/admin\/deliveries\/([^/]+)\/chunks$/.exec(pathname);
    if (deliveryChunksMatch && deliveryChunksMatch[1]) {
      const ingestor = this.requireDeliveryIngestor();
      if (method !== 'PUT') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'PUT',
        });
      }
      const contentTypeRaw = req.headers['content-type'];
      const mime =
        typeof contentTypeRaw === 'string'
          ? contentTypeRaw.split(';', 1)[0]?.trim().toLowerCase()
          : '';
      if (mime !== 'application/octet-stream') {
        throw new HttpRequestError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Chunk uploads require Content-Type: application/octet-stream',
        );
      }
      const deliveryId = decodePathSegment(deliveryChunksMatch[1]);
      const range = parseByteContentRange(req.headers['content-range']);
      const delivery = await ingestor.writeChunk({
        deliveryId,
        start: range.start,
        end: range.end,
        total: range.total,
        stream: req,
      });
      return { statusCode: 200, data: { delivery } };
    }

    const deliveryCommitMatch = /^\/api\/admin\/deliveries\/([^/]+)\/commit$/.exec(pathname);
    if (deliveryCommitMatch && deliveryCommitMatch[1]) {
      const ingestor = this.requireDeliveryIngestor();
      if (method !== 'POST') {
        throw new HttpRequestError(405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed`, {
          Allow: 'POST',
        });
      }
      const deliveryId = decodePathSegment(deliveryCommitMatch[1]);
      const result = await ingestor.commitDelivery(deliveryId);
      return { statusCode: 200, data: result };
    }

    throw new HttpRequestError(404, 'NOT_FOUND', `Unknown admin route ${pathname}`);
  }

  private requireDeliveryIngestor(): DeliveryIngestor {
    if (!this.deliveryIngestor) {
      throw new HttpRequestError(
        503,
        'SERVICE_UNAVAILABLE',
        'External delivery ingestor is not configured',
      );
    }
    return this.deliveryIngestor;
  }
}
