import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ENCODE_TARGET_TRUE_PEAK_DBTP,
  INTEGRATED_LUFS_TOLERANCE,
  MANIFEST_VERSION,
  MAX_TRUE_PEAK_DBTP,
  MEDIA_PROFILE_SDR_V1,
  parseMediaManifest,
  TARGET_INTEGRATED_LUFS,
  type ManifestItem,
  type MediaManifest,
} from '@laodou/contracts';
import {
  MediaDeliverableError,
  MediaLoudnessError,
  SourceMediaValidationError,
} from './errors.js';
import {
  measureSourceLoudness,
  parseLoudnormJson,
  remeasureDeliveredAudio,
  runFfmpegCommand,
  type LoudnormMeasurements,
  type RemeasuredAudioStats,
} from './loudnorm.js';
import {
  computeRequiredH264Level,
  probeSourceMedia,
  verifyDeliveredMp4,
  type AssumeSdrColor,
  type SourceProbeResult,
} from './probe.js';

const DEFAULT_RETRY_TP_LADDER_DBTP = [ENCODE_TARGET_TRUE_PEAK_DBTP, -2.5, -3.0, -3.5] as const;

export const BatchPlanItemSchema = z
  .object({
    inputPath: z.string().min(1),
    sourceKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    externalKey: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
      .refine((v) => !v.includes('..') && !v.includes('://')),
    title: z.string().min(1).max(200),
    series: z.string().min(1).max(200).nullable().optional(),
    order: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    videoStreamIndex: z.number().int().nonnegative().optional(),
    audioStreamIndex: z.number().int().nonnegative().optional(),
    assumeSdrColor: z.literal('bt709').optional(),
  })
  .strict();

export type BatchPlanItem = z.infer<typeof BatchPlanItemSchema>;

