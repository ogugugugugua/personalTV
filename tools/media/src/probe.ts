import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { MediaDeliverableError, SourceMediaValidationError } from './errors.js';

const execFileAsync = promisify(execFile);

export type AssumeSdrColor = 'bt709';
export type FilterColorspace = 'bt709' | 'fcc' | 'bt470bg' | 'smpte170m' | 'smpte240m';
export type FilterColorPrimaries = 'bt709' | 'bt470m' | 'bt470bg' | 'smpte170m' | 'smpte240m';
export type FilterColorTrc =
  | 'bt709'
  | 'bt470m'
  | 'bt470bg'
  | 'smpte170m'
  | 'smpte240m'
  | 'iec61966-2-1';

export interface SourceProbeResult {
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  sampleAspectRatio: string;
  videoStreamIndex: number;
  audioStreamIndex: number;
  needsColorspaceConversion: boolean;
  sourceColorSpace: FilterColorspace;
  sourceColorPrimaries: FilterColorPrimaries;
  sourceColorTransfer: FilterColorTrc;
}

export interface DeliveredMp4ProbeResult {
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  level: number;
  videoCodec: 'h264';
  pixFmt: 'yuv420p';
  audioCodec: 'aac';
  audioProfile: 'LC';
  audioSampleRate: 48000;
  audioChannels: 2;
  moovOffset: number;
  mdatOffset: number;
}

interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  level?: number;
  pix_fmt?: string;
  width?: number;
  height?: number;
  sample_aspect_ratio?: string;
  field_order?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  bits_per_raw_sample?: string;
  sample_rate?: string;
  channels?: number;
}

interface FfprobeFrame {
  stream_index?: number;
  media_type?: string;
  interlaced_frame?: number;
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    tags?: {
      major_brand?: string;
      compatible_brands?: string;
    };
  };
  streams?: FfprobeStream[];
  frames?: FfprobeFrame[];
}

const ALLOWED_MP4_MAJOR_BRANDS = new Set([
  'isom',
  'iso2',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
]);

const HDR_COLOR_TAGS = new Set([
  'smpte2084',
  'arib-std-b67',
  'smpte428',
  'bt2020',
  'bt2020nc',
  'bt2020ncl',
  'bt2020c',
  'ictcp',
  'smpte431',
  'smpte432',
]);

const KNOWN_SDR_COLOR_TAGS = new Set([
  'bt709',
  'smpte170m',
  'bt470bg',
  'bt470m',
  'smpte240m',
  'fcc',
  'iec61966-2-1',
]);

const HIGH_BIT_DEPTH_PIX_FMT_RE = /(10|12|14|16)(le|be)?$|p010|p012|yuv420p10/i;

export function computeRequiredH264Level(
  width: number,
  height: number,
  fps: number,
): '4.1' | '4.2' {
  const macroblocksPerFrame = Math.ceil(width / 16) * Math.ceil(height / 16);
  const macroblocksPerSec = macroblocksPerFrame * fps;
  // H.264 Level 4.1 caps at 8,192 MBs/frame and 245,760 MBs/sec (1080p@30); 1080p@60 requires Level 4.2.
  return macroblocksPerFrame <= 8_192 && macroblocksPerSec <= 245_760 ? '4.1' : '4.2';
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw || !raw.includes('/')) return 0;
  const [numStr, denStr] = raw.split('/');
  const num = Number(numStr);
  const den = Number(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
  return num / den;
}

function isMissingColorTag(tag: string | undefined): boolean {
  if (!tag) return true;
  const norm = tag.trim().toLowerCase();
  return norm === '' || norm === 'unknown' || norm === 'unspecified' || norm === 'reserved';
}

