import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class MediaProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaProbeError';
  }
}

export interface ProbedMediaInfo {
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  pixFmt: string;
  audioCodec: string;
  audioProfile: string;
  audioSampleRate: number;
  audioChannels: number;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  profile?: string;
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

function parseFrameRate(raw: string | undefined): number {
  if (!raw || !raw.includes('/')) return 0;
  const [numStr, denStr] = raw.split('/');
  const num = Number(numStr);
  const den = Number(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
  return num / den;
}

/**
 * Validate delivered MP4 against Phase 1 hardware baseline:
 * - True ISO BMFF MP4 container (`format_name` includes `mp4`, `major_brand` is MP4/ISOBMFF, rejects QuickTime `qt`)
 * - 1 progressive H.264 8-bit `yuv420p` stream (both header `field_order` and decoded frames `interlaced_frame === 0`)
 * - Square pixels (`1:1`), `<= 1920x1080`, `<= 60fps`
 * - Strict BT.709 SDR metadata (`color_primaries`, `color_transfer`, `color_space` all `'bt709'`)
 * - 1 AAC-LC stereo 48kHz audio stream
 */
export async function probeMediaFile(
  filePath: string,
  options?: {
    expectedDurationMs?: number;
    ffprobeBin?: string;
  },
): Promise<ProbedMediaInfo> {
  const ffprobeBin = options?.ffprobeBin ?? 'ffprobe';

  let stdout: string;
  try {
    const res = await execFileAsync(
      ffprobeBin,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        '-show_frames',
        '-read_intervals',
        '%+#5',
        filePath,
      ],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
    );
    stdout = res.stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new MediaProbeError(`ffprobe failed for ${filePath}: ${msg}`);
  }

  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(stdout) as FfprobeOutput;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new MediaProbeError(`Invalid JSON from ffprobe for ${filePath}: ${msg}`);
  }

  const formatNames = (parsed.format?.format_name ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!formatNames.includes('mp4')) {
    throw new MediaProbeError(
      `Unsupported container format "${parsed.format?.format_name ?? 'unknown'}", expected mp4`,
    );
  }

  const majorBrand = parsed.format?.tags?.major_brand;
  const compatibleBrands = parsed.format?.tags?.compatible_brands ?? '';
  if (!majorBrand || majorBrand.trim() === 'qt' || (!ALLOWED_MP4_MAJOR_BRANDS.has(majorBrand) && !compatibleBrands.includes('mp41') && !compatibleBrands.includes('mp42'))) {
    throw new MediaProbeError(
      `Unsupported container major_brand "${majorBrand ?? 'missing'}" (expected MP4/ISOBMFF, QuickTime MOV disallowed)`,
    );
  }

  const streams = parsed.streams ?? [];
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');

  if (videoStreams.length !== 1) {
    throw new MediaProbeError(`Expected exactly 1 video stream, got ${videoStreams.length}`);
  }
  if (audioStreams.length !== 1) {
    throw new MediaProbeError(`Expected exactly 1 audio stream, got ${audioStreams.length}`);
  }

  const video = videoStreams[0]!;
  const audio = audioStreams[0]!;

  if (video.codec_name !== 'h264') {
    throw new MediaProbeError(`Unsupported video codec "${video.codec_name ?? 'unknown'}", expected h264`);
  }
  if (video.pix_fmt !== 'yuv420p') {
    throw new MediaProbeError(`Unsupported pixel format "${video.pix_fmt ?? 'unknown'}", expected yuv420p`);
  }
  if (video.bits_per_raw_sample !== undefined && video.bits_per_raw_sample !== '8') {
    throw new MediaProbeError(
      `Unsupported bits_per_raw_sample "${video.bits_per_raw_sample}", expected 8-bit SDR`,
    );
  }
  if (
    video.field_order !== undefined &&
    video.field_order !== 'progressive' &&
    video.field_order !== 'unknown'
  ) {
    throw new MediaProbeError(
      `Interlaced or non-progressive video disallowed (field_order="${video.field_order}")`,
    );
  }
  const decodedVideoFrames = (parsed.frames ?? []).filter((f) => f.media_type === 'video');
  if (decodedVideoFrames.length === 0) {
    throw new MediaProbeError('Unable to inspect decoded video frames for progressive scan verification');
  }
  if (decodedVideoFrames.some((f) => f.interlaced_frame !== 0)) {
    throw new MediaProbeError('Decoded video frames are interlaced (expected progressive interlaced_frame=0)');
  }
  if (video.sample_aspect_ratio !== '1:1') {
    throw new MediaProbeError(
      `Non-square pixel sample_aspect_ratio "${video.sample_aspect_ratio ?? 'missing'}", expected 1:1`,
    );
  }

  const width = video.width ?? 0;
  const height = video.height ?? 0;
  if (width <= 0 || height <= 0 || width > 1920 || height > 1080) {
    throw new MediaProbeError(`Invalid video dimensions ${width}x${height} (must be <= 1920x1080)`);
  }

  const fps = parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate);
  if (!Number.isFinite(fps) || fps <= 0 || fps > 60) {
    throw new MediaProbeError(`Invalid video fps ${fps} (must be in (0, 60])`);
  }

  if (video.color_primaries !== 'bt709') {
    throw new MediaProbeError(
      `Strict BT.709 color_primaries required, got "${video.color_primaries ?? 'missing'}"`,
    );
  }
  if (video.color_transfer !== 'bt709') {
    throw new MediaProbeError(
      `Strict BT.709 color_transfer required, got "${video.color_transfer ?? 'missing'}"`,
    );
  }
  if (video.color_space !== 'bt709') {
    throw new MediaProbeError(
      `Strict BT.709 color_space required, got "${video.color_space ?? 'missing'}"`,
    );
  }

  if (audio.codec_name !== 'aac') {
    throw new MediaProbeError(`Unsupported audio codec "${audio.codec_name ?? 'unknown'}", expected aac`);
  }
  if (audio.profile !== 'LC') {
    throw new MediaProbeError(
      `Unsupported AAC profile "${audio.profile ?? 'missing'}", expected LC (AAC-LC)`,
    );
  }
  const sampleRate = Number(audio.sample_rate);
  if (sampleRate !== 48_000) {
    throw new MediaProbeError(`Unsupported audio sample_rate ${sampleRate}, expected 48000`);
  }
  const channels = audio.channels ?? 0;
  if (channels !== 2) {
    throw new MediaProbeError(`Unsupported audio channels ${channels}, expected 2`);
  }

  const durationSec = Number(parsed.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new MediaProbeError(`Invalid container duration "${parsed.format?.duration ?? 'missing'}"`);
  }
  const durationMs = Math.round(durationSec * 1000);
  if (options?.expectedDurationMs !== undefined) {
    const toleranceMs = Math.max(2_000, Math.round(options.expectedDurationMs * 0.02));
    if (Math.abs(durationMs - options.expectedDurationMs) > toleranceMs) {
      throw new MediaProbeError(
        `Probed duration ${durationMs}ms deviates beyond ${toleranceMs}ms from manifest ${options.expectedDurationMs}ms`,
      );
    }
  }

  return {
    durationMs,
    width,
    height,
    fps,
    videoCodec: video.codec_name,
    pixFmt: video.pix_fmt,
    audioCodec: audio.codec_name,
    audioProfile: audio.profile,
    audioSampleRate: sampleRate,
    audioChannels: channels,
  };
}
