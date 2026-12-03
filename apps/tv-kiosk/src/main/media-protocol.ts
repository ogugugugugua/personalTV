import fs from 'node:fs';
import path from 'node:path';
import { parse as parseRange } from 'range-parser';

const SHA256_RE = /^[a-f0-9]{64}$/;

export const KIOSK_APP_ORIGIN = 'app://kiosk';

const UI_CSP_HEADER = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "media-src 'self' app://kiosk",
  "img-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const ALLOWED_UI_ASSETS: Readonly<Record<string, { file: string; contentType: string; isHtml?: boolean }>> = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8', isHtml: true },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8', isHtml: true },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/renderer.js': { file: 'renderer.js', contentType: 'application/javascript; charset=utf-8' },
};

/**
 * In-memory SHA-256 whitelist for CAS media access.
 * Deliberately retained across daemon disconnects so offline playback and seeking
 * of already-authorized items continue uninterrupted.
 */
export class MediaWhitelist {
  private readonly allowed = new Set<string>();

  constructor(initialSha256s: Iterable<string> = []) {
    this.addMany(initialSha256s);
  }

  has(sha256: string): boolean {
    return SHA256_RE.test(sha256) && this.allowed.has(sha256);
  }

  add(sha256: string): void {
    if (SHA256_RE.test(sha256)) {
      this.allowed.add(sha256);
    }
  }

  addMany(sha256s: Iterable<string>): void {
    for (const sha256 of sha256s) {
      this.add(sha256);
    }
  }

  replaceAll(sha256s: Iterable<string>): void {
    const next = new Set<string>();
    for (const sha256 of sha256s) {
      if (SHA256_RE.test(sha256)) {
        next.add(sha256);
      }
    }
    this.allowed.clear();
    for (const sha256 of next) {
      this.allowed.add(sha256);
    }
  }

  snapshot(): string[] {
    return [...this.allowed];
  }

  get size(): number {
    return this.allowed.size;
  }
}

export function resolveCasObjectPath(objectsDir: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`Invalid sha256 "${sha256}"`);
  }
  return path.join(objectsDir, `${sha256}.mp4`);
}

function assertDirectoryChainNoSymlinks(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const parsed = path.parse(resolved);
  const parts = resolved
    .slice(parsed.root.length)
    .split(path.sep)
    .filter((segment) => segment.length > 0);

  let cursor = parsed.root;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    // macOS system root symlinks `/tmp -> private/tmp` and `/var -> private/var` are expected OS paths;
    // any symlink below root aliases (including evil parent directories above objectsDir) MUST be refused.
    const isDarwinSystemRootAlias =
      process.platform === 'darwin' && i === 0 && (cursor === '/tmp' || cursor === '/var');

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      return false;
    }

    if (stat.isSymbolicLink()) {
      if (!isDarwinSystemRootAlias) {
        return false;
      }
      try {
        stat = fs.statSync(cursor);
      } catch {
        return false;
      }
    }

    if (!stat.isDirectory()) {
      return false;
    }
  }

  return true;
}

function openRegularFileSafely(
  rootDir: string,
  targetPath: string,
): { ok: true; fd: number; size: number } | { ok: false; status: 403 | 404 | 500; reason: string } {
  if (!assertDirectoryChainNoSymlinks(rootDir)) {
    return {
      ok: false,
      status: 403,
      reason: 'Forbidden: directory chain invalid or contains symlink',
    };
  }

  const relative = path.relative(rootDir, targetPath);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { ok: false, status: 403, reason: 'Forbidden: path escapes trusted root' };
  }

  // Check every intermediate directory segment from trusted root down to file parent.
  const segments = relative.split(path.sep);
  let cursor = rootDir;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    try {
      const segStat = fs.lstatSync(cursor);
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        return { ok: false, status: 403, reason: 'Forbidden: symlink parent directory rejected' };
      }
    } catch {
      return { ok: false, status: 403, reason: 'Forbidden: parent directory unreadable' };
    }
  }

  let fd: number;
  try {
    // O_NOFOLLOW blocks symlink leaf; O_NONBLOCK prevents blocking on FIFOs/devices.
    fd = fs.openSync(
      targetPath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      return { ok: false, status: 403, reason: 'Forbidden: symlink object rejected' };
    }
    if (code === 'ENOENT') {
      return { ok: false, status: 404, reason: 'Not Found' };
    }
    if (code === 'ENXIO' || code === 'EACCES') {
      return { ok: false, status: 403, reason: 'Forbidden: non-regular object rejected' };
    }
    return { ok: false, status: 500, reason: 'Failed to open media object' };
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      closeFdQuietly(fd);
      return { ok: false, status: 403, reason: 'Forbidden: non-regular file rejected' };
    }
    return { ok: true, fd, size: stat.size };
  } catch {
    closeFdQuietly(fd);
    return { ok: false, status: 500, reason: 'Failed to stat opened descriptor' };
  }
}