export const BatchPlanSchema = z
  .object({
    batchId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    outDir: z.string().min(1),
    items: z.array(BatchPlanItemSchema).min(1),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < plan.items.length; i += 1) {
      const item = plan.items[i]!;
      const key = `${item.sourceKey}\u0000${item.externalKey}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', i, 'externalKey'],
          message: `Duplicate (sourceKey, externalKey): (${item.sourceKey}, ${item.externalKey})`,
        });
      }
      seen.add(key);
    }
  });

export type BatchPlan = z.infer<typeof BatchPlanSchema>;

export interface PrepareMediaReportItem {
  sourceKey: string;
  externalKey: string;
  title: string;
  sha256: string;
  bytes: number;
  durationMs: number;
  integratedLufs: number;
  truePeakDbtp: number;
  lraLu: number;
  usedDynamicFallback: boolean;
  needsManualAudioReview: boolean;
  attemptsUsed: number;
  outputFilePath: string;
}

export interface PrepareBatchResult {
  batchDir: string;
  manifestPath: string;
  manifest: MediaManifest;
  itemReports: PrepareMediaReportItem[];
}

export type PipelineOverrides = Partial<Omit<PipelineOps, 'commitFs'>> & {
  commitFs?: Partial<CommitBatchFsOps>;
};

export interface PrepareMediaOptions {
  ffmpegBin?: string;
  ffprobeBin?: string;
  /** Override python3 binary path (defaults to `LAODOU_PYTHON_BIN` or `'python3'`). */
  pythonBin?: string;
  preset?: 'ultrafast' | 'superfast' | 'veryfast' | 'faster' | 'fast' | 'medium' | 'slow';
  crf?: number;
  tpRetryLadderDbtp?: readonly number[];
  /** Optional hookable pipeline primitives for deterministic retry/fallback/atomic-commit testing. */
  pipelineOverrides?: PipelineOverrides;
}

export interface CommitBatchFsOps {
  lstatSync: (targetPath: string) => fs.Stats;
  renameNoReplaceSync: (oldPath: string, newPath: string) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  fsyncPath: (targetPath: string) => void;
}

export interface PipelineOps {
  probeSource: typeof probeSourceMedia;
  measureSource: typeof measureSourceLoudness;
  encodePass2: (params: {
    inputPath: string;
    outputPath: string;
    probe: SourceProbeResult;
    pass1: LoudnormMeasurements;
    targetLufs: number;
    targetTpDbtp: number;
    targetLra: number;
    preset: string;
    crf: number;
    ffmpegBin: string;
  }) => Promise<{ normalizationType: 'linear' | 'dynamic' }>;
  remeasureAudio: typeof remeasureDeliveredAudio;
  verifyDelivered: typeof verifyDeliveredMp4;
  commitFs: CommitBatchFsOps;
  commitBatchDir: (stageDir: string, batchDir: string, fsOps?: CommitBatchFsOps) => void;
  cleanupRmSync: (targetPath: string, options: { recursive?: boolean; force?: boolean }) => void;
}

function fsyncPath(targetPath: string): void {
  const fd = fs.openSync(targetPath, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function computeFileSha256AndSize(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      bytes += buf.byteLength;
      hash.update(buf);
    });
    stream.once('end', () => resolve());
    stream.once('error', reject);
  });

  return { sha256: hash.digest('hex'), bytes };
}

// Unified Python backend: non-truncating, symlink-refusing, nonblocking-FIFO-safe kernel flock on permanent inode,
// also pre-flighting ctypes availability before any media probing or transcoding begins.
const PYTHON_FLOCK_HELPER = [
  'import ctypes, errno, fcntl, os, platform, stat, sys',
  'p = sys.argv[1]',
  'try:',
  '  fd = os.open(p, os.O_RDONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)',
  'except OSError as exc:',
  '  sys.stderr.write(f"{exc}\\n")',
  '  if exc.errno in (errno.ELOOP, errno.EISDIR, errno.ENXIO, errno.EOPNOTSUPP, errno.EINVAL):',
  '    sys.stdout.write("INVALID_LOCK_PATH\\n")',
  '    sys.stdout.flush()',
  '    sys.exit(12)',
  '  sys.exit(1)',
  'try:',
  '  st = os.fstat(fd)',
  '  if not stat.S_ISREG(st.st_mode):',
  '    sys.stderr.write("Lock path is not a regular file\\n")',
  '    sys.stdout.write("INVALID_LOCK_PATH\\n")',
  '    sys.stdout.flush()',
  '    sys.exit(12)',
  '  try:',
  '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '  except BlockingIOError:',
  '    sys.stdout.write("BUSY\\n")',
  '    sys.stdout.flush()',
  '    sys.exit(11)',
  '  sys.stdout.write("ACQUIRED\\n")',
  '  sys.stdout.flush()',
  '  sys.stdin.read()',
  'finally:',
  '  os.close(fd)',
].join('\n');

const ATOMIC_RENAME_NOREPLACE_PY = [
  'import ctypes, errno, os, platform, sys',
  'src, dst = sys.argv[1].encode(), sys.argv[2].encode()',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'sysname = platform.system()',
  'if sysname == "Darwin":',
  '  libc.renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]',
  '  libc.renamex_np.restype = ctypes.c_int',
  '  rc = libc.renamex_np(src, dst, 4)',
  'elif sysname == "Linux":',
  '  if hasattr(libc, "renameat2"):',
  '    libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]',
  '    libc.renameat2.restype = ctypes.c_int',
  '    rc = libc.renameat2(-100, src, -100, dst, 1)',
  '  else:',
  '    arch = platform.machine()',
  '    nr = 316 if arch in ("x86_64", "amd64") else (276 if arch in ("aarch64", "arm64") else None)',
  '    if nr is None: sys.exit(95)',
  '    libc.syscall.argtypes = [ctypes.c_long, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]',
  '    libc.syscall.restype = ctypes.c_long',
  '    rc = libc.syscall(nr, -100, src, -100, dst, 1)',
  'else:',
  '  sys.exit(95)',
  'if rc != 0:',
  '  e = ctypes.get_errno()',
  '  sys.stderr.write(f"{errno.errorcode.get(e, str(e))}:{os.strerror(e)}\\n")',
  '  sys.exit(17 if e in (errno.EEXIST, errno.ENOTEMPTY) else (e or 1))',
].join('\n');

interface BatchLockHandle {
  lockPath: string;
  release: () => Promise<void>;
}

function acquireViaSpawn(
  cmd: string,
  args: string[],
  lockPath: string,
  batchId: string,
): Promise<BatchLockHandle> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const cleanupFailure = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {
        // Ignore teardown errors
      }
      reject(err);
    };

    child.once('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        cleanupFailure(
          new SourceMediaValidationError(
            `python3 (with fcntl and ctypes) is required by prepare-media; binary "${cmd}" was not found`,
          ),
        );
        return;
      }
      cleanupFailure(err);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      if (settled) return;
      if (stdoutBuf.includes('ACQUIRED\n')) {
        settled = true;
        let released = false;
        resolve({
          lockPath,
          release: async () => {
            if (released) return;
            released = true;
            await new Promise<void>((done) => {
              if (child.exitCode !== null || child.signalCode !== null) {
                done();
                return;
              }
              child.once('exit', () => done());
              try {
                child.stdin.write('RELEASE\n');
                child.stdin.end();
              } catch {
                done();
              }
            });
          },
        });
      } else if (stdoutBuf.includes('BUSY\n')) {
        cleanupFailure(
          new SourceMediaValidationError(
            `Concurrent prepareMediaBatch already holds lock on batch "${batchId}" (${lockPath})`,
          ),
        );
      } else if (stdoutBuf.includes('INVALID_LOCK_PATH\n')) {
        cleanupFailure(
          new SourceMediaValidationError(
            `Refusing unsafe lock path (symlink or non-regular file) for batch "${batchId}": ${lockPath}`,
          ),
        );
      }
    });

    child.once('exit', (code) => {
      if (settled) return;
      if (code === 11 || stdoutBuf.includes('BUSY')) {
        cleanupFailure(
          new SourceMediaValidationError(
            `Concurrent prepareMediaBatch already holds lock on batch "${batchId}" (${lockPath})`,
          ),
        );
        return;
      }
      if (code === 12 || stdoutBuf.includes('INVALID_LOCK_PATH')) {
        cleanupFailure(
          new SourceMediaValidationError(
            `Refusing unsafe lock path (symlink or non-regular file) for batch "${batchId}": ${lockPath}`,
          ),
        );
        return;
      }
      cleanupFailure(
        new Error(
          `Batch lock helper exited unexpectedly (code=${String(code)}): ${stderrBuf.trim() || stdoutBuf.trim()}`,
        ),
      );
    });
  });
}

function resolvePythonBin(explicit?: string): string {
  return explicit ?? process.env.LAODOU_PYTHON_BIN ?? 'python3';
}

/**
 * Acquire a kernel-enforced exclusive `flock(LOCK_EX | LOCK_NB)` lock on a permanent immutable inode
 * `.prepare-<batchId>.lock` via the unified Python backend (`O_RDONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK`
 * + `S_ISREG` kernel validation, also pre-flighting Python `fcntl` + `ctypes` before any media work).
 */
async function acquireBatchLock(
  outDir: string,
  batchId: string,
  pythonBin = resolvePythonBin(),
): Promise<BatchLockHandle> {
  const lockPath = path.join(outDir, `.prepare-${batchId}.lock`);
  return acquireViaSpawn(pythonBin, ['-u', '-c', PYTHON_FLOCK_HELPER, lockPath], lockPath, batchId);
}

/**
 * OS-atomic directory rename that strictly refuses replacing ANY existing destination (including empty directories),
 * using `renamex_np(..., RENAME_EXCL)` on macOS and `renameat2(..., RENAME_NOREPLACE)` on Linux.
 */
export function defaultRenameNoReplaceSync(
  oldPath: string,
  newPath: string,
  pythonBin = resolvePythonBin(),
): void {
  try {
    execFileSync(pythonBin, ['-c', ATOMIC_RENAME_NOREPLACE_PY, oldPath, newPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const status = (err as { status?: number }).status;
    const stderr = ((err as { stderr?: Buffer | string }).stderr ?? '').toString();
    if (status === 17 || stderr.includes('EEXIST') || stderr.includes('ENOTEMPTY')) {
      throw new SourceMediaValidationError(
        `Target batch directory already exists and will not be overwritten: ${newPath} (re-run with a new batchId)`,
      );
    }
    throw err;
  }
}

const defaultCommitFsOps: CommitBatchFsOps = {
  lstatSync: fs.lstatSync,
  renameNoReplaceSync: defaultRenameNoReplaceSync,
  renameSync: fs.renameSync,
  fsyncPath,
};

function pathExistsNoFollow(targetPath: string, lstatFn: (p: string) => fs.Stats): boolean {
  try {
    lstatFn(targetPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Atomically publish the completely staged batch directory (`files/` + `manifest.json`) in a single non-replacing rename.
 * - Strictly refuses overwriting an existing `batchDir` both in pre-check AND atomically in the kernel (`renameNoReplaceSync`).
 * - If post-rename `fsync` fails, retracts `batchDir` back to `stageDir` so a failed run leaves zero visible output.
 */
export function defaultCommitBatchDir(
  stageDir: string,
  batchDir: string,
  fsOps: CommitBatchFsOps = defaultCommitFsOps,
): void {
  if (pathExistsNoFollow(batchDir, fsOps.lstatSync)) {
    throw new SourceMediaValidationError(
      `Target batch directory already exists and will not be overwritten: ${batchDir} (re-run with a new batchId)`,
    );
  }

  const parentDir = path.dirname(batchDir);
  fsOps.renameNoReplaceSync(stageDir, batchDir);

  try {
    fsOps.fsyncPath(batchDir);
    fsOps.fsyncPath(parentDir);
  } catch (fsyncErr) {
    try {
      fsOps.renameSync(batchDir, stageDir);
    } catch (rollbackErr) {
      throw new MediaDeliverableError(
        `Batch publish fsync failed (${fsyncErr instanceof Error ? fsyncErr.message : String(fsyncErr)}) AND rollback rename failed (${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}); manual inspection required at ${batchDir}`,
      );
    }
    throw new MediaDeliverableError(
      `Batch publish durability fsync failed cleanly and was rolled back: ${fsyncErr instanceof Error ? fsyncErr.message : String(fsyncErr)}`,
    );
  }
}

function estimateDeliveredDimensionsAndFps(probe: SourceProbeResult): {
  width: number;
  height: number;
  fps: number;
} {
  let w = probe.width;
  const h = probe.height;

  if (
    probe.sampleAspectRatio !== '1:1' &&
    probe.sampleAspectRatio !== 'N/A' &&
    /^\d+:\d+$/.test(probe.sampleAspectRatio)
  ) {
    const [numStr, denStr] = probe.sampleAspectRatio.split(':');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0 && num !== den) {
      w = Math.trunc((probe.width * num) / den / 2) * 2;
    }
  }

  const downscale = Math.min(1, 1920 / w, 1080 / h);
  const outWidth = Math.max(2, Math.floor((w * downscale) / 2) * 2);
  const outHeight = Math.max(2, Math.floor((h * downscale) / 2) * 2);
  const outFps = probe.fps > 60.01 ? 60 : probe.fps;
  return { width: outWidth, height: outHeight, fps: outFps };
}

export function buildVideoFilterChain(probe: SourceProbeResult): string {
  const filters: string[] = [];

  if (
    probe.sampleAspectRatio !== '1:1' &&
    probe.sampleAspectRatio !== 'N/A' &&
    /^\d+:\d+$/.test(probe.sampleAspectRatio)
  ) {
    const [numStr, denStr] = probe.sampleAspectRatio.split(':');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0 && num !== den) {
      filters.push("scale='trunc(iw*sar/2)*2':ih", 'setsar=1:1');
    }
  }

  filters.push(
    "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    'setsar=1:1',
  );

  if (probe.fps > 60.01) {
    filters.push('fps=fps=60');
  }

  if (probe.needsColorspaceConversion) {
    // Convert separately with full accuracy (no `fast=1` approximation) so mixed SDR primaries/TRC/matrix transform truly.
    filters.push(
      `colorspace=all=bt709:ispace=${probe.sourceColorSpace}:iprimaries=${probe.sourceColorPrimaries}:itrc=${probe.sourceColorTransfer}`,
    );
  }

  filters.push('format=yuv420p');
  return filters.join(',');
}

async function defaultEncodePass2(params: {
  inputPath: string;
  outputPath: string;
  probe: SourceProbeResult;
  pass1: LoudnormMeasurements;
  targetLufs: number;
  targetTpDbtp: number;
  targetLra: number;
  preset: string;
  crf: number;
  ffmpegBin: string;
}): Promise<{ normalizationType: 'linear' | 'dynamic' }> {
  const vf = buildVideoFilterChain(params.probe);
  const expectedDims = estimateDeliveredDimensionsAndFps(params.probe);
  const h264Level = computeRequiredH264Level(
    expectedDims.width,
    expectedDims.height,
    expectedDims.fps,
  );

  const loudnormArg = [
    `I=${params.targetLufs}`,
    `TP=${params.targetTpDbtp}`,
    `LRA=${params.targetLra}`,
    `measured_I=${params.pass1.inputI}`,
    `measured_LRA=${params.pass1.inputLra}`,
    `measured_TP=${params.pass1.inputTp}`,
    `measured_thresh=${params.pass1.inputThresh}`,
    `offset=${params.pass1.targetOffset}`,
    'linear=true',
    'print_format=json',
  ].join(':');

  const af = [
    'aresample=48000',
    'aformat=channel_layouts=stereo',
    `loudnorm=${loudnormArg}`,
    'aresample=48000',
  ].join(',');

  const { stderr } = await runFfmpegCommand(
    [
      '-y',
      '-hide_banner',
      '-nostats',
      '-v',
      'info',
      '-i',
      params.inputPath,
      '-map',
      `0:v:${params.probe.videoStreamIndex}`,
      '-map',
      `0:a:${params.probe.audioStreamIndex}`,
      '-sn',
      '-dn',
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      params.preset,
      '-crf',
      String(params.crf),
      '-profile:v',
      'high',
      '-level:v',
      h264Level,
      '-pix_fmt',
      'yuv420p',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-c:a',
      'aac',
      '-profile:a',
      'aac_low',
      '-ac',
      '2',
      '-ar',
      '48000',
      '-b:a',
      '192k',
      '-af',
      af,
      '-movflags',
      '+faststart',
      params.outputPath,
    ],
    { ffmpegBin: params.ffmpegBin },
  );

  const pass2Stats = parseLoudnormJson(stderr);
  return { normalizationType: pass2Stats.normalizationType };
}

function getPipelineOps(overrides?: PipelineOverrides, pythonBin?: string): PipelineOps {
  return {
    probeSource: overrides?.probeSource ?? probeSourceMedia,
    measureSource: overrides?.measureSource ?? measureSourceLoudness,
    encodePass2: overrides?.encodePass2 ?? defaultEncodePass2,
    remeasureAudio: overrides?.remeasureAudio ?? remeasureDeliveredAudio,
    verifyDelivered: overrides?.verifyDelivered ?? verifyDeliveredMp4,
    commitFs: {
      lstatSync: overrides?.commitFs?.lstatSync ?? defaultCommitFsOps.lstatSync,
      renameNoReplaceSync:
        overrides?.commitFs?.renameNoReplaceSync ??
        ((oldP, newP) => defaultRenameNoReplaceSync(oldP, newP, pythonBin)),
      renameSync: overrides?.commitFs?.renameSync ?? defaultCommitFsOps.renameSync,
      fsyncPath: overrides?.commitFs?.fsyncPath ?? defaultCommitFsOps.fsyncPath,
    },
    commitBatchDir: overrides?.commitBatchDir ?? defaultCommitBatchDir,
    cleanupRmSync: overrides?.cleanupRmSync ?? fs.rmSync,
  };
}

function isLufsWithinGate(integratedLufs: number): boolean {
  return (
    integratedLufs >= TARGET_INTEGRATED_LUFS - INTEGRATED_LUFS_TOLERANCE &&
    integratedLufs <= TARGET_INTEGRATED_LUFS + INTEGRATED_LUFS_TOLERANCE
  );
}

interface StagedPreparedItem {
  manifestItem: ManifestItem;
  report: PrepareMediaReportItem;
}

/**
 * Standardize a single item inside `stageFilesDir` via temporary work files in `tmpDir`.
 */
async function stageMediaItem(
  item: BatchPlanItem,
  context: {
    stageFilesDir: string;
    finalFilesDir: string;
    tmpDir: string;
    ops: PipelineOps;
    options?: PrepareMediaOptions;
  },
): Promise<StagedPreparedItem> {
  const parsedItem = BatchPlanItemSchema.safeParse(item);
  if (!parsedItem.success) {
    throw new SourceMediaValidationError(
      parsedItem.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const validItem = parsedItem.data;
  const resolvedInput = path.resolve(validItem.inputPath);
  if (!fs.existsSync(resolvedInput) || !fs.statSync(resolvedInput).isFile()) {
    throw new SourceMediaValidationError(`Input file does not exist: ${resolvedInput}`);
  }

  const ffmpegBin = context.options?.ffmpegBin ?? 'ffmpeg';
  const ffprobeBin = context.options?.ffprobeBin ?? 'ffprobe';
  const preset = context.options?.preset ?? 'medium';
  const crf = context.options?.crf ?? 19;
  const tpLadder = context.options?.tpRetryLadderDbtp ?? DEFAULT_RETRY_TP_LADDER_DBTP;

  const probe = await context.ops.probeSource(resolvedInput, {
    ...(validItem.videoStreamIndex !== undefined
      ? { videoStreamIndex: validItem.videoStreamIndex }
      : {}),
    ...(validItem.audioStreamIndex !== undefined
      ? { audioStreamIndex: validItem.audioStreamIndex }
      : {}),
    ...(validItem.assumeSdrColor !== undefined
      ? { assumeSdrColor: validItem.assumeSdrColor }
      : {}),
    ffprobeBin,
  });

  const targetLufs = TARGET_INTEGRATED_LUFS;
  const targetLra = 7;

  let pass1Stats: LoudnormMeasurements | null = null;
  let remeasured: RemeasuredAudioStats | null = null;
  let usedDynamicFallback = false;
  let attemptsUsed = 0;
  let finalTempMp4: string | null = null;

  for (let i = 0; i < tpLadder.length; i += 1) {
    const tpTarget = tpLadder[i]!;
    attemptsUsed = i + 1;

    const pass1 = await context.ops.measureSource(resolvedInput, {
      audioStreamIndex: probe.audioStreamIndex,
      targetLufs,
      targetTpDbtp: tpTarget,
      targetLra,
      ffmpegBin,
    });
    pass1Stats = pass1;

    const attemptMp4 = path.join(context.tmpDir, `attempt-${i}-${randomUUID().slice(0, 8)}.mp4`);
    const pass2Res = await context.ops.encodePass2({
      inputPath: resolvedInput,
      outputPath: attemptMp4,
      probe,
      pass1,
      targetLufs,
      targetTpDbtp: tpTarget,
      targetLra,
      preset,
      crf,
      ffmpegBin,
    });

    const stats = await context.ops.remeasureAudio(attemptMp4, {
      targetLufs,
      targetTpDbtp: tpTarget,
      targetLra,
      ffmpegBin,
    });

    usedDynamicFallback = pass2Res.normalizationType === 'dynamic';
    remeasured = stats;

    if (stats.truePeakDbtp <= MAX_TRUE_PEAK_DBTP) {
      if (!isLufsWithinGate(stats.integratedLufs)) {
        fs.rmSync(attemptMp4, { force: true });
        throw new MediaLoudnessError(
          `Remeasured integrated LUFS ${stats.integratedLufs} outside gate [${TARGET_INTEGRATED_LUFS - INTEGRATED_LUFS_TOLERANCE}, ${TARGET_INTEGRATED_LUFS + INTEGRATED_LUFS_TOLERANCE}]`,
        );
      }
      finalTempMp4 = attemptMp4;
      break;
    }

    fs.rmSync(attemptMp4, { force: true });
  }

  if (!finalTempMp4 || !remeasured || !pass1Stats) {
    throw new MediaLoudnessError(
      `Audio true peak exceeded ${MAX_TRUE_PEAK_DBTP} dBTP after ${attemptsUsed} attempts (last=${remeasured?.truePeakDbtp ?? 'none'} dBTP)`,
    );
  }

  const verifiedDeliverable = await context.ops.verifyDelivered(finalTempMp4, { ffprobeBin });
  const { sha256, bytes } = await computeFileSha256AndSize(finalTempMp4);

  const stageDestPath = path.join(context.stageFilesDir, `${sha256}.mp4`);
  fsyncPath(finalTempMp4);
  if (!fs.existsSync(stageDestPath)) {
    fs.renameSync(finalTempMp4, stageDestPath);
    fsyncPath(stageDestPath);
  } else {
    fs.rmSync(finalTempMp4, { force: true });
  }

  const lraDelta = Math.abs(remeasured.lraLu - pass1Stats.inputLra);
  const needsManualAudioReview =
    usedDynamicFallback || remeasured.lraLu > 12 || lraDelta > 4;

  const finalDestPath = path.join(context.finalFilesDir, `${sha256}.mp4`);

  const manifestItem: ManifestItem = {
    sourceKey: validItem.sourceKey,
    externalKey: validItem.externalKey,
    ...(validItem.series !== undefined ? { series: validItem.series } : {}),
    title: validItem.title,
    ...(validItem.order !== undefined ? { order: validItem.order } : {}),
    sha256,
    bytes,
    durationMs: verifiedDeliverable.durationMs,
    audio: {
      integratedLufs: remeasured.integratedLufs,
      truePeakDbtp: remeasured.truePeakDbtp,
      lraLu: remeasured.lraLu,
    },
  };

  return {
    manifestItem,
    report: {
      sourceKey: validItem.sourceKey,
      externalKey: validItem.externalKey,
      title: validItem.title,
      sha256,
      bytes,
      durationMs: verifiedDeliverable.durationMs,
      integratedLufs: remeasured.integratedLufs,
      truePeakDbtp: remeasured.truePeakDbtp,
      lraLu: remeasured.lraLu,
      usedDynamicFallback,
      needsManualAudioReview,
      attemptsUsed,
      outputFilePath: finalDestPath,
    },
  };
}

/**
 * Legacy helper for standalone single-item preparation directly into `filesDir`.
 */
export async function prepareMediaItem(
  item: BatchPlanItem,
  context: {
    filesDir: string;
    workDir: string;
    options?: PrepareMediaOptions;
  },
): Promise<{ manifestItem: ManifestItem; report: PrepareMediaReportItem }> {
  fs.mkdirSync(context.filesDir, { recursive: true });
  fs.mkdirSync(context.workDir, { recursive: true });
  const ops = getPipelineOps(context.options?.pipelineOverrides);
  const res = await stageMediaItem(item, {
    stageFilesDir: context.filesDir,
    finalFilesDir: context.filesDir,
    tmpDir: context.workDir,
    ops,
    ...(context.options !== undefined ? { options: context.options } : {}),
  });
  fsyncPath(context.filesDir);
  return res;
}

/**
 * Process an entire offline media batch atomically:
 * - Acquires a PID-checked exclusive lock in `outDir` (reclaiming stale locks from dead/crashed processes).
 * - Stages `files/<sha256>.mp4` + `manifest.json` completely inside a same-filesystem `stageDir`.
 * - Publishes the entire batch with a single directory rename `commitBatchDir(stageDir, batchDir)`.
 */
export async function prepareMediaBatch(
  planInput: BatchPlan,
  options?: PrepareMediaOptions,
): Promise<PrepareBatchResult> {
  const parsedPlan = BatchPlanSchema.safeParse(planInput);
  if (!parsedPlan.success) {
    throw new SourceMediaValidationError(
      parsedPlan.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
    );
  }
  const plan = parsedPlan.data;
  const pythonBin = resolvePythonBin(options?.pythonBin);
  const ops = getPipelineOps(options?.pipelineOverrides, pythonBin);

  const outDir = path.resolve(plan.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const lock = await acquireBatchLock(outDir, plan.batchId, pythonBin);
  const batchDir = path.join(outDir, plan.batchId);
  const finalFilesDir = path.join(batchDir, 'files');

  const stageDir = path.join(outDir, `.stage-${plan.batchId}-${process.pid}-${randomUUID().slice(0, 8)}`);
  const stageFilesDir = path.join(stageDir, 'files');
  const tmpDir = path.join(outDir, `.tmp-${plan.batchId}-${process.pid}-${randomUUID().slice(0, 8)}`);

  let tmpDirCleaned = false;
  let stageDirPublished = false;
  try {
    try {
      if (pathExistsNoFollow(batchDir, ops.commitFs.lstatSync)) {
        throw new SourceMediaValidationError(
          `Target batch directory already exists and will not be overwritten: ${batchDir} (re-run with a new batchId)`,
        );
      }

      fs.mkdirSync(stageFilesDir, { recursive: true });
      fs.mkdirSync(tmpDir, { recursive: true });

      const stagedItems: StagedPreparedItem[] = [];
      for (const item of plan.items) {
        const staged = await stageMediaItem(item, {
          stageFilesDir,
          finalFilesDir,
          tmpDir,
          ops,
          ...(options !== undefined ? { options } : {}),
        });
        stagedItems.push(staged);
      }

      const candidateManifest = {
        manifestVersion: MANIFEST_VERSION,
        batchId: plan.batchId,
        profile: MEDIA_PROFILE_SDR_V1,
        items: stagedItems.map((s) => s.manifestItem),
      };

      const validatedManifest = parseMediaManifest(candidateManifest);
      if (!validatedManifest.ok) {
        throw new MediaDeliverableError(
          `Generated manifest failed schema check: ${validatedManifest.error}`,
        );
      }

      const stagedManifestPath = path.join(stageDir, 'manifest.json');
      const manifestFd = fs.openSync(
        stagedManifestPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o644,
      );
      try {
        fs.writeFileSync(manifestFd, `${JSON.stringify(validatedManifest.value, null, 2)}\n`, 'utf8');
        fs.fsyncSync(manifestFd);
      } finally {
        fs.closeSync(manifestFd);
      }

      fsyncPath(stageFilesDir);
      fsyncPath(stageDir);

      // Clean scratch temp dir BEFORE publishing so cleanup EBUSY never fails an already-committed batch.
      ops.cleanupRmSync(tmpDir, { recursive: true, force: true });
      tmpDirCleaned = true;

      ops.commitBatchDir(stageDir, batchDir, ops.commitFs);
      stageDirPublished = true;

      return {
        batchDir,
        manifestPath: path.join(batchDir, 'manifest.json'),
        manifest: validatedManifest.value,
        itemReports: stagedItems.map((s) => s.report),
      };
    } finally {
      if (!tmpDirCleaned) {
        try {
          ops.cleanupRmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Best-effort abort cleanup; preserve primary error and guarantee outer lock release
        }
      }
      if (!stageDirPublished) {
        try {
          ops.cleanupRmSync(stageDir, { recursive: true, force: true });
        } catch {
          // Best-effort abort cleanup; preserve primary error and guarantee outer lock release
        }
      }
    }
  } finally {
    await lock.release();
  }
}

export type { AssumeSdrColor };
