import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const TARGET_INTEGRATED_LUFS = -16;
export const LOUDNESS_TOLERANCE_LU = 1.0;
export const MAX_TRUE_PEAK_DBTP = -1.5;

export class MediaLoudnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaLoudnessError';
  }
}

export interface MeasuredAudioLoudness {
  integratedLufs: number;
  truePeakDbtp: number;
  lraLu: number;
}

function parseFiniteMetric(raw: unknown, fieldName: string): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) {
    throw new MediaLoudnessError(
      `Invalid or non-finite loudnorm metric "${fieldName}": ${JSON.stringify(raw)} (silent or unreadable audio)`,
    );
  }
  return num;
}

function parseLoudnormMeasurement(stderr: string): MeasuredAudioLoudness {
  const matches = [...stderr.matchAll(/\{[\s\S]*?"input_i"[\s\S]*?\}/g)];
  const lastMatch = matches.at(-1)?.[0];
  if (!lastMatch) {
    throw new MediaLoudnessError('FFmpeg loudnorm filter did not emit JSON measurement output');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(lastMatch) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new MediaLoudnessError(`Failed to parse FFmpeg loudnorm JSON: ${msg}`);
  }

  const inputI = parseFiniteMetric(parsed.input_i, 'input_i');
  const inputTp = parseFiniteMetric(parsed.input_tp, 'input_tp');
  const inputLra = parseFiniteMetric(parsed.input_lra, 'input_lra');

  return {
    integratedLufs: Number(inputI.toFixed(2)),
    truePeakDbtp: Number(inputTp.toFixed(2)),
    lraLu: Number(inputLra.toFixed(2)),
  };
}

/**
 * Run a full decode loudness measurement pass on a delivered MP4 audio stream
 * using FFmpeg's `loudnorm` filter (`print_format=json`).
 */
export async function measureDeliveredAudioLoudness(
  mp4Path: string,
  options?: { ffmpegBin?: string; timeoutMs?: number },
): Promise<MeasuredAudioLoudness> {
  const ffmpegBin = options?.ffmpegBin ?? 'ffmpeg';
  let stderr: string;
  try {
    const res = await execFileAsync(
      ffmpegBin,
      [
        '-hide_banner',
        '-nostats',
        '-v',
        'info',
        '-i',
        mp4Path,
        '-vn',
        '-sn',
        '-dn',
        '-map',
        '0:a:0',
        '-af',
        'loudnorm=I=-16:TP=-2:LRA=11:print_format=json',
        '-f',
        'null',
        '-',
      ],
      { timeout: options?.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    stderr = res.stderr;
  } catch (err) {
    const e = err as Error & { stderr?: string };
    const detail = e.stderr ? `: ${e.stderr.slice(-800)}` : '';
    throw new MediaLoudnessError(`ffmpeg loudness pass failed for ${mp4Path} (${e.message})${detail}`);
  }

  return parseLoudnormMeasurement(stderr);
}

/** Verify integrated loudness (`-16 ± 1 LUFS`) and True Peak (`<= -1.5 dBTP`). */
export function assertAudioLoudnessWithinSpec(stats: MeasuredAudioLoudness): void {
  if (Math.abs(stats.integratedLufs - TARGET_INTEGRATED_LUFS) > LOUDNESS_TOLERANCE_LU) {
    throw new MediaLoudnessError(
      `Integrated loudness ${stats.integratedLufs} LUFS is outside target ${TARGET_INTEGRATED_LUFS} ± ${LOUDNESS_TOLERANCE_LU} LU`,
    );
  }
  if (stats.truePeakDbtp > MAX_TRUE_PEAK_DBTP) {
    throw new MediaLoudnessError(
      `Audio true peak ${stats.truePeakDbtp} dBTP exceeds safety ceiling ${MAX_TRUE_PEAK_DBTP} dBTP`,
    );
  }
}
