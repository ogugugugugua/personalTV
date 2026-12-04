import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMediaManifest } from '@laodou/contracts';
import {
  MEDIA_VOLUME_MARKER_FILENAME,
  sendAdminRequest,
  startEdgeDaemon,
  type EdgeDaemonRuntime,
} from '@laodou/edge-daemon';
import {
  defaultCommitBatchDir,
  MediaDeliverableError,
  MediaLoudnessError,
  prepareMediaBatch,
  SourceMediaValidationError,
  verifyDeliveredMp4,
  type LoudnormMeasurements,
  type SourceProbeResult,
} from '@laodou/prepare-media';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function runFfmpegFixture(args: string[]): void {
  execFileSync('ffmpeg', ['-y', '-v', 'error', ...args], {
    stdio: 'pipe',
    timeout: 30_000,
  });
}

function decodeFirstFrameRgb(filePath: string, extraVf?: string): Buffer {
  const vf = extraVf ? `${extraVf},format=rgb24` : 'format=rgb24';
  return execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-vf',
      vf,
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { maxBuffer: 8 * 1024 * 1024, timeout: 15_000 },
  );
}

function meanAbsoluteByteDiff(a: Buffer, b: Buffer): number {
  expect(a.byteLength).toBe(b.byteLength);
  let sum = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    sum += Math.abs(a[i]! - b[i]!);
  }
  return sum / a.byteLength;
}

