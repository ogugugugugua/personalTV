import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  prepareMediaBatch,
  type BatchPlan,
  type BatchPlanItem,
  type PrepareMediaOptions,
} from './prepare-media.js';

function parseCliArgs(argv: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || !arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      result[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      result[arg.slice(2)] = next;
      i += 1;
    } else {
      result[arg.slice(2)] = 'true';
    }
  }
  return result;
}

function printUsage(): void {
  console.error(
    [
      'Usage:',
      '  prepare-media --plan <batch-plan.json> [--preset medium] [--crf 19]',
      '  prepare-media --batch-id <id> --out-dir <dir> --input <file> --source-key <key> --external-key <key> --title <title> [--series <name>] [--order <n>] [--assume-sdr-color bt709] [--preset medium]',
    ].join('\n'),
  );
}

export async function runCli(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.help === 'true' || argv.length === 0) {
    printUsage();
    return args.help === 'true' ? 0 : 1;
  }

  try {
    let plan: BatchPlan;
    if (args.plan) {
      const rawText = fs.readFileSync(path.resolve(args.plan), 'utf8');
      plan = JSON.parse(rawText) as BatchPlan;
    } else {
      const batchId = args['batch-id'];
      const outDir = args['out-dir'];
      const inputPath = args.input;
      const sourceKey = args['source-key'];
      const externalKey = args['external-key'];
      const title = args.title;

      if (!batchId || !outDir || !inputPath || !sourceKey || !externalKey || !title) {
        printUsage();
        return 1;
      }

      const item: BatchPlanItem = {
        inputPath,
        sourceKey,
        externalKey,
        title,
        ...(args.series !== undefined ? { series: args.series } : {}),
        ...(args.order !== undefined ? { order: Number(args.order) } : {}),
        ...(args['video-stream'] !== undefined
          ? { videoStreamIndex: Number(args['video-stream']) }
          : {}),
        ...(args['audio-stream'] !== undefined
          ? { audioStreamIndex: Number(args['audio-stream']) }
          : {}),
        ...(args['assume-sdr-color'] === 'bt709' ? { assumeSdrColor: 'bt709' as const } : {}),
      };
      plan = {
        batchId,
        outDir,
        items: [item],
      };
    }

    const options: PrepareMediaOptions = {
      ...(args.preset !== undefined
        ? { preset: args.preset as NonNullable<PrepareMediaOptions['preset']> }
        : {}),
      ...(args.crf !== undefined ? { crf: Number(args.crf) } : {}),
      ...(args['ffmpeg-bin'] !== undefined ? { ffmpegBin: args['ffmpeg-bin'] } : {}),
      ...(args['ffprobe-bin'] !== undefined ? { ffprobeBin: args['ffprobe-bin'] } : {}),
    };

    const result = await prepareMediaBatch(plan, options);
    for (const report of result.itemReports) {
      if (report.needsManualAudioReview) {
        console.error(
          `[REVIEW RECOMMENDED] (${report.sourceKey}/${report.externalKey} "${report.title}"): dynamicFallback=${report.usedDynamicFallback}, LRA=${report.lraLu} LU`,
        );
      }
    }
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (err) {
    console.error(
      `prepare-media failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

const isDirectEntrypoint =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntrypoint) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