function resolveColorComponent(
  label: string,
  rawValue: string | undefined,
  assumeSdrColor: AssumeSdrColor | undefined,
): string {
  const value = rawValue?.trim().toLowerCase();
  if (value && HDR_COLOR_TAGS.has(value)) {
    throw new SourceMediaValidationError(
      `HDR source disallowed (${label}="${value}"); Phase 1 hardware only supports 8-bit SDR`,
    );
  }
  if (isMissingColorTag(value)) {
    if (assumeSdrColor === 'bt709') {
      return 'bt709';
    }
    throw new SourceMediaValidationError(
      `Ambiguous or missing SDR ${label}="${value ?? 'missing'}"; pass --assume-sdr-color bt709 only after confirming source is 8-bit SDR`,
    );
  }
  if (!KNOWN_SDR_COLOR_TAGS.has(value!)) {
    throw new SourceMediaValidationError(`Unsupported ${label}="${value}" for SDR normalization`);
  }
  return value!;
}

function mapColorspaceTag(tag: string): FilterColorspace {
  switch (tag) {
    case 'bt709':
    case 'iec61966-2-1':
      return 'bt709';
    case 'bt470bg':
      return 'bt470bg';
    case 'smpte170m':
      return 'smpte170m';
    case 'smpte240m':
      return 'smpte240m';
    case 'fcc':
    case 'bt470m':
      return 'fcc';
    default:
      return 'bt709';
  }
}

function mapPrimariesTag(tag: string): FilterColorPrimaries {
  switch (tag) {
    case 'bt709':
    case 'iec61966-2-1':
      return 'bt709';
    case 'bt470m':
    case 'fcc':
      return 'bt470m';
    case 'bt470bg':
      return 'bt470bg';
    case 'smpte170m':
      return 'smpte170m';
    case 'smpte240m':
      return 'smpte240m';
    default:
      return 'bt709';
  }
}

function mapTransferTag(tag: string): FilterColorTrc {
  switch (tag) {
    case 'bt709':
      return 'bt709';
    case 'bt470m':
    case 'fcc':
      return 'bt470m';
    case 'bt470bg':
      return 'bt470bg';
    case 'smpte170m':
      return 'smpte170m';
    case 'smpte240m':
      return 'smpte240m';
    case 'iec61966-2-1':
      return 'iec61966-2-1';
    default:
      return 'bt709';
  }
}