describe('Slice 4: prepare-media FFmpeg SDR + two-pass loudnorm & Debian systemd deployment', () => {
  const tempDirs: string[] = [];
  const runtimes: EdgeDaemonRuntime[] = [];

  function makeShortTempDir(): string {
    const dir = fs.mkdtempSync('/tmp/ldtv-s4-');
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('standardizes non-square mixed-SDR multi-stream footage via true pixel colorspace conversion, preserves selected audio, enforces 1080p60 Level 4.2, and imports cleanly', async () => {
    const dir = makeShortTempDir();
    const srcPath = path.join(dir, 'source-multi.mkv');
    const mediaRoot = path.join(dir, 'media');
    const incomingDir = path.join(mediaRoot, 'incoming');
    const dbPath = path.join(dir, 'state.sqlite');
    const sockDir = path.join(dir, 'run');
    const controlSock = path.join(sockDir, 'control.sock');
    const adminSock = path.join(sockDir, 'admin.sock');

    fs.mkdirSync(mediaRoot, { recursive: true });
    fs.writeFileSync(
      path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME),
      JSON.stringify({ volumeId: 'vol-s4' }),
    );

    // v:0 = plain red; v:1 = saturated color patch with mixed SDR tags (smpte170m/bt470bg/bt709) + 4:3 SAR
    // a:0 = 440Hz; a:1 = 1000Hz (selected audioStreamIndex: 1)
    const v0Path = path.join(dir, 'v0.mp4');
    const v1Path = path.join(dir, 'v1.mp4');
    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=320x240:r=25:d=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      v0Path,
    ]);
    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=#e03090:s=480x360:r=25:d=2',
      '-vf',
      'setsar=4/3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-crf',
      '12',
      '-colorspace',
      'smpte170m',
      '-color_primaries',
      'bt470bg',
      '-color_trc',
      'bt709',
      v1Path,
    ]);
    runFfmpegFixture([
      '-i',
      v0Path,
      '-i',
      v1Path,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=1000:sample_rate=48000:duration=2',
      '-map',
      '0:v:0',
      '-map',
      '1:v:0',
      '-map',
      '2:a:0',
      '-map',
      '3:a:0',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      srcPath,
    ]);

    const prepared = await prepareMediaBatch(
      {
        batchId: 'launch-s4',
        outDir: incomingDir,
        items: [
          {
            inputPath: srcPath,
            sourceKey: 'local-authorized',
            externalKey: 'waterways-ep-01',
            series: '河道讲古',
            title: '第一集：混合色彩与多音轨选轨',
            order: 10,
            videoStreamIndex: 1,
            audioStreamIndex: 1,
          },
        ],
      },
      { preset: 'ultrafast', crf: 14 },
    );

    const report = prepared.itemReports[0]!;
    expect(report.integratedLufs).toBeGreaterThanOrEqual(-17);
    expect(report.integratedLufs).toBeLessThanOrEqual(-15);
    expect(report.truePeakDbtp).toBeLessThanOrEqual(-1.5);
    expect(parseMediaManifest(JSON.parse(fs.readFileSync(prepared.manifestPath, 'utf8'))).ok).toBe(true);

    const delivered = await verifyDeliveredMp4(report.outputFilePath);
    expect(delivered.fps).toBeCloseTo(25, 1);
    expect(delivered.width).toBe(640);
    expect(delivered.height).toBe(360);
    expect(delivered.moovOffset).toBeLessThan(delivered.mdatOffset);

    // Independent pixel reference check: compare delivered RGB pixels against reference mixed-tag BT.709 transform
    // AND verify unconverted (wrong bt709 assumption on source v1) differs substantially!
    const refConvertedMp4 = path.join(dir, 'ref-converted.mp4');
    runFfmpegFixture([
      '-i',
      v1Path,
      '-vf',
      "scale='trunc(iw*sar/2)*2':ih,setsar=1:1,colorspace=all=bt709:ispace=smpte170m:iprimaries=bt470bg:itrc=bt709,format=yuv420p",
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '14',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      refConvertedMp4,
    ]);
    // Also compare against an unconverted encode that merely overrides BT.709 tags (must differ strongly > 8)
    const wronglyRelabeledMp4 = path.join(dir, 'wrongly-relabeled.mp4');
    runFfmpegFixture([
      '-i',
      v1Path,
      '-vf',
      "scale='trunc(iw*sar/2)*2':ih,setsar=1:1,format=yuv420p",
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '14',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      wronglyRelabeledMp4,
    ]);
    const deliveredRgb = decodeFirstFrameRgb(report.outputFilePath);
    const refRgb = decodeFirstFrameRgb(refConvertedMp4);
    const wronglyRelabeledRgb = decodeFirstFrameRgb(wronglyRelabeledMp4);
    expect(meanAbsoluteByteDiff(deliveredRgb, refRgb)).toBeLessThanOrEqual(2.5);
    expect(meanAbsoluteByteDiff(deliveredRgb, wronglyRelabeledRgb)).toBeGreaterThan(8);

    // Verify selected audioStreamIndex=1 (1000Hz) was actually kept instead of audioStreamIndex=0 (440Hz)
    const measureBand = (hz: number): number => {
      const res = spawnSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-nostats',
          '-v',
          'info',
          '-i',
          report.outputFilePath,
          '-vn',
          '-af',
          `bandpass=frequency=${hz}:width_type=h:width=60,astats=measure_perchannel=0`,
          '-f',
          'null',
          '-',
        ],
        { encoding: 'utf8', timeout: 15_000 },
      );
      const match = /RMS level dB:\s*(-?\d+(?:\.\d+)?|-inf)/.exec(res.stderr);
      return match && match[1] !== '-inf' ? Number(match[1]) : -120;
    };
    const rms1000 = measureBand(1000);
    const rms440 = measureBand(440);
    expect(rms1000).toBeGreaterThan(-25);
    expect(rms1000).toBeGreaterThan(rms440 + 20);

    // Import cleanly via edge-daemon BatchImporter
    const daemon = await startEdgeDaemon({
      dbPath,
      mediaRoot,
      controlSocketPath: controlSock,
      adminSocketPath: adminSock,
      daemonEpoch: 'epoch-s4',
      volumeOptions: { expectedVolumeId: 'vol-s4' },
    });
    runtimes.push(daemon);

    await sendAdminRequest(adminSock, {
      method: 'authorize_source',
      requestId: 'auth-s4',
      sourceKey: 'local-authorized',
      displayName: 'Local',
      licenseState: 'offline_authorized',
      permissionNote: 'Slice 4 test fixture',
    });

    const importRes = await sendAdminRequest(adminSock, {
      method: 'import_batch',
      requestId: 'imp-s4',
      batchId: 'launch-s4',
    });
    expect(importRes.insertedCount).toBe(1);
    expect(fs.existsSync(path.join(mediaRoot, 'objects', `${report.sha256}.mp4`))).toBe(true);

    // Real 1080p60 encode must select Level 4.2 (level >= 42); falsely Level-4.1 1080p60 must be rejected!
    const src1080p60 = path.join(dir, 'src-1080p60.mp4');
    const bad1080p60Level41 = path.join(dir, 'bad-1080p60-lvl41.mp4');
    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=#203040:s=1920x1080:r=60:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-c:a',
      'aac',
      src1080p60,
    ]);

    const res1080p60 = await prepareMediaBatch(
      {
        batchId: 'batch-1080p60',
        outDir: incomingDir,
        items: [
          {
            inputPath: src1080p60,
            sourceKey: 'local-authorized',
            externalKey: 'hd-60',
            title: '1080p60 High Frame Rate',
          },
        ],
      },
      { preset: 'ultrafast' },
    );
    const verified1080p60 = await verifyDeliveredMp4(res1080p60.itemReports[0]!.outputFilePath);
    expect(verified1080p60.width).toBe(1920);
    expect(verified1080p60.height).toBe(1080);
    expect(verified1080p60.fps).toBeCloseTo(60, 1);
    expect(verified1080p60.level).toBeGreaterThanOrEqual(42);

    runFfmpegFixture([
      '-i',
      src1080p60,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-level:v',
      '4.1',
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
      '-ac',
      '2',
      '-ar',
      '48000',
      '-movflags',
      '+faststart',
      bad1080p60Level41,
    ]);
    await expect(verifyDeliveredMp4(bad1080p60Level41)).rejects.toThrow(MediaDeliverableError);
  }, 60_000);

  it('rejects ambiguous SDR tags, HDR/10-bit, interlaced, silent audio, and mid-batch/commit failures atomically without partial deliverables', async () => {
    const dir = makeShortTempDir();
    const outDir = path.join(dir, 'out');

    const untaggedMp4 = path.join(dir, 'untagged.mp4');
    const hdrMp4 = path.join(dir, 'hdr-bt2020.mp4');
    const tenBitMp4 = path.join(dir, 'tenbit.mp4');
    const interlacedMp4 = path.join(dir, 'interlaced.mp4');
    const silentMp4 = path.join(dir, 'silent.mp4');

    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x180:r=24:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      untaggedMp4,
    ]);

    await expect(
      prepareMediaBatch({
        batchId: 'b-untagged',
        outDir,
        items: [
          {
            inputPath: untaggedMp4,
            sourceKey: 'local',
            externalKey: 'untagged-1',
            title: 'Untagged',
          },
        ],
      }),
    ).rejects.toThrow(SourceMediaValidationError);

    const acceptedUntagged = await prepareMediaBatch(
      {
        batchId: 'b-assumed',
        outDir,
        items: [
          {
            inputPath: untaggedMp4,
            sourceKey: 'local',
            externalKey: 'assumed-1',
            title: 'Assumed BT709',
            assumeSdrColor: 'bt709',
          },
        ],
      },
      { preset: 'ultrafast' },
    );
    expect(acceptedUntagged.manifest.items).toHaveLength(1);

    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=320x180:r=24:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-colorspace',
      'bt2020nc',
      '-color_primaries',
      'bt2020',
      '-color_trc',
      'smpte2084',
      '-c:a',
      'aac',
      hdrMp4,
    ]);

    await expect(
      prepareMediaBatch({
        batchId: 'b-hdr',
        outDir,
        items: [
          {
            inputPath: hdrMp4,
            sourceKey: 'local',
            externalKey: 'hdr-1',
            title: 'HDR clip',
            assumeSdrColor: 'bt709',
          },
        ],
      }),
    ).rejects.toThrow(SourceMediaValidationError);

    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=320x180:r=24:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p10le',
      '-preset',
      'ultrafast',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-c:a',
      'aac',
      tenBitMp4,
    ]);

    await expect(
      prepareMediaBatch({
        batchId: 'b-10bit',
        outDir,
        items: [
          {
            inputPath: tenBitMp4,
            sourceKey: 'local',
            externalKey: 'tenbit-1',
            title: '10bit clip',
          },
        ],
      }),
    ).rejects.toThrow(SourceMediaValidationError);

    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=25:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-flags',
      '+ildct+ilme',
      '-top',
      '1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-c:a',
      'aac',
      interlacedMp4,
    ]);

    await expect(
      prepareMediaBatch({
        batchId: 'b-interlaced',
        outDir,
        items: [
          {
            inputPath: interlacedMp4,
            sourceKey: 'local',
            externalKey: 'interlaced-1',
            title: 'Interlaced clip',
          },
        ],
      }),
    ).rejects.toThrow(SourceMediaValidationError);

    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=320x180:r=24:d=2',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-c:a',
      'aac',
      silentMp4,
    ]);

    await expect(
      prepareMediaBatch({
        batchId: 'b-silent',
        outDir,
        items: [
          {
            inputPath: silentMp4,
            sourceKey: 'local',
            externalKey: 'silent-1',
            title: 'Silent clip',
          },
        ],
      }),
    ).rejects.toThrow(MediaLoudnessError);

    // Multi-item batch atomicity: item 1 succeeds staging, item 2 fails -> target batchDir never appears!
    await expect(
      prepareMediaBatch(
        {
          batchId: 'b-partial-rollback',
          outDir,
          items: [
            {
              inputPath: untaggedMp4,
              sourceKey: 'local',
              externalKey: 'good-item-1',
              title: 'Good Item 1',
              assumeSdrColor: 'bt709',
            },
            {
              inputPath: silentMp4,
              sourceKey: 'local',
              externalKey: 'bad-item-2',
              title: 'Silent Item 2',
            },
          ],
        },
        { preset: 'ultrafast' },
      ),
    ).rejects.toThrow(MediaLoudnessError);
    expect(fs.existsSync(path.join(outDir, 'b-partial-rollback'))).toBe(false);

    // Duplicate (sourceKey, externalKey) fails fast before FFmpeg runs
    await expect(
      prepareMediaBatch({
        batchId: 'b-dup',
        outDir,
        items: [
          { inputPath: untaggedMp4, sourceKey: 'local', externalKey: 'dup', title: 'A' },
          { inputPath: untaggedMp4, sourceKey: 'local', externalKey: 'dup', title: 'B' },
        ],
      }),
    ).rejects.toThrow(SourceMediaValidationError);
  }, 60_000);

  it('retries true-peak overshoots, rejects live concurrent locks, auto-reclaims dead stale locks, rolls back commit errors, and runs CLI cleanly', async () => {
    const dir = makeShortTempDir();
    const outDir = path.join(dir, 'out');
    const dummyInput = path.join(dir, 'dummy.mp4');
    fs.writeFileSync(dummyInput, Buffer.from('placeholder-input'));

    const fakeProbe: SourceProbeResult = {
      durationMs: 2000,
      width: 1280,
      height: 720,
      fps: 30,
      sampleAspectRatio: '1:1',
      videoStreamIndex: 0,
      audioStreamIndex: 0,
      needsColorspaceConversion: false,
      sourceColorSpace: 'bt709',
      sourceColorPrimaries: 'bt709',
      sourceColorTransfer: 'bt709',
    };
    const fakePass1: LoudnormMeasurements = {
      inputI: -20,
      inputTp: -3,
      inputLra: 5,
      inputThresh: -30,
      outputI: -16,
      outputTp: -2,
      outputLra: 5,
      outputThresh: -26,
      targetOffset: 0.2,
      normalizationType: 'linear',
    };

    const tpTargetsAttempted: number[] = [];
    const retryResult = await prepareMediaBatch(
      {
        batchId: 'retry-batch',
        outDir,
        items: [
          {
            inputPath: dummyInput,
            sourceKey: 'local-auth',
            externalKey: 'tp-retry-1',
            title: 'TP Retry Test',
          },
        ],
      },
      {
        tpRetryLadderDbtp: [-2.0, -2.5, -3.0],
        pipelineOverrides: {
          probeSource: async () => fakeProbe,
          measureSource: async (_in, opts) => {
            tpTargetsAttempted.push(opts.targetTpDbtp);
            return fakePass1;
          },
          encodePass2: async ({ outputPath, targetTpDbtp }) => {
            fs.writeFileSync(outputPath, Buffer.from(`mp4-data-${targetTpDbtp}`));
            return { normalizationType: targetTpDbtp <= -2.5 ? 'dynamic' : 'linear' };
          },
          remeasureAudio: async (_mp4, opts) =>
            opts.targetTpDbtp > -2.5
              ? { integratedLufs: -16.0, truePeakDbtp: -1.1, lraLu: 5.0 }
              : { integratedLufs: -16.1, truePeakDbtp: -1.8, lraLu: 5.0 },
          verifyDelivered: async () => ({
            durationMs: 2000,
            width: 1280,
            height: 720,
            fps: 30,
            level: 41,
            videoCodec: 'h264',
            pixFmt: 'yuv420p',
            audioCodec: 'aac',
            audioProfile: 'LC',
            audioSampleRate: 48_000,
            audioChannels: 2,
            moovOffset: 32,
            mdatOffset: 256,
          }),
        },
      },
    );

    expect(tpTargetsAttempted).toEqual([-2.0, -2.5]);
    expect(retryResult.itemReports[0]!.attemptsUsed).toBe(2);
    expect(retryResult.itemReports[0]!.usedDynamicFallback).toBe(true);
    expect(retryResult.itemReports[0]!.needsManualAudioReview).toBe(true);
    expect(fs.readdirSync(path.join(outDir, 'retry-batch', 'files'))).toHaveLength(1);

    // P0 regression: refuse overwriting an existing batch directory (preserving operator/source files intact!)
    const protectedBatchDir = path.join(outDir, 'existing-batch-protected');
    fs.mkdirSync(protectedBatchDir, { recursive: true });
    const protectedAssetPath = path.join(protectedBatchDir, 'operator-source.mp4');
    const protectedAssetBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04, 0xca, 0xfe]);
    fs.writeFileSync(protectedAssetPath, protectedAssetBytes);
    let protectedProbeCalled = false;

    await expect(
      prepareMediaBatch(
        {
          batchId: 'existing-batch-protected',
          outDir,
          items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-safe', title: 'Should Refuse' }],
        },
        {
          pipelineOverrides: {
            probeSource: async () => {
              protectedProbeCalled = true;
              return fakeProbe;
            },
          },
        },
      ),
    ).rejects.toThrow(/already exists/i);
    expect(protectedProbeCalled).toBe(false);
    expect(fs.readFileSync(protectedAssetPath)).toEqual(protectedAssetBytes);

    const guardStageDir = path.join(outDir, '.direct-stage-guard');
    fs.mkdirSync(guardStageDir, { recursive: true });
    expect(() => defaultCommitBatchDir(guardStageDir, protectedBatchDir)).toThrow(SourceMediaValidationError);
    expect(fs.readFileSync(protectedAssetPath)).toEqual(protectedAssetBytes);
    fs.rmSync(guardStageDir, { recursive: true, force: true });

    // Real defaultCommitBatchDir failure boundary 1: renameSync failure leaves zero visible batchDir or stage/lock artifacts
    const baseFakeDelivered = {
      durationMs: 2000,
      width: 1280,
      height: 720,
      fps: 30,
      level: 41,
      videoCodec: 'h264',
      pixFmt: 'yuv420p',
      audioCodec: 'aac',
      audioProfile: 'LC',
      audioSampleRate: 48_000,
      audioChannels: 2,
      moovOffset: 32,
      mdatOffset: 256,
    } as const;

    // Atomic no-replace empty-dir TOCTOU regression: even if empty batchDir appears AFTER lstat pre-check,
    // production defaultRenameNoReplaceSync (renamex_np RENAME_EXCL / renameat2 RENAME_NOREPLACE) MUST reject!
    const toctouBatchDir = path.join(outDir, 'toctou-empty-dir-batch');
    let toctouLstatCount = 0;
    let toctouInjectedIno = 0n;
    await expect(
      prepareMediaBatch(
        {
          batchId: 'toctou-empty-dir-batch',
          outDir,
          items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-toctou', title: 'Race' }],
        },
        {
          pipelineOverrides: {
            probeSource: async () => fakeProbe,
            measureSource: async () => fakePass1,
            encodePass2: async ({ outputPath }) => {
              fs.writeFileSync(outputPath, Buffer.from('toctou-stage-payload'));
              return { normalizationType: 'linear' };
            },
            remeasureAudio: async () => ({ integratedLufs: -16.0, truePeakDbtp: -1.9, lraLu: 5.0 }),
            verifyDelivered: async () => baseFakeDelivered,
            commitFs: {
              lstatSync: (p) => {
                if (p === toctouBatchDir) {
                  toctouLstatCount += 1;
                  if (toctouLstatCount === 1) {
                    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
                  }
                  if (toctouLstatCount === 2) {
                    // Simulate empty target dir created strictly between defaultCommitBatchDir's lstat check and rename
                    fs.mkdirSync(toctouBatchDir);
                    toctouInjectedIno = fs.statSync(toctouBatchDir, { bigint: true }).ino;
                    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
                  }
                }
                return fs.lstatSync(p);
              },
            },
          },
        },
      ),
    ).rejects.toThrow(/already exists/i);
    expect(toctouLstatCount).toBe(2);
    expect(toctouInjectedIno).not.toBe(0n);
    expect(fs.statSync(toctouBatchDir, { bigint: true }).ino).toBe(toctouInjectedIno);
    expect(fs.readdirSync(toctouBatchDir)).toEqual([]);
    expect(fs.readdirSync(outDir).filter((n) => n.startsWith('.stage-') || n.startsWith('.tmp-'))).toEqual([]);

    // Real defaultCommitBatchDir failure boundary 1: renameNoReplaceSync failure leaves zero visible batchDir or stage artifacts
    await expect(
      prepareMediaBatch(
        {
          batchId: 'commit-rename-fail-batch',
          outDir,
          items: [
            { inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k1', title: 'Item 1' },
            { inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k2', title: 'Item 2' },
          ],
        },
        {
          pipelineOverrides: {
            probeSource: async () => fakeProbe,
            measureSource: async () => fakePass1,
            encodePass2: async ({ outputPath }) => {
              fs.writeFileSync(outputPath, Buffer.from(`data-${Math.random()}`));
              return { normalizationType: 'linear' };
            },
            remeasureAudio: async () => ({ integratedLufs: -16.0, truePeakDbtp: -1.9, lraLu: 5.0 }),
            verifyDelivered: async () => baseFakeDelivered,
            commitFs: {
              renameNoReplaceSync: (oldP, newP) => {
                if (newP.endsWith('commit-rename-fail-batch')) {
                  throw Object.assign(new Error('Simulated rename EXDEV failure'), { code: 'EXDEV' });
                }
                fs.renameSync(oldP, newP);
              },
            },
          },
        },
      ),
    ).rejects.toThrow(/Simulated rename EXDEV failure/);
    expect(fs.existsSync(path.join(outDir, 'commit-rename-fail-batch'))).toBe(false);
    expect(fs.statSync(path.join(outDir, '.prepare-commit-rename-fail-batch.lock')).size).toBe(0);
    expect(fs.readdirSync(outDir).filter((n) => n.startsWith('.stage-') || n.startsWith('.tmp-'))).toEqual([]);

    // Real defaultCommitBatchDir failure boundary 2: post-rename fsyncPath(parentDir) failure MUST retract batchDir cleanly!
    await expect(
      prepareMediaBatch(
        {
          batchId: 'commit-fsync-fail-batch',
          outDir,
          items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k3', title: 'Fsync Rollback' }],
        },
        {
          pipelineOverrides: {
            probeSource: async () => fakeProbe,
            measureSource: async () => fakePass1,
            encodePass2: async ({ outputPath }) => {
              fs.writeFileSync(outputPath, Buffer.from('fsync-fail-payload'));
              return { normalizationType: 'linear' };
            },
            remeasureAudio: async () => ({ integratedLufs: -16.0, truePeakDbtp: -1.9, lraLu: 5.0 }),
            verifyDelivered: async () => baseFakeDelivered,
            commitFs: {
              fsyncPath: (targetPath) => {
                if (targetPath === outDir) {
                  throw Object.assign(new Error('Simulated parent dir fsync EIO'), { code: 'EIO' });
                }
              },
            },
          },
        },
      ),
    ).rejects.toThrow(/rolled back.*Simulated parent dir fsync EIO/i);
    expect(fs.existsSync(path.join(outDir, 'commit-fsync-fail-batch'))).toBe(false);
    expect(fs.statSync(path.join(outDir, '.prepare-commit-fsync-fail-batch.lock')).size).toBe(0);
    expect(fs.readdirSync(outDir).filter((n) => n.startsWith('.stage-') || n.startsWith('.tmp-'))).toEqual([]);

    // Live concurrent lock rejects second writer across the full execution & commit window
    let releaseSlowEncode!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowEncode = resolve;
    });
    const slowFirstPromise = prepareMediaBatch(
      {
        batchId: 'concurrent-batch',
        outDir,
        items: [
          {
            inputPath: dummyInput,
            sourceKey: 'local-auth',
            externalKey: 'c-1',
            title: 'First Writer',
          },
        ],
      },
      {
        pipelineOverrides: {
          probeSource: async () => fakeProbe,
          measureSource: async () => fakePass1,
          encodePass2: async ({ outputPath }) => {
            await slowGate;
            fs.writeFileSync(outputPath, Buffer.from('winner'));
            return { normalizationType: 'linear' };
          },
          remeasureAudio: async () => ({ integratedLufs: -16.0, truePeakDbtp: -1.9, lraLu: 5.0 }),
          verifyDelivered: async () => baseFakeDelivered,
        },
      },
    );

    await new Promise((r) => setTimeout(r, 80));
    await expect(
      prepareMediaBatch({
        batchId: 'concurrent-batch',
        outDir,
        items: [
          {
            inputPath: dummyInput,
            sourceKey: 'local-auth',
            externalKey: 'c-2',
            title: 'Second Concurrent Writer',
          },
        ],
      }),
    ).rejects.toThrow(/Concurrent prepareMediaBatch already holds lock/);

    releaseSlowEncode();
    await slowFirstPromise;

    // Cross-process SIGKILL orphan lock + TWO competing child reclaimers racing for the orphaned lock!
    const distPrepareUrl = pathToFileURL(path.join(REPO_ROOT, 'tools/media/dist/index.js')).href;
    const lockWorkerScript = path.join(dir, 'lock-worker.mjs');
    fs.writeFileSync(
      lockWorkerScript,
      `import fs from 'node:fs';
import { prepareMediaBatch } from ${JSON.stringify(distPrepareUrl)};
const [mode, outDir, batchId, dummyInput, externalKey, holdMsStr] = process.argv.slice(2);
const holdMs = Number(holdMsStr || '0');
const activeFile = process.env.WORKER_ACTIVE_FILE || '';
const maxActiveFile = process.env.WORKER_MAX_ACTIVE_FILE || '';
try {
  const res = await prepareMediaBatch(
    { batchId, outDir, items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey, title: externalKey }] },
    {
      pipelineOverrides: {
        probeSource: async () => ({ videoStreamIndex: 0, audioStreamIndex: 0, width: 1280, height: 720, fps: 30, sampleAspectRatio: '1:1', bitDepth: 8, isInterlaced: false, pixFmt: 'yuv420p', needsColorspaceConversion: false, sourceColorSpace: 'bt709', sourceColorPrimaries: 'bt709', sourceColorTransfer: 'bt709', durationMs: 2000 }),
        measureSource: async () => ({ inputI: -20, inputTp: -3, inputLra: 5, inputThresh: -30, targetOffset: 4, normalizationType: 'linear' }),
        encodePass2: async ({ outputPath }) => {
          if (activeFile) {
            const cur = fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, 'utf8')) : 0;
            const nxt = cur + 1;
            fs.writeFileSync(activeFile, String(nxt));
            const prevMax = fs.existsSync(maxActiveFile) ? Number(fs.readFileSync(maxActiveFile, 'utf8')) : 0;
            if (nxt > prevMax) fs.writeFileSync(maxActiveFile, String(nxt));
          }
          try {
            if (mode === 'crash') {
              process.stdout.write('LOCKED_READY\\n');
              await new Promise(() => {});
            }
            if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs));
            fs.writeFileSync(outputPath, Buffer.from('worker-' + externalKey));
            return { normalizationType: 'linear' };
          } finally {
            if (activeFile) {
              const cur = Number(fs.readFileSync(activeFile, 'utf8'));
              fs.writeFileSync(activeFile, String(Math.max(0, cur - 1)));
            }
          }
        },
        remeasureAudio: async () => ({ integratedLufs: -16.0, truePeakDbtp: -1.9, lraLu: 5.0 }),
        verifyDelivered: async () => ({ durationMs: 2000, width: 1280, height: 720, fps: 30, level: 41, videoCodec: 'h264', pixFmt: 'yuv420p', audioCodec: 'aac', audioProfile: 'LC', audioSampleRate: 48000, audioChannels: 2, moovOffset: 32, mdatOffset: 256 }),
      },
    },
  );
  console.log(JSON.stringify({ status: 'ok', key: res.manifest.items[0].externalKey }));
} catch (err) {
  console.error(err?.message || String(err));
  process.exit(2);
}
`,
    );

    // P1 #1 pre-flight check: missing python3 fails cleanly BEFORE any probeSource or transcode!
    let missingPyProbeCalled = false;
    await expect(
      prepareMediaBatch(
        {
          batchId: 'missing-python3-batch',
          outDir,
          items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-py', title: 'NoPython' }],
        },
        {
          pythonBin: '/nonexistent/python3-missing',
          pipelineOverrides: {
            probeSource: async () => {
              missingPyProbeCalled = true;
              return fakeProbe;
            },
          },
        },
      ),
    ).rejects.toThrow(/python3.*required/i);
    expect(missingPyProbeCalled).toBe(false);

    // P0/P1 #2 direct kernel PYTHON_FLOCK_HELPER gate (no redundant Node lstat pre-check):
    // symlink -> ELOOP, directory -> !S_ISREG, FIFO -> O_NONBLOCK + !S_ISREG, regular -> non-truncating!
    const sentinelSrc = path.join(dir, 'sentinel-source.mp4');
    const sentinelBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x73, 0x6f, 0x75, 0x72, 0x63, 0x65]);
    fs.writeFileSync(sentinelSrc, sentinelBytes);

    fs.symlinkSync(sentinelSrc, path.join(outDir, '.prepare-symlink-lock.lock'));
    await expect(
      prepareMediaBatch({
        batchId: 'symlink-lock',
        outDir,
        items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-sym', title: 'Symlink' }],
      }),
    ).rejects.toThrow(/unsafe lock path/i);
    expect(fs.readFileSync(sentinelSrc)).toEqual(sentinelBytes);

    fs.mkdirSync(path.join(outDir, '.prepare-dir-lock.lock'));
    await expect(
      prepareMediaBatch({
        batchId: 'dir-lock',
        outDir,
        items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-dir', title: 'DirLock' }],
      }),
    ).rejects.toThrow(/unsafe lock path/i);

    execFileSync('mkfifo', [path.join(outDir, '.prepare-fifo-lock.lock')]);
    await expect(
      prepareMediaBatch({
        batchId: 'fifo-lock',
        outDir,
        items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-fifo', title: 'FifoLock' }],
      }),
    ).rejects.toThrow(/unsafe lock path/i);

    const noTruncLockPath = path.join(outDir, '.prepare-notrunc-lock.lock');
    const keepBytes = Buffer.from('KEEP-BYTES-NO-TRUNC');
    fs.writeFileSync(noTruncLockPath, keepBytes);
    await prepareMediaBatch(
      {
        batchId: 'notrunc-lock',
        outDir,
        items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-nt', title: 'NoTrunc' }],
      },
      {
        pipelineOverrides: {
          probeSource: async () => fakeProbe,
          measureSource: async () => fakePass1,
          encodePass2: async ({ outputPath }) => {
            fs.writeFileSync(outputPath, Buffer.from('notrunc-payload'));
            return { normalizationType: 'linear' };
          },
          remeasureAudio: async () => ({ integratedLufs: -16.0, truePeakDbtp: -1.9, lraLu: 5.0 }),
          verifyDelivered: async () => baseFakeDelivered,
        },
      },
    );
    expect(fs.readFileSync(noTruncLockPath)).toEqual(keepBytes);

    const spawnWorker = (
      modeArg: 'crash' | 'normal',
      batchId: string,
      key: string,
      holdMs: number,
      extraEnv: Record<string, string> = {},
    ) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const p = spawn(
          process.execPath,
          [lockWorkerScript, modeArg, outDir, batchId, dummyInput, key, String(holdMs)],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, ...extraEnv },
          },
        );
        let stdout = '';
        let stderr = '';
        p.stdout!.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
        p.stderr!.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
        p.once('exit', (code) => resolve({ code, stdout, stderr }));
      });

    // Normal release handover + stable immutable inode + strict mutual exclusion!
    const activeFile = path.join(dir, 'py-active.cnt');
    const maxActiveFile = path.join(dir, 'py-max.cnt');
    const pyFirst = await spawnWorker('normal', 'py-handover-1', 'py-first', 50, {
      WORKER_ACTIVE_FILE: activeFile,
      WORKER_MAX_ACTIVE_FILE: maxActiveFile,
    });
    expect(pyFirst.code).toBe(0);
    const pyLockPath = path.join(outDir, '.prepare-py-handover-1.lock');
    const stableIno = fs.statSync(pyLockPath, { bigint: true }).ino;

    const [pyW2, pyW3] = await Promise.all([
      spawnWorker('normal', 'py-handover-next', 'py-w2', 250, {
        WORKER_ACTIVE_FILE: activeFile,
        WORKER_MAX_ACTIVE_FILE: maxActiveFile,
      }),
      spawnWorker('normal', 'py-handover-next', 'py-w3', 250, {
        WORKER_ACTIVE_FILE: activeFile,
        WORKER_MAX_ACTIVE_FILE: maxActiveFile,
      }),
    ]);
    expect([pyW2, pyW3].filter((r) => r.code === 0)).toHaveLength(1);
    expect([pyW2, pyW3].filter((r) => r.code !== 0)[0]!.stderr).toMatch(
      /Concurrent prepareMediaBatch already holds lock/,
    );
    expect(Number(fs.readFileSync(maxActiveFile, 'utf8'))).toBe(1);
    expect(fs.statSync(pyLockPath, { bigint: true }).ino).toBe(stableIno);

    // P1 #3 cleanup exception regression: cleanupRmSync throwing MUST STILL release the batch lock in outer finally!
    await expect(
      prepareMediaBatch(
        {
          batchId: 'cleanup-fail-batch',
          outDir,
          items: [{ inputPath: dummyInput, sourceKey: 'local-auth', externalKey: 'k-cln', title: 'CleanupFail' }],
        },
        {
          pipelineOverrides: {
            probeSource: async () => fakeProbe,
            measureSource: async () => fakePass1,
            encodePass2: async ({ outputPath }) => {
              fs.writeFileSync(outputPath, Buffer.from('cleanup-fail-payload'));
              return { normalizationType: 'linear' };
            },
            remeasureAudio: async () => ({ integratedLufs: -16.0, truePeakDbtp: -1.9, lraLu: 5.0 }),
            verifyDelivered: async () => baseFakeDelivered,
            cleanupRmSync: (targetPath, opts) => {
              fs.rmSync(targetPath, opts);
              if (path.basename(targetPath).startsWith('.tmp-cleanup-fail-batch')) {
                throw Object.assign(new Error('Simulated cleanup rm EBUSY'), { code: 'EBUSY' });
              }
            },
          },
        },
      ),
    ).rejects.toThrow(/Simulated cleanup rm EBUSY/);
    // Pre-commit cleanup failure MUST keep formal batchDir absent AND still release lock so retry succeeds directly!
    expect(fs.existsSync(path.join(outDir, 'cleanup-fail-batch'))).toBe(false);
    const postCleanupWorker = await spawnWorker('normal', 'cleanup-fail-batch', 'post-cleanup-ok', 20);
    expect(postCleanupWorker.code).toBe(0);
    expect(fs.existsSync(path.join(outDir, 'cleanup-fail-batch', 'manifest.json'))).toBe(true);

    // SIGKILL orphan lock + TWO competing child reclaimers racing for the permanent immutable lock inode
    const contendedBatch = 'contended-stale-py';
    const doomedChild = spawn(
      process.execPath,
      [lockWorkerScript, 'crash', outDir, contendedBatch, dummyInput, 'doomed-key', '0'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    await new Promise<void>((resolve, reject) => {
      let buf = '';
      doomedChild.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('LOCKED_READY')) resolve();
      });
      doomedChild.once('exit', (code) => {
        if (!buf.includes('LOCKED_READY')) reject(new Error(`Doomed child exited prematurely: ${code}`));
      });
    });
    const lockInoBeforeCrash = fs.statSync(path.join(outDir, `.prepare-${contendedBatch}.lock`), {
      bigint: true,
    }).ino;
    doomedChild.kill('SIGKILL');
    await new Promise<void>((resolve) => doomedChild.once('exit', () => resolve()));
    await new Promise((r) => setTimeout(r, 80));

    const [reclaimerA, reclaimerB] = await Promise.all([
      spawnWorker('normal', contendedBatch, 'reclaimer-alpha', 250),
      spawnWorker('normal', contendedBatch, 'reclaimer-beta', 250),
    ]);

    const outcomes = [reclaimerA, reclaimerB];
    const winners = outcomes.filter((o) => o.code === 0);
    const losers = outcomes.filter((o) => o.code !== 0);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.stderr).toMatch(/Concurrent prepareMediaBatch already holds lock/);
    expect(
      fs.statSync(path.join(outDir, `.prepare-${contendedBatch}.lock`), { bigint: true }).ino,
    ).toBe(lockInoBeforeCrash);

    const winnerParsed = JSON.parse(winners[0]!.stdout.trim()) as { status: string; key: string };
    const staleManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, contendedBatch, 'manifest.json'), 'utf8'),
    ) as { items: Array<{ externalKey: string }> };
    expect(staleManifest.items).toHaveLength(1);
    expect(staleManifest.items[0]!.externalKey).toBe(winnerParsed.key);

    // CLI wrapper smoke execution with real FFmpeg
    const cliClip = path.join(dir, 'cli-src.mp4');
    runFfmpegFixture([
      '-f',
      'lavfi',
      '-i',
      'color=c=#223344:s=320x180:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-c:a',
      'aac',
      cliClip,
    ]);

    const cliOut = execFileSync(
      path.join(REPO_ROOT, 'tools/media/prepare-media'),
      [
        '--batch-id',
        'cli-batch',
        '--out-dir',
        outDir,
        '--input',
        cliClip,
        '--source-key',
        'local-auth',
        '--external-key',
        'cli-ep-1',
        '--title',
        'CLI 测试集',
        '--preset',
        'ultrafast',
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    const parsedCli = JSON.parse(cliOut) as { manifestPath: string };
    expect(fs.existsSync(parsedCli.manifestPath)).toBe(true);
  }, 45_000);

  it('validates Debian README volume/staging permissions, systemd --user unit isolation, dual-output xrandr check, and token-guarded overlapping session teardown', async () => {
    const dir = makeShortTempDir();
    const daemonUnitPath = path.join(REPO_ROOT, 'deploy/debian/systemd/user/edge-daemon.service');
    const targetUnitPath = path.join(REPO_ROOT, 'deploy/debian/systemd/user/tv-session.target');
    const kioskUnitPath = path.join(REPO_ROOT, 'deploy/debian/systemd/user/tv-kiosk.service');
    const autostartPath = path.join(REPO_ROOT, 'deploy/debian/session/openbox-autostart.sh');
    const xsessionPath = path.join(REPO_ROOT, 'deploy/debian/session/kiosk-xsession.sh');
    const readmePath = path.join(REPO_ROOT, 'deploy/debian/README.md');

    const daemonUnit = fs.readFileSync(daemonUnitPath, 'utf8');
    const targetUnit = fs.readFileSync(targetUnitPath, 'utf8');
    const kioskUnit = fs.readFileSync(kioskUnitPath, 'utf8');
    const autostart = fs.readFileSync(autostartPath, 'utf8');
    const readme = fs.readFileSync(readmePath, 'utf8');

    // README must enforce mountpoint fail-fast, .laodou-media-volume, and 0700 .staging owned by kiosk
    expect(readme).toContain(MEDIA_VOLUME_MARKER_FILENAME);
    expect(readme).toContain('mountpoint -q /srv/tv-media');
    expect(readme).toContain('/srv/tv-media/.staging');
    expect(readme).toContain('-m 0700 /srv/tv-media/.staging');
    expect(readme).toContain('kiosk-xsession.sh ~/.xsession');

    // Executable bits + valid bash syntax
    expect(fs.statSync(autostartPath).mode & 0o111).not.toBe(0);
    expect(fs.statSync(xsessionPath).mode & 0o111).not.toBe(0);
    execFileSync('bash', ['-n', autostartPath], { stdio: 'pipe' });
    execFileSync('bash', ['-n', xsessionPath], { stdio: 'pipe' });

    // Unit isolation checks
    expect(daemonUnit).toContain('WantedBy=default.target');
    expect(daemonUnit).not.toMatch(/PartOf=.*tv-/);
    expect(daemonUnit).not.toMatch(/BindsTo=.*tv-/);
    expect(daemonUnit).toContain('UMask=0077');
    expect(daemonUnit).toContain('TZ=Asia/Shanghai');
    expect(daemonUnit).toContain('LAODOU_CONTROL_SOCKET=%t/laodou-tv/control.sock');
    expect(daemonUnit).toContain('LAODOU_MEDIA_ROOT=/srv/tv-media');

    expect(targetUnit).toContain('edge-daemon.service');
    expect(kioskUnit).toContain('PartOf=tv-session.target');
    expect(kioskUnit).toContain('WantedBy=tv-session.target');
    expect(kioskUnit).toContain('Wants=edge-daemon.service');
    expect(kioskUnit).not.toMatch(/Requires=.*edge-daemon/);
    expect(kioskUnit).not.toMatch(/BindsTo=.*edge-daemon/);
    expect(kioskUnit).toContain('RestartSec=0.3');
    expect(kioskUnit).toContain('LAODOU_CONTROL_SOCKET=%t/laodou-tv/control.sock');
    expect(kioskUnit).toContain('LAODOU_OBJECTS_DIR=/srv/tv-media/objects');
    expect(autostart).not.toContain('dpms force off');

    const mockBin = path.join(dir, 'bin');
    const runtimeDir = path.join(dir, 'runtime');
    const callLog = path.join(dir, 'calls.log');
    fs.mkdirSync(mockBin, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });

    const writeStub = (name: string, body: string) => {
      const p = path.join(mockBin, name);
      fs.writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    };

    writeStub(
      'xdpyinfo',
      `echo "xdpyinfo" >> "${callLog}"\n[ ! -f "\${MOCK_X_DOWN_FLAG:-/nonexistent}" ]`,
    );
    writeStub(
      'xrandr',
      `echo "xrandr $*" >> "${callLog}"
if [ "$1" = "--query" ]; then
  if [ "\${MOCK_DUAL_OUTPUT_MISMATCH:-0}" = "1" ]; then
    echo "HDMI-1 connected primary 1280x720+0+0"
    echo "   1280x720      60.00*+"
    echo "HDMI-2 connected 1920x1080+0+0"
    echo "   1920x1080     60.00*+"
  else
    echo "HDMI-1 connected primary 1920x1080+0+0"
    echo "   1920x1080     60.00*+"
  fi
fi`,
    );
    writeStub(
      'xset',
      `echo "xset $*" >> "${callLog}"
if [ "$1" = "q" ]; then
  if [ "\${MOCK_DPMS_FAIL:-0}" = "1" ]; then
    echo "DPMS is Enabled"
  else
    echo "DPMS is Disabled"
  fi
fi`,
    );

    const sysStateFile = path.join(dir, 'systemd-state.json');
    const sysSimScript = path.join(dir, 'systemd-sim.mjs');
    fs.writeFileSync(
      sysStateFile,
      JSON.stringify({
        importedEnv: {},
        targetActive: false,
        kioskInstance: 0,
        kioskDisplay: null,
        kioskXauthority: null,
        edgeDaemonTouched: false,
        calls: [],
        events: [],
      }),
    );
    fs.writeFileSync(
      sysSimScript,
      `import fs from 'node:fs';
const stateFile = ${JSON.stringify(sysStateFile)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const writeState = (s) => {
  const tmpFile = stateFile + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(s));
  fs.renameSync(tmpFile, stateFile);
};
const state = readState();
state.calls.push(args.join(' '));
if (args.join(' ').includes('edge-daemon')) state.edgeDaemonTouched = true;
const filtered = args.filter((a) => a !== '--user' && a !== '--no-block');
const cmd = filtered[0];
const rest = filtered.slice(1);
if (cmd === 'import-environment') {
  for (const name of rest) {
    if (process.env[name] !== undefined) state.importedEnv[name] = process.env[name];
  }
  state.events.push('import-environment:' + (state.importedEnv.DISPLAY ?? ''));
  writeState(state);
} else if (cmd === 'start' && rest.includes('tv-session.target')) {
  // Real systemd behavior: start on already-active target is a NO-OP and keeps old Electron env!
  if (!state.targetActive) {
    state.targetActive = true;
    state.kioskInstance += 1;
    state.kioskDisplay = state.importedEnv.DISPLAY ?? null;
    state.kioskXauthority = state.importedEnv.XAUTHORITY ?? null;
    state.events.push('start:' + state.kioskInstance);
  }
  writeState(state);
} else if (cmd === 'restart' && rest.includes('tv-session.target')) {
  state.events.push('restart:start:' + (state.importedEnv.DISPLAY ?? ''));
  state.targetActive = true;
  state.kioskInstance += 1;
  state.kioskDisplay = state.importedEnv.DISPLAY ?? null;
  state.kioskXauthority = state.importedEnv.XAUTHORITY ?? null;
  state.events.push('restart:end:' + state.kioskInstance + ':' + (state.kioskDisplay ?? ''));
  writeState(state);
} else if (cmd === 'stop' && rest.includes('tv-session.target')) {
  state.events.push('stop:start');
  writeState(state);
  const holdFlag = process.env.MOCK_STOP_HOLD_FLAG;
  if (holdFlag && fs.existsSync(holdFlag)) {
    const holdMs = Number(process.env.MOCK_STOP_HOLD_MS || '2300');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
  }
  const latest = readState();
  latest.targetActive = false;
  latest.kioskDisplay = null;
  latest.kioskXauthority = null;
  latest.events.push('stop:end');
  writeState(latest);
} else {
  writeState(state);
}
`,
    );

    const readSysState = () =>
      JSON.parse(fs.readFileSync(sysStateFile, 'utf8')) as {
        importedEnv: Record<string, string>;
        targetActive: boolean;
        kioskInstance: number;
        kioskDisplay: string | null;
        kioskXauthority: string | null;
        edgeDaemonTouched: boolean;
        calls: string[];
        events: string[];
      };

    writeStub(
      'xdpyinfo',
      `echo "xdpyinfo" >> "${callLog}"
if [ -n "\${MOCK_X_READY_FLAG:-}" ] && [ ! -f "\${MOCK_X_READY_FLAG}" ]; then
  exit 1
fi
[ ! -f "\${MOCK_X_DOWN_FLAG:-/nonexistent}" ]`,
    );
    writeStub('systemctl', `"${process.execPath}" "${sysSimScript}" "$@"\necho "systemctl $*" >> "${callLog}"`);
    writeStub(
      'openbox-session',
      `"${autostartPath}" &
while [ ! -f "\${MOCK_EXIT_FLAG}" ]; do
  sleep 0.05
done
wait || true`,
    );

    const xauth0 = path.join(dir, '.Xauthority-0');
    const xauth1 = path.join(dir, '.Xauthority-1');
    const envBase = {
      ...process.env,
      PATH: `${mockBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      DISPLAY: ':0',
      XAUTHORITY: xauth0,
      XDG_RUNTIME_DIR: runtimeDir,
      LAODOU_HDMI_OUTPUT: 'HDMI-1',
      LAODOU_WATCHDOG_INTERVAL_SEC: '0.05',
    };

    // 1. Dual-output negative case: HDMI-2 is 1920x1080*60, selected HDMI-1 stays 1280x720 -> MUST FAIL!
    fs.writeFileSync(callLog, '');
    expect(() =>
      execFileSync(autostartPath, [], {
        env: { ...envBase, MOCK_DUAL_OUTPUT_MISMATCH: '1' },
        stdio: 'pipe',
      }),
    ).toThrow();
    expect(readSysState().targetActive).toBe(false);
    expect(readSysState().kioskInstance).toBe(0);

    // 2. DPMS failure case -> MUST FAIL before touching tv-session.target
    fs.writeFileSync(callLog, '');
    expect(() =>
      execFileSync(autostartPath, [], {
        env: { ...envBase, MOCK_DPMS_FAIL: '1' },
        stdio: 'pipe',
      }),
    ).toThrow();
    expect(readSysState().targetActive).toBe(false);
    expect(readSysState().kioskInstance).toBe(0);

    // 3. Overlapping quick re-login with stateful systemd simulator:
    //    Session 1 starts on DISPLAY=:0 -> Kiosk instance 1 runs on :0.
    //    Session 2 starts on DISPLAY=:1 BEFORE Session 1 unwinds -> Kiosk MUST restart to instance 2 on :1!
    //    Session 1 exits -> Kiosk instance 2 stays active on :1!
    //    Session 2 exits -> target stops cleanly, edge-daemon untouched!
    fs.writeFileSync(callLog, '');
    const exitFlag1 = path.join(dir, 'exit-1');
    const exitFlag2 = path.join(dir, 'exit-2');

    const session1 = spawn(xsessionPath, [], {
      env: { ...envBase, DISPLAY: ':0', XAUTHORITY: xauth0, MOCK_EXIT_FLAG: exitFlag1 },
      stdio: 'pipe',
    });

    const waitUntil = async (pred: () => boolean, label: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };
    const waitExit = (child: ReturnType<typeof spawn>) =>
      new Promise<number | null>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(child.exitCode);
          return;
        }
        child.once('exit', (code) => resolve(code));
      });

    await waitUntil(() => readSysState().kioskInstance === 1, 'Session 1 Kiosk instance 1');
    expect(readSysState().kioskDisplay).toBe(':0');
    expect(readSysState().kioskXauthority).toBe(xauth0);

    // Quick re-login: Session 2 supersedes on DISPLAY=:1 / XAUTHORITY=xauth1 while Session 1 is still alive
    const session2 = spawn(xsessionPath, [], {
      env: { ...envBase, DISPLAY: ':1', XAUTHORITY: xauth1, MOCK_EXIT_FLAG: exitFlag2 },
      stdio: 'pipe',
    });

    await waitUntil(() => readSysState().kioskInstance === 2, 'Session 2 Kiosk restart to instance 2');
    expect(readSysState().targetActive).toBe(true);
    expect(readSysState().kioskDisplay).toBe(':1');
    expect(readSysState().kioskXauthority).toBe(xauth1);

    // Session 1 exits while Session 2 owns token -> Kiosk MUST stay active on :1!
    fs.writeFileSync(exitFlag1, '1');
    await new Promise<void>((resolve) => session1.once('exit', () => resolve()));
    await new Promise((r) => setTimeout(r, 150));
    expect(readSysState().targetActive).toBe(true);
    expect(readSysState().kioskInstance).toBe(2);
    expect(readSysState().kioskDisplay).toBe(':1');

    // Session 2 exits -> tv-session.target stops and edge-daemon is NEVER touched
    fs.writeFileSync(exitFlag2, '1');
    await new Promise<void>((resolve) => session2.once('exit', () => resolve()));
    await waitUntil(() => !readSysState().targetActive, 'Session 2 stop tv-session.target');
    expect(readSysState().edgeDaemonTouched).toBe(false);

    // 4. Slow X11 probe race: Session A starts with delayed xdpyinfo (DISPLAY=:0);
    //    Session B starts quickly (DISPLAY=:1), takes ownership and runs Kiosk on :1;
    //    then Session A's slow xdpyinfo unblocks -> Session A MUST abort handover without reverting token or Kiosk!
    const xReadyFlagA = path.join(dir, 'x-ready-a');
    const exitFlagA = path.join(dir, 'exit-a');
    const exitFlagB = path.join(dir, 'exit-b');
    const tokenPath = path.join(runtimeDir, 'laodou-tv', 'session.token');

    const sessionA = spawn(xsessionPath, [], {
      env: {
        ...envBase,
        DISPLAY: ':0',
        XAUTHORITY: xauth0,
        LAODOU_SESSION_TOKEN: 'slow-tok-a',
        MOCK_X_READY_FLAG: xReadyFlagA,
        MOCK_EXIT_FLAG: exitFlagA,
      },
      stdio: 'pipe',
    });
    await waitUntil(
      () => fs.existsSync(tokenPath) && fs.readFileSync(tokenPath, 'utf8') === 'slow-tok-a',
      'Session A writes slow-tok-a',
    );

    const sessionB = spawn(xsessionPath, [], {
      env: {
        ...envBase,
        DISPLAY: ':1',
        XAUTHORITY: xauth1,
        LAODOU_SESSION_TOKEN: 'fast-tok-b',
        MOCK_EXIT_FLAG: exitFlagB,
      },
      stdio: 'pipe',
    });
    await waitUntil(
      () => readSysState().kioskInstance === 3 && readSysState().kioskDisplay === ':1',
      'Session B takes over Kiosk on :1',
    );
    expect(fs.readFileSync(tokenPath, 'utf8')).toBe('fast-tok-b');

    // Unblock Session A's slow xdpyinfo so Session A completes X11 checks and reaches serialized handover
    fs.writeFileSync(xReadyFlagA, '1');
    await new Promise((r) => setTimeout(r, 400));

    // Session A's late autostart MUST NOT revert session.token, ENV DISPLAY, or running Kiosk instance!
    expect(fs.readFileSync(tokenPath, 'utf8')).toBe('fast-tok-b');
    const finalRaceState = readSysState();
    expect(finalRaceState.targetActive).toBe(true);
    expect(finalRaceState.kioskInstance).toBe(3);
    expect(finalRaceState.kioskDisplay).toBe(':1');
    expect(finalRaceState.importedEnv.DISPLAY).toBe(':1');
    expect(finalRaceState.edgeDaemonTouched).toBe(false);

    fs.writeFileSync(exitFlagA, '1');
    fs.writeFileSync(exitFlagB, '1');
    await Promise.all([
      new Promise<void>((resolve) => sessionA.once('exit', () => resolve())),
      new Promise<void>((resolve) => sessionB.once('exit', () => resolve())),
    ]);
    await waitUntil(() => !readSysState().targetActive, 'Session B cleanup stops target');

    // 5. Slow >2s systemctl inside session.lock: kernel mutex MUST NOT be broken by impatient waiters!
    //    - Session 1 holds session.lock inside `stop` for 2.6s.
    //    - Session 2 (0.6s timeout) and Session 3 (6s timeout) are BOTH spawned immediately when `stop:start` fires:
    //      Session 2 fails cleanly on timeout; Session 3 genuinely waits >2s behind the live lock and restarts
    //      Kiosk strictly AFTER `stop:end`.
    const stopHoldFlag = path.join(dir, 'hold-stop.flag');
    const exitFlagHold1 = path.join(dir, 'exit-hold-1');
    const exitFlagTimeout2 = path.join(dir, 'exit-timeout-2');
    const exitFlagQueued3 = path.join(dir, 'exit-queued-3');
    const xauth2 = path.join(dir, '.Xauthority-2');

    const holdSession1 = spawn(xsessionPath, [], {
      env: {
        ...envBase,
        DISPLAY: ':0',
        XAUTHORITY: xauth0,
        LAODOU_SESSION_TOKEN: 'hold-tok-1',
        MOCK_STOP_HOLD_FLAG: stopHoldFlag,
        MOCK_STOP_HOLD_MS: '2600',
        MOCK_EXIT_FLAG: exitFlagHold1,
      },
      stdio: 'pipe',
    });
    await waitUntil(() => readSysState().kioskInstance === 4, 'Hold Session 1 reaches Kiosk instance 4');

    const prevStopCount = readSysState().events.filter((e) => e === 'stop:start').length;
    fs.writeFileSync(stopHoldFlag, '1');
    fs.writeFileSync(exitFlagHold1, '1');
    await waitUntil(
      () => readSysState().events.filter((e) => e === 'stop:start').length === prevStopCount + 1,
      'Hold Session 1 enters 2.6s systemctl stop inside lock',
    );
    const prevStopEndCount = readSysState().events.filter((e) => e === 'stop:end').length;

    const queuedStartMs = Date.now();
    // Spawn short-timeout Session 2 and long-timeout Session 3 concurrently while Session 1 holds lock >2s
    const timeoutSession2 = spawn(xsessionPath, [], {
      env: {
        ...envBase,
        DISPLAY: ':1',
        XAUTHORITY: xauth1,
        LAODOU_SESSION_TOKEN: 'timeout-tok-2',
        LAODOU_SESSION_LOCK_TIMEOUT_SEC: '0.6',
        MOCK_EXIT_FLAG: exitFlagTimeout2,
      },
      stdio: 'pipe',
    });
    const queuedSession3 = spawn(xsessionPath, [], {
      env: {
        ...envBase,
        DISPLAY: ':2',
        XAUTHORITY: xauth2,
        LAODOU_SESSION_TOKEN: 'queued-tok-3',
        LAODOU_SESSION_LOCK_TIMEOUT_SEC: '6',
        MOCK_EXIT_FLAG: exitFlagQueued3,
      },
      stdio: 'pipe',
    });

    const timeoutCode = await waitExit(timeoutSession2);
    expect(timeoutCode).not.toBe(0);
    // While Session 1 is STILL inside its 2.6s stop, queuedSession3 MUST still be waiting (`kioskInstance` === 4)
    expect(readSysState().kioskInstance).toBe(4);
    if (fs.existsSync(tokenPath)) {
      expect(fs.readFileSync(tokenPath, 'utf8')).not.toBe('timeout-tok-2');
    }

    await waitUntil(() => readSysState().kioskInstance === 5, 'Queued Session 3 runs strictly after hold releases');
    expect(Date.now() - queuedStartMs).toBeGreaterThanOrEqual(2000);
    const heldEvents = readSysState().events;
    let stopEndIdx = -1;
    let seenEnds = 0;
    for (let i = 0; i < heldEvents.length; i += 1) {
      if (heldEvents[i] === 'stop:end') {
        seenEnds += 1;
        if (seenEnds === prevStopEndCount + 1) {
          stopEndIdx = i;
          break;
        }
      }
    }
    const queuedRestartIdx = heldEvents.indexOf('restart:start::2');
    expect(stopEndIdx).toBeGreaterThan(-1);
    expect(queuedRestartIdx).toBeGreaterThan(stopEndIdx);
    expect(readSysState().kioskDisplay).toBe(':2');
    expect(readSysState().kioskXauthority).toBe(xauth2);

    fs.rmSync(stopHoldFlag, { force: true });
    fs.writeFileSync(exitFlagQueued3, '1');
    await Promise.all([waitExit(holdSession1), waitExit(queuedSession3)]);
    expect(readSysState().edgeDaemonTouched).toBe(false);
  }, 20_000);
});