export interface MediaProtocolMetrics {
  readonly activeStreams: number;
  readonly totalStreamsOpened: number;
  readonly totalStreamsClosed: number;
}

export interface KioskProtocolHandler {
  handleRequest: (request: Request) => Promise<Response>;
  getMetrics: () => MediaProtocolMetrics;
  closeAllStreams: () => void;
}

export interface KioskProtocolHandlerOptions {
  objectsDir: string;
  rendererDir: string;
  whitelist: MediaWhitelist;
  highWaterMark?: number;
  onMediaResponse?: (info: {
    sha256: string;
    status: number;
    method: string;
    rangeHeader: string | null;
  }) => void;
}

function textResponse(status: number, body: string, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function emptyStatusResponse(status: number, headers: Record<string, string>): Response {
  return new Response(null, {
    status,
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

function closeFdQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Ignore double-close or bad-fd cleanup errors
  }
}

export function createKioskProtocolHandler(
  options: KioskProtocolHandlerOptions,
): KioskProtocolHandler {
  const objectsDir = path.resolve(options.objectsDir);
  const rendererDir = path.resolve(options.rendererDir);
  const highWaterMark = options.highWaterMark ?? 256 * 1024;

  const activeStreams = new Set<fs.ReadStream>();
  let totalStreamsOpened = 0;
  let totalStreamsClosed = 0;

  function serveUiAsset(pathname: string, method: string): Response {
    const asset = ALLOWED_UI_ASSETS[pathname];
    if (!asset) {
      return textResponse(404, 'Not Found');
    }

    const resolvedPath = path.resolve(rendererDir, asset.file);
    const opened = openRegularFileSafely(rendererDir, resolvedPath);
    if (!opened.ok) {
      return textResponse(opened.status, opened.reason);
    }

    let content: Buffer;
    try {
      content = fs.readFileSync(opened.fd);
    } finally {
      closeFdQuietly(opened.fd);
    }

    const headers: Record<string, string> = {
      'Content-Type': asset.contentType,
      'Content-Length': String(content.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (asset.isHtml) {
      headers['Content-Security-Policy'] = UI_CSP_HEADER;
    }

    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    return new Response(new Uint8Array(content), { status: 200, headers });
  }

  function createStreamedMediaResponse(params: {
    fd: number;
    start: number;
    end: number;
    status: number;
    headers: Record<string, string>;
    signal: AbortSignal | undefined;
  }): Response {
    const { fd, start, end, status, headers, signal } = params;

    if (signal?.aborted) {
      closeFdQuietly(fd);
      const emptyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
      return new Response(emptyStream, { status, headers });
    }

    const nodeStream = fs.createReadStream('', {
      fd,
      start,
      end,
      autoClose: true,
      highWaterMark,
    });

    activeStreams.add(nodeStream);
    totalStreamsOpened += 1;

    let finalized = false;
    let onAbort: (() => void) | null = null;

    const finalize = () => {
      if (finalized) return;
      finalized = true;
      if (onAbort && signal) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      if (activeStreams.delete(nodeStream)) {
        totalStreamsClosed += 1;
      }
      if (!nodeStream.destroyed && !nodeStream.closed) {
        nodeStream.destroy();
      }
    };

    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        nodeStream.on('data', (chunk: string | Buffer) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          try {
            controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              nodeStream.pause();
            }
          } catch {
            finalize();
          }
        });

        nodeStream.once('end', () => {
          finalize();
          try {
            controller.close();
          } catch {
            // Stream already closed/cancelled
          }
        });

        nodeStream.once('error', (err) => {
          finalize();
          try {
            controller.error(err);
          } catch {
            // Stream already closed/cancelled
          }
        });

        nodeStream.once('close', () => {
          finalize();
        });

        if (signal) {
          onAbort = () => {
            finalize();
            try {
              controller.error(new DOMException('Request aborted', 'AbortError'));
            } catch {
              // Ignore if controller already settled
            }
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      },
      pull() {
        if (!nodeStream.destroyed) {
          nodeStream.resume();
        }
      },
      cancel() {
        finalize();
      },
    });

    return new Response(webStream, { status, headers });
  }

  function emitMediaMetric(
    sha256: string,
    status: number,
    method: string,
    rangeHeader: string | null,
  ): void {
    options.onMediaResponse?.({ sha256, status, method, rangeHeader });
  }

  function serveMedia(sha256: string, method: string, request: Request): Response {
    const rangeHeader = request.headers.get('range');
    if (!options.whitelist.has(sha256)) {
      emitMediaMetric(sha256, 403, method, rangeHeader);
      return textResponse(403, 'Forbidden: media not in active whitelist');
    }

    const objectPath = resolveCasObjectPath(objectsDir, sha256);
    const opened = openRegularFileSafely(objectsDir, objectPath);
    if (!opened.ok) {
      emitMediaMetric(sha256, opened.status, method, rangeHeader);
      return textResponse(opened.status, opened.reason);
    }

    const { fd, size } = opened;

    if (size <= 0) {
      closeFdQuietly(fd);
      emitMediaMetric(sha256, 416, method, rangeHeader);
      return emptyStatusResponse(416, {
        'Content-Range': 'bytes */0',
      });
    }

    if (rangeHeader === null || rangeHeader.trim() === '') {
      const headers = {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      emitMediaMetric(sha256, 200, method, rangeHeader);
      if (method === 'HEAD') {
        closeFdQuietly(fd);
        return new Response(null, { status: 200, headers });
      }
      return createStreamedMediaResponse({
        fd,
        start: 0,
        end: size - 1,
        status: 200,
        headers,
        signal: request.signal,
      });
    }

    const parsed = parseRange(size, rangeHeader);
    if (
      parsed.type !== 'bytes' ||
      parsed.code !== 0 ||
      parsed.ranges.length !== 1
    ) {
      closeFdQuietly(fd);
      emitMediaMetric(sha256, 416, method, rangeHeader);
      return emptyStatusResponse(416, {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${size}`,
      });
    }

    const range = parsed.ranges[0]!;
    const length = range.end - range.start + 1;
    const headers = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    emitMediaMetric(sha256, 206, method, rangeHeader);
    if (method === 'HEAD') {
      closeFdQuietly(fd);
      return new Response(null, { status: 206, headers });
    }

    return createStreamedMediaResponse({
      fd,
      start: range.start,
      end: range.end,
      status: 206,
      headers,
      signal: request.signal,
    });
  }

  async function handleRequest(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return textResponse(400, 'Bad Request');
    }

    if (url.protocol !== 'app:' || url.hostname !== 'kiosk') {
      return textResponse(403, 'Forbidden origin');
    }

    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return textResponse(405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    }

    // Strip potential raw path traversal segments via URL normalization check
    if (url.pathname.includes('..')) {
      return textResponse(403, 'Forbidden path');
    }

    if (url.pathname.startsWith('/media/')) {
      const match = /^\/media\/([a-f0-9]{64})$/.exec(url.pathname);
      if (!match || !match[1]) {
        return textResponse(403, 'Forbidden media identifier');
      }
      return serveMedia(match[1], method, request);
    }

    return serveUiAsset(url.pathname, method);
  }

  return {
    handleRequest,
    getMetrics: () => ({
      activeStreams: activeStreams.size,
      totalStreamsOpened,
      totalStreamsClosed,
    }),
    closeAllStreams: () => {
      for (const stream of [...activeStreams]) {
        if (stream.destroyed) {
          if (activeStreams.delete(stream)) {
            totalStreamsClosed += 1;
          }
          continue;
        }
        stream.destroy();
      }
    },
  };
}