async function runFfprobeArgs(args: readonly string[], ffprobeBin: string): Promise<FfprobeOutput> {
  let stdout: string;
  try {
    const res = await execFileAsync(ffprobeBin, [...args], {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`ffprobe failed: ${msg}`);
  }

  try {
    return JSON.parse(stdout) as FfprobeOutput;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON from ffprobe: ${msg}`);
  }
}

async function inspectSelectedVideoFrames(
  filePath: string,
  videoStreamIndex: number,
  ffprobeBin: string,
): Promise<FfprobeFrame[]> {
  const out = await runFfprobeArgs(
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-select_streams',
      `v:${videoStreamIndex}`,
      '-show_frames',
      '-read_intervals',
      '%+#5',
      filePath,
    ],
    ffprobeBin,
  );
  return (out.frames ?? []).filter((f) => f.media_type === 'video' || f.interlaced_frame !== undefined);
}

/**
 * Validate source media before transcoding:
 * - Enumerates streams first, then decodes frames specifically for the selected video stream (`v:<idx>`).
 * - Rejects HDR, >=10-bit pixel formats, interlaced frames, and ambiguous/missing SDR color tags
 *   (unless explicit `assumeSdrColor: 'bt709'` is provided for missing tags only).
 * - Preserves separate matrix (`ispace`), primaries (`iprimaries`), and transfer (`itrc`) tags.
 */
export async function probeSourceMedia(
  inputPath: string,
  options?: {
    videoStreamIndex?: number;
    audioStreamIndex?: number;
    assumeSdrColor?: AssumeSdrColor;
    ffprobeBin?: string;
  },
): Promise<SourceProbeResult> {
  const videoStreamIndex = options?.videoStreamIndex ?? 0;
  const audioStreamIndex = options?.audioStreamIndex ?? 0;
  const ffprobeBin = options?.ffprobeBin ?? 'ffprobe';

  let parsed: FfprobeOutput;
  try {
    parsed = await runFfprobeArgs(
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', inputPath],
      ffprobeBin,
    );
  } catch (err) {
    throw new SourceMediaValidationError(err instanceof Error ? err.message : String(err));
  }

  const streams = parsed.streams ?? [];
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');

  const video = videoStreams[videoStreamIndex];
  if (!video) {
    throw new SourceMediaValidationError(
      `Missing video stream index ${videoStreamIndex} (found ${videoStreams.length} video streams)`,
    );
  }

  const audio = audioStreams[audioStreamIndex];
  if (!audio) {
    throw new SourceMediaValidationError(
      `Missing audio stream index ${audioStreamIndex} (found ${audioStreams.length} audio streams)`,
    );
  }

  const pixFmt = video.pix_fmt ?? '';
  if (HIGH_BIT_DEPTH_PIX_FMT_RE.test(pixFmt)) {
    throw new SourceMediaValidationError(
      `Unsupported high-bit-depth pixel format "${pixFmt}"; only 8-bit SDR sources are accepted`,
    );
  }
  if (video.bits_per_raw_sample !== undefined) {
    const bits = Number(video.bits_per_raw_sample);
    if (Number.isFinite(bits) && bits > 8) {
      throw new SourceMediaValidationError(
        `Unsupported bits_per_raw_sample=${bits}; only 8-bit SDR sources are accepted`,
      );
    }
  }

  if (
    video.field_order !== undefined &&
    video.field_order !== 'progressive' &&
    video.field_order !== 'unknown'
  ) {
    throw new SourceMediaValidationError(
      `Interlaced or non-progressive source disallowed (field_order="${video.field_order}")`,
    );
  }

  let videoFrames: FfprobeFrame[];
  try {
    videoFrames = await inspectSelectedVideoFrames(inputPath, videoStreamIndex, ffprobeBin);
  } catch (err) {
    throw new SourceMediaValidationError(err instanceof Error ? err.message : String(err));
  }
  if (videoFrames.length === 0) {
    throw new SourceMediaValidationError(
      `Unable to decode video frames from stream v:${videoStreamIndex} for progressive verification`,
    );
  }
  if (videoFrames.some((f) => f.interlaced_frame !== 0)) {
    throw new SourceMediaValidationError(
      `Source stream v:${videoStreamIndex} contains interlaced frames (progressive required)`,
    );
  }

  const resolvedPrimaries = resolveColorComponent(
    'color_primaries',
    video.color_primaries,
    options?.assumeSdrColor,
  );
  const resolvedTransfer = resolveColorComponent(
    'color_transfer',
    video.color_transfer,
    options?.assumeSdrColor,
  );
  const resolvedSpace = resolveColorComponent(
    'color_space',
    video.color_space,
    options?.assumeSdrColor,
  );

  const needsColorspaceConversion =
    resolvedPrimaries !== 'bt709' ||
    resolvedTransfer !== 'bt709' ||
    resolvedSpace !== 'bt709';

  const width = video.width ?? 0;
  const height = video.height ?? 0;
  if (width <= 0 || height <= 0) {
    throw new SourceMediaValidationError(`Invalid source video dimensions ${width}x${height}`);
  }

  const fps = parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new SourceMediaValidationError(
      `Invalid source video fps "${video.avg_frame_rate ?? video.r_frame_rate ?? 'missing'}"`,
    );
  }

  const durationSec = Number(parsed.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new SourceMediaValidationError(
      `Invalid source duration "${parsed.format?.duration ?? 'missing'}"`,
    );
  }

  return {
    durationMs: Math.round(durationSec * 1000),
    width,
    height,
    fps,
    sampleAspectRatio: video.sample_aspect_ratio ?? '1:1',
    videoStreamIndex,
    audioStreamIndex,
    needsColorspaceConversion,
    sourceColorSpace: mapColorspaceTag(resolvedSpace),
    sourceColorPrimaries: mapPrimariesTag(resolvedPrimaries),
    sourceColorTransfer: mapTransferTag(resolvedTransfer),
  };
}

/** Inspect top-level ISO BMFF MP4 boxes to confirm `moov` appears before `mdat` (+faststart). */
export function inspectMp4FaststartAtoms(filePath: string): {
  moovOffset: number;
  mdatOffset: number;
} {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    const header = Buffer.alloc(16);
    let offset = 0;
    let moovOffset: number | null = null;
    let mdatOffset: number | null = null;

    while (offset + 8 <= fileSize) {
      const bytesRead = fs.readSync(fd, header, 0, 16, offset);
      if (bytesRead < 8) break;
      const size32 = header.readUInt32BE(0);
      const atomType = header.toString('ascii', 4, 8);

      let boxSize: number;
      if (size32 === 1) {
        if (bytesRead < 16) {
          throw new MediaDeliverableError(`Truncated extended MP4 atom header at offset ${offset}`);
        }
        const bigSize = header.readBigUInt64BE(8);
        if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new MediaDeliverableError(`MP4 atom size overflow at offset ${offset}`);
        }
        boxSize = Number(bigSize);
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      } else {
        boxSize = size32;
      }

      if (boxSize < 8 || offset + boxSize > fileSize) {
        throw new MediaDeliverableError(
          `Corrupt MP4 atom "${atomType}" size=${boxSize} at offset ${offset}`,
        );
      }

      if (atomType === 'moov' && moovOffset === null) {
        moovOffset = offset;
      } else if (atomType === 'mdat' && mdatOffset === null) {
        mdatOffset = offset;
      }

      offset += boxSize;
    }

    if (moovOffset === null || mdatOffset === null) {
      throw new MediaDeliverableError(
        `Delivered MP4 missing required atoms (moov=${moovOffset}, mdat=${mdatOffset})`,
      );
    }
    if (moovOffset >= mdatOffset) {
      throw new MediaDeliverableError(
        `Delivered MP4 is not faststart (moov=${moovOffset} >= mdat=${mdatOffset})`,
      );
    }

    return { moovOffset, mdatOffset };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Verify the produced deliverable MP4 strictly conforms to N100 hardware playback baseline
 * (`edge-daemon` `probeMediaFile` rules + H.264 Level >= required level + `moov` before `mdat`).
 */
export async function verifyDeliveredMp4(
  filePath: string,
  options?: { ffprobeBin?: string },
): Promise<DeliveredMp4ProbeResult> {
  const ffprobeBin = options?.ffprobeBin ?? 'ffprobe';
  const { moovOffset, mdatOffset } = inspectMp4FaststartAtoms(filePath);

  let parsed: FfprobeOutput;
  let decodedFrames: FfprobeFrame[];
  try {
    parsed = await runFfprobeArgs(
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      ffprobeBin,
    );
    decodedFrames = await inspectSelectedVideoFrames(filePath, 0, ffprobeBin);
  } catch (err) {
    throw new MediaDeliverableError(err instanceof Error ? err.message : String(err));
  }

  const formatNames = (parsed.format?.format_name ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!formatNames.includes('mp4')) {
    throw new MediaDeliverableError(
      `Delivered container format "${parsed.format?.format_name ?? 'unknown'}", expected mp4`,
    );
  }

  const majorBrand = parsed.format?.tags?.major_brand;
  const compatibleBrands = parsed.format?.tags?.compatible_brands ?? '';
  if (
    !majorBrand ||
    majorBrand.trim() === 'qt' ||
    (!ALLOWED_MP4_MAJOR_BRANDS.has(majorBrand) &&
      !compatibleBrands.includes('mp41') &&
      !compatibleBrands.includes('mp42'))
  ) {
    throw new MediaDeliverableError(
      `Delivered container major_brand "${majorBrand ?? 'missing'}" invalid (MP4/ISOBMFF required)`,
    );
  }

  const streams = parsed.streams ?? [];
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  if (videoStreams.length !== 1 || audioStreams.length !== 1) {
    throw new MediaDeliverableError(
      `Expected exactly 1 video and 1 audio stream in deliverable, got ${videoStreams.length}v/${audioStreams.length}a`,
    );
  }

  const video = videoStreams[0]!;
  const audio = audioStreams[0]!;

  if (video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p') {
    throw new MediaDeliverableError(
      `Delivered video must be h264 yuv420p, got ${video.codec_name ?? 'unknown'}/${video.pix_fmt ?? 'unknown'}`,
    );
  }
  if (video.bits_per_raw_sample !== undefined && video.bits_per_raw_sample !== '8') {
    throw new MediaDeliverableError(
      `Delivered video bits_per_raw_sample=${video.bits_per_raw_sample}, expected 8`,
    );
  }
  if (video.field_order !== undefined && video.field_order !== 'progressive') {
    throw new MediaDeliverableError(
      `Delivered video field_order="${video.field_order}", expected progressive`,
    );
  }
  if (decodedFrames.length === 0 || decodedFrames.some((f) => f.interlaced_frame !== 0)) {
    throw new MediaDeliverableError('Delivered video failed progressive decoded-frame verification');
  }
  if (video.sample_aspect_ratio !== '1:1') {
    throw new MediaDeliverableError(
      `Delivered sample_aspect_ratio="${video.sample_aspect_ratio ?? 'missing'}", expected 1:1`,
    );
  }

  const width = video.width ?? 0;
  const height = video.height ?? 0;
  if (width <= 0 || height <= 0 || width > 1920 || height > 1080 || width % 2 !== 0 || height % 2 !== 0) {
    throw new MediaDeliverableError(
      `Delivered video dimensions ${width}x${height} invalid (must be even, <= 1920x1080)`,
    );
  }

  const fps = parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate);
  if (!Number.isFinite(fps) || fps <= 0 || fps > 60) {
    throw new MediaDeliverableError(`Delivered fps ${fps} out of range (0, 60]`);
  }

  const requiredLevelStr = computeRequiredH264Level(width, height, fps);
  const requiredLevelNum = requiredLevelStr === '4.1' ? 41 : 42;
  const level = video.level ?? 0;
  if (level < requiredLevelNum) {
    throw new MediaDeliverableError(
      `Delivered H.264 level ${level} below required ${requiredLevelNum} (Level ${requiredLevelStr}) for ${width}x${height}@${fps}fps`,
    );
  }

  if (
    video.color_primaries !== 'bt709' ||
    video.color_transfer !== 'bt709' ||
    video.color_space !== 'bt709'
  ) {
    throw new MediaDeliverableError(
      `Delivered colorspace must be bt709/bt709/bt709, got ${video.color_primaries}/${video.color_transfer}/${video.color_space}`,
    );
  }

  if (audio.codec_name !== 'aac' || audio.profile !== 'LC') {
    throw new MediaDeliverableError(
      `Delivered audio must be AAC-LC, got ${audio.codec_name ?? 'unknown'}/${audio.profile ?? 'missing'}`,
    );
  }
  const sampleRate = Number(audio.sample_rate);
  const channels = audio.channels ?? 0;
  if (sampleRate !== 48_000 || channels !== 2) {
    throw new MediaDeliverableError(
      `Delivered audio must be 48000Hz stereo, got ${sampleRate}Hz ${channels}ch`,
    );
  }

  const durationSec = Number(parsed.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new MediaDeliverableError(`Invalid delivered duration "${parsed.format?.duration ?? 'missing'}"`);
  }

  return {
    durationMs: Math.round(durationSec * 1000),
    width,
    height,
    fps,
    level,
    videoCodec: 'h264',
    pixFmt: 'yuv420p',
    audioCodec: 'aac',
    audioProfile: 'LC',
    audioSampleRate: 48_000,
    audioChannels: 2,
    moovOffset,
    mdatOffset,
  };
}
