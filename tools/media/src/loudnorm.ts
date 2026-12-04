import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MediaLoudnessError } from './errors.js';

const execFileAsync = promisify(execFile);

export interface LoudnormMeasurements {
  inputI: number;
  inputTp: number;
  inputLra: number;
  inputThresh: number;
  outputI: number;
  outputTp: number;
  outputLra: number;
  outputThresh: number;
  targetOffset: number;
  normalizationType: 'linear' | 'dynamic';
}

export interface RemeasuredAudioStats {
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

/**
 * Parse the last JSON block emitted by FFmpeg `loudnorm=print_format=json` from stderr.
 */
export function parseLoudnormJson(stderr: string): LoudnormMeasurements {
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

  const normTypeRaw = String(parsed.normalization_type ?? '').trim().toLowerCase();
  if (normTypeRaw !== 'linear' && normTypeRaw !== 'dynamic') {
    throw new MediaLoudnessError(
      `Unexpected loudnorm normalization_type "${String(parsed.normalization_type ?? '')}"`,
    );
  }

  return {
    inputI: parseFiniteMetric(parsed.input_i, 'input_i'),
    inputTp: parseFiniteMetric(parsed.input_tp, 'input_tp'),
    inputLra: parseFiniteMetric(parsed.input_lra, 'input_lra'),
    inputThresh: parseFiniteMetric(parsed.input_thresh, 'input_thresh'),
    outputI: parseFiniteMetric(parsed.output_i, 'output_i'),
    outputTp: parseFiniteMetric(parsed.output_tp, 'output_tp'),
    outputLra: parseFiniteMetric(parsed.output_lra, 'output_lra'),
    outputThresh: parseFiniteMetric(parsed.output_thresh, 'output_thresh'),
    targetOffset: parseFiniteMetric(parsed.target_offset, 'target_offset'),
    normalizationType: normTypeRaw,
  };
}

export async function runFfmpegCommand(
  args: readonly string[],
  options?: { ffmpegBin?: string; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  const ffmpegBin = options?.ffmpegBin ?? 'ffmpeg';
  try {
    return await execFileAsync(ffmpegBin, [...args], {
      timeout: options?.timeoutMs ?? 600_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as Error & { stderr?: string };
    const detail = e.stderr ? `\n${e.stderr.slice(-1500)}` : '';
    throw new MediaLoudnessError(`ffmpeg failed (${e.message})${detail}`);
  }
}

export async function measureSourceLoudness(
  inputPath: string,
  options: {
    audioStreamIndex: number;
    targetLufs: number;
    targetTpDbtp: number;
    targetLra: number;
    ffmpegBin?: string;
  },
): Promise<LoudnormMeasurements> {
  const af = [
    'aresample=48000',
    'aformat=channel_layouts=stereo',
    `loudnorm=I=${options.targetLufs}:TP=${options.targetTpDbtp}:LRA=${options.targetLra}:print_format=json`,
  ].join(',');

  const { stderr } = await runFfmpegCommand(
    [
      '-hide_banner',
      '-nostats',
      '-v',
      'info',
      '-i',
      inputPath,
      '-vn',
      '-sn',
      '-dn',
      '-map',
      `0:a:${options.audioStreamIndex}`,
      '-af',
      af,
      '-f',
      'null',
      '-',
    ],
    options.ffmpegBin !== undefined ? { ffmpegBin: options.ffmpegBin } : undefined,
  );

  return parseLoudnormJson(stderr);
}

/**
 * Full decode pass on final delivered MP4 audio to verify post-AAC True Peak and integrated LUFS.
 */
export async function remeasureDeliveredAudio(
  mp4Path: string,
  options: {
    targetLufs: number;
    targetTpDbtp: number;
    targetLra: number;
    ffmpegBin?: string;
  },
): Promise<RemeasuredAudioStats> {
  const af = `loudnorm=I=${options.targetLufs}:TP=${options.targetTpDbtp}:LRA=${options.targetLra}:print_format=json`;
  const { stderr } = await runFfmpegCommand(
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
      af,
      '-f',
      'null',
      '-',
    ],
    options.ffmpegBin !== undefined ? { ffmpegBin: options.ffmpegBin } : undefined,
  );

  const measured = parseLoudnormJson(stderr);
  return {
    integratedLufs: Number(measured.inputI.toFixed(2)),
    truePeakDbtp: Number(measured.inputTp.toFixed(2)),
    lraLu: Number(measured.inputLra.toFixed(2)),
  };
}
