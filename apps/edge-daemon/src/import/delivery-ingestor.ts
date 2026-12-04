import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DeliveryIdSchema,
  DeliveryManifestInputSchema,
  type DeliveryManifestInput,
  type DeliveryRecord,
  type DeliveryStatus,
} from '@laodou/contracts';
import type { Phase2Repository } from '../db/phase2-repository.js';
import { ImportConflictError, type EdgeRepository } from '../db/repository.js';
import { MediaProbeError, probeMediaFile } from '../platform/ffprobe.js';
import {
  assertAudioLoudnessWithinSpec,
  measureDeliveredAudioLoudness,
  MediaLoudnessError,
} from '../platform/loudness.js';
import {
  verifyMediaVolume,
  verifySameFilesystem,
  type VerifyMediaVolumeOptions,
} from '../platform/volume-guard.js';

export const DEFAULT_MAX_VOLUME_USED_RATIO = 0.85;
export const MAX_DELIVERY_CHUNK_BYTES = 16 * 1024 * 1024;

export interface VolumeUsageInfo {
  totalBytes: number;
  availableBytes: number;
}

export class DeliveryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryValidationError';
  }
}

export class DeliveryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryNotFoundError';
  }
}

export class DeliveryConflictError extends Error {
  readonly details?: Record<string, unknown>;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DeliveryConflictError';
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export class DeliveryCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryCapacityError';
  }
}

export interface DeliveryIngestorOptions {
  mediaRoot: string;
  repository: EdgeRepository;
  phase2Repository: Phase2Repository;
  volumeOptions?: VerifyMediaVolumeOptions;
  ffprobeBin?: string;
  ffmpegBin?: string;
  maxVolumeUsedRatio?: number;
  getVolumeUsage?: (mediaRoot: string) => VolumeUsageInfo;
  nowMs?: () => number;
  onCommitted?: () => void;
}

function deterministicItemId(sourceKey: string, externalKey: string): string {
  const digest = createHash('sha256')
    .update(`${sourceKey}\u0000${externalKey}`)
    .digest('hex')
    .slice(0, 24);
  return `item_${digest}`;
}

function defaultGetVolumeUsage(mediaRoot: string): VolumeUsageInfo {
  const stat = fs.statfsSync(mediaRoot);
  return {
    totalBytes: Number(stat.blocks) * Number(stat.bsize),
    availableBytes: Number(stat.bavail) * Number(stat.bsize),
  };
}

function fsyncFile(filePath: string): void {
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDirectory(dirPath: string): void {
  const fd = fs.openSync(dirPath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function assertRegularNonSymlinkFile(filePath: string): fs.Stats {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DeliveryValidationError(`Expected regular non-symlink file at ${filePath}`);
  }
  return st;
}

function normalizeManifest(m: DeliveryManifestInput): Record<string, unknown> {
  return {
    delivery_id: m.delivery_id,
    source_key: m.source_key,
    source_url: m.source_url,
    canonical_work_id: m.canonical_work_id,
    license_state: m.license_state,
    permission_note: m.permission_note,
    file_size_bytes: m.file_size_bytes,
    sha256: m.sha256,
    title: m.title,
    series: m.series ?? null,
    series_order: m.series_order ?? null,
    primary_subtopic: m.primary_subtopic ?? null,
    emotional_intensity: m.emotional_intensity ?? null,
    target_campaign_draft_id: m.target_campaign_draft_id ?? null,
    inbox_submission_id: m.inbox_submission_id ?? null,
  };
}

function writeJsonAtomic(destPath: string, payload: unknown): void {
  const dir = path.dirname(destPath);
  const tmpPath = path.join(dir, `.${path.basename(destPath)}.${randomUUID()}.tmp`);
  const content = JSON.stringify(payload, null, 2);
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
    throw err;
  }
}

/**
 * Durable, same-filesystem resumable external MP4 + manifest delivery coordinator.
 * Stages chunks into `<mediaRoot>/.staging/deliveries/`, enforces an 85% disk ceiling,
 * verifies SHA-256 + ffprobe BT.709 H.264/AAC-LC + `-16 LUFS / <= -1.5 dBTP` loudness,
 * atomically promotes to `objects/<sha256>.mp4`, commits SQLite `items`, and auto-links `inbox`.
 */
export class DeliveryIngestor {
  private readonly mediaRoot: string;
  private readonly repository: EdgeRepository;
  private readonly phase2Repository: Phase2Repository;
  private readonly volumeOptions: VerifyMediaVolumeOptions | undefined;
  private readonly ffprobeBin: string | undefined;
  private readonly ffmpegBin: string | undefined;
  private readonly maxVolumeUsedRatio: number;
  private readonly getVolumeUsage: (mediaRoot: string) => VolumeUsageInfo;
  private readonly nowMs: () => number;
  private readonly onCommitted: (() => void) | undefined;
  private readonly activeLocks = new Set<string>();

  constructor(options: DeliveryIngestorOptions) {
    this.mediaRoot = options.mediaRoot;
    this.repository = options.repository;
    this.phase2Repository = options.phase2Repository;
    this.volumeOptions = options.volumeOptions;
    this.ffprobeBin = options.ffprobeBin;
    this.ffmpegBin = options.ffmpegBin;
    this.maxVolumeUsedRatio = options.maxVolumeUsedRatio ?? DEFAULT_MAX_VOLUME_USED_RATIO;
    this.getVolumeUsage = options.getVolumeUsage ?? defaultGetVolumeUsage;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onCommitted = options.onCommitted;
  }

  private assertValidDeliveryId(deliveryId: string): void {
    const parsed = DeliveryIdSchema.safeParse(deliveryId);
    if (!parsed.success) {
      throw new DeliveryValidationError(`Invalid deliveryId "${deliveryId}"`);
    }
  }

  private ensureDeliveriesDirs(): {
    objectsDir: string;
    stagingDir: string;
    deliveriesDir: string;
  } {
    const { objectsDir, stagingDir } = verifyMediaVolume(this.mediaRoot, this.volumeOptions);
    verifySameFilesystem(stagingDir, objectsDir);

    const deliveriesDir = path.join(stagingDir, 'deliveries');
    if (fs.existsSync(deliveriesDir)) {
      const st = fs.lstatSync(deliveriesDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new DeliveryValidationError(`Deliveries staging path must be a real directory: ${deliveriesDir}`);
      }
      fs.chmodSync(deliveriesDir, 0o700);
    } else {
      fs.mkdirSync(deliveriesDir, { recursive: true, mode: 0o700 });
    }
    verifySameFilesystem(deliveriesDir, objectsDir);

    return { objectsDir, stagingDir, deliveriesDir };
  }

  private deliveryPaths(deliveriesDir: string, deliveryId: string) {
    return {
      metaPath: path.join(deliveriesDir, `${deliveryId}.meta.json`),
      partPath: path.join(deliveriesDir, `${deliveryId}.part`),
    };
  }

  private assertVolumeCapacity(additionalBytes: number): void {
    const usage = this.getVolumeUsage(this.mediaRoot);
    if (!Number.isFinite(usage.totalBytes) || usage.totalBytes <= 0 || !Number.isFinite(usage.availableBytes)) {
      throw new DeliveryCapacityError('Unable to determine media volume disk capacity');
    }
    const usedBytes = Math.max(0, usage.totalBytes - Math.max(0, usage.availableBytes));
    const projectedRatio = (usedBytes + Math.max(0, additionalBytes)) / usage.totalBytes;
    if (projectedRatio > this.maxVolumeUsedRatio) {
      const projectedPct = (projectedRatio * 100).toFixed(1);
      const limitPct = (this.maxVolumeUsedRatio * 100).toFixed(0);
      throw new DeliveryCapacityError(
        `Media volume capacity guard rejected upload: projected usage ${projectedPct}% exceeds ${limitPct}% ceiling`,
      );
    }
  }

  private readMetaIfExists(metaPath: string, partPath: string): DeliveryRecord | null {
    if (!fs.existsSync(metaPath)) return null;
    assertRegularNonSymlinkFile(metaPath);
    const record = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as DeliveryRecord;
    if (record.status === 'receiving' && fs.existsSync(partPath)) {
      const st = assertRegularNonSymlinkFile(partPath);
      return { ...record, receivedBytes: st.size };
    }
    return record;
  }

  private withDeliveryLock<T>(deliveryId: string, fn: () => Promise<T>): Promise<T> {
    if (this.activeLocks.has(deliveryId)) {
      throw new DeliveryConflictError(
        `Another operation is already in progress for delivery "${deliveryId}"`,
      );
    }
    this.activeLocks.add(deliveryId);
    return fn().finally(() => {
      this.activeLocks.delete(deliveryId);
    });
  }

  initDelivery(input: DeliveryManifestInput): { deduplicated: boolean; delivery: DeliveryRecord } {
    const parsed = DeliveryManifestInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new DeliveryValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
      );
    }
    const manifest = parsed.data;

    const source = this.repository.getSource(manifest.source_key);
    if (!source) {
      throw new DeliveryValidationError(`Unknown source_key "${manifest.source_key}"`);
    }
    if (source.licenseState !== 'offline_authorized') {
      throw new DeliveryValidationError(
        `Source "${manifest.source_key}" is not offline_authorized (licenseState=${source.licenseState})`,
      );
    }

    if (manifest.inbox_submission_id !== undefined && manifest.inbox_submission_id !== null) {
      const inboxItem = this.phase2Repository.getInboxItem(manifest.inbox_submission_id);
      if (!inboxItem) {
        throw new DeliveryValidationError(
          `Unknown inbox_submission_id "${manifest.inbox_submission_id}"`,
        );
      }
    }

    const existingItem = this.repository.findExistingItemByExternalKey(
      manifest.source_key,
      manifest.canonical_work_id,
    );
    if (
      existingItem &&
      (existingItem.assetSha256 !== manifest.sha256 || existingItem.bytes !== manifest.file_size_bytes)
    ) {
      throw new DeliveryConflictError(
        `Canonical work "${manifest.canonical_work_id}" under source "${manifest.source_key}" already exists with conflicting sha256 or byte size`,
      );
    }

    const { deliveriesDir } = this.ensureDeliveriesDirs();
    const { metaPath, partPath } = this.deliveryPaths(deliveriesDir, manifest.delivery_id);
    const existingDelivery = this.readMetaIfExists(metaPath, partPath);

    if (existingDelivery) {
      const sameManifest =
        JSON.stringify(normalizeManifest(existingDelivery.manifest)) ===
        JSON.stringify(normalizeManifest(manifest));
      if (!sameManifest) {
        throw new DeliveryConflictError(
          `delivery_id "${manifest.delivery_id}" already exists with a different manifest`,
        );
      }
      return { deduplicated: true, delivery: existingDelivery };
    }

    this.assertVolumeCapacity(manifest.file_size_bytes);

    const now = this.nowMs();
    const record: DeliveryRecord = {
      deliveryId: manifest.delivery_id,
      manifest,
      status: 'receiving',
      receivedBytes: 0,
      itemId: null,
      durationMs: null,
      integratedLufs: null,
      truePeakDbtp: null,
      lraLu: null,
      errorMessage: null,
      createdAtMs: now,
      updatedAtMs: now,
    };

    const partFd = fs.openSync(partPath, 'wx', 0o600);
    fs.closeSync(partFd);
    try {
      writeJsonAtomic(metaPath, record);
    } catch (err) {
      try {
        fs.unlinkSync(partPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    return { deduplicated: false, delivery: record };
  }

  getDelivery(deliveryId: string): DeliveryRecord | null {
    this.assertValidDeliveryId(deliveryId);
    const { deliveriesDir } = this.ensureDeliveriesDirs();
    const { metaPath, partPath } = this.deliveryPaths(deliveriesDir, deliveryId);
    return this.readMetaIfExists(metaPath, partPath);
  }

  listDeliveries(options?: { status?: DeliveryStatus }): DeliveryRecord[] {
    const { deliveriesDir } = this.ensureDeliveriesDirs();
    const entries = fs.readdirSync(deliveriesDir, { withFileTypes: true });
    const records: DeliveryRecord[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;
      const deliveryId = entry.name.slice(0, -'.meta.json'.length);
      if (!DeliveryIdSchema.safeParse(deliveryId).success) continue;
      const { metaPath, partPath } = this.deliveryPaths(deliveriesDir, deliveryId);
      const record = this.readMetaIfExists(metaPath, partPath);
      if (!record) continue;
      if (options?.status !== undefined && record.status !== options.status) continue;
      records.push(record);
    }

    records.sort((a, b) =>
      b.updatedAtMs !== a.updatedAtMs
        ? b.updatedAtMs - a.updatedAtMs
        : a.deliveryId.localeCompare(b.deliveryId),
    );
    return records;
  }

  writeChunk(params: {
    deliveryId: string;
    start: number;
    end: number;
    total: number;
    stream: NodeJS.ReadableStream;
  }): Promise<DeliveryRecord> {
    this.assertValidDeliveryId(params.deliveryId);
    return this.withDeliveryLock(params.deliveryId, async () => {
      const { deliveriesDir } = this.ensureDeliveriesDirs();
      const { metaPath, partPath } = this.deliveryPaths(deliveriesDir, params.deliveryId);
      const record = this.readMetaIfExists(metaPath, partPath);
      if (!record) {
        throw new DeliveryNotFoundError(`Delivery "${params.deliveryId}" not found`);
      }
      if (record.status !== 'receiving') {
        throw new DeliveryConflictError(
          `Delivery "${params.deliveryId}" cannot accept chunks in status "${record.status}"`,
        );
      }
      if (!fs.existsSync(partPath)) {
        throw new DeliveryNotFoundError(`Staging part file missing for delivery "${params.deliveryId}"`);
      }

      const partStat = assertRegularNonSymlinkFile(partPath);
      const currentSize = partStat.size;

      if (params.total !== record.manifest.file_size_bytes) {
        throw new DeliveryValidationError(
          `Content-Range total ${params.total} does not match manifest file_size_bytes ${record.manifest.file_size_bytes}`,
        );
      }
      if (
        !Number.isInteger(params.start) ||
        !Number.isInteger(params.end) ||
        params.start < 0 ||
        params.end < params.start ||
        params.end >= params.total
      ) {
        throw new DeliveryValidationError(
          `Invalid byte range ${params.start}-${params.end}/${params.total}`,
        );
      }

      const expectedChunkBytes = params.end - params.start + 1;
      if (expectedChunkBytes > MAX_DELIVERY_CHUNK_BYTES) {
        throw new DeliveryValidationError(
          `Chunk size ${expectedChunkBytes} exceeds limit of ${MAX_DELIVERY_CHUNK_BYTES} bytes`,
        );
      }

      if (params.start !== currentSize) {
        throw new DeliveryConflictError(
          `Chunk offset mismatch: expected offset ${currentSize}, got ${params.start}`,
          { expectedOffset: currentSize },
        );
      }

      this.assertVolumeCapacity(expectedChunkBytes);

      const writeStream = fs.createWriteStream(partPath, { flags: 'r+', start: params.start });
      let writtenBytes = 0;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let overflowed = false;

        const finishErr = (err: Error) => {
          if (settled) return;
          settled = true;
          params.stream.off('data', onData);
          params.stream.off('end', onEnd);
          params.stream.off('error', onReadErr);
          params.stream.off('aborted', onAborted);
          writeStream.off('error', onWriteErr);
          writeStream.destroy();
          reject(err);
        };

        const onData = (chunk: Buffer | string) => {
          if (settled || overflowed) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (writtenBytes + buf.byteLength > expectedChunkBytes) {
            overflowed = true;
            finishErr(
              new DeliveryValidationError(
                `Chunk body exceeded declared Content-Range length of ${expectedChunkBytes} bytes`,
              ),
            );
            return;
          }
          writtenBytes += buf.byteLength;
          const canContinue = writeStream.write(buf);
          if (!canContinue) {
            params.stream.pause();
            writeStream.once('drain', () => {
              if (!settled) params.stream.resume();
            });
          }
        };

        const onEnd = () => {
          if (settled || overflowed) return;
          if (writtenBytes !== expectedChunkBytes) {
            writeStream.end(() => {
              const actualSize = fs.existsSync(partPath) ? fs.lstatSync(partPath).size : currentSize;
              const syncRec: DeliveryRecord = {
                ...record,
                receivedBytes: actualSize,
                updatedAtMs: this.nowMs(),
              };
              writeJsonAtomic(metaPath, syncRec);
              finishErr(
                new DeliveryValidationError(
                  `Incomplete chunk upload: expected ${expectedChunkBytes} bytes, received ${writtenBytes}`,
                ),
              );
            });
            return;
          }

          writeStream.once('finish', () => {
            if (settled) return;
            settled = true;
            params.stream.off('data', onData);
            params.stream.off('end', onEnd);
            params.stream.off('error', onReadErr);
            params.stream.off('aborted', onAborted);
            writeStream.off('error', onWriteErr);
            resolve();
          });
          writeStream.end();
        };

        const onReadErr = (err: Error) => {
          const actualSize = fs.existsSync(partPath) ? fs.lstatSync(partPath).size : currentSize;
          writeJsonAtomic(metaPath, {
            ...record,
            receivedBytes: actualSize,
            updatedAtMs: this.nowMs(),
          });
          finishErr(new DeliveryValidationError(`Chunk stream error: ${err.message}`));
        };

        const onAborted = () => {
          const actualSize = fs.existsSync(partPath) ? fs.lstatSync(partPath).size : currentSize;
          writeJsonAtomic(metaPath, {
            ...record,
            receivedBytes: actualSize,
            updatedAtMs: this.nowMs(),
          });
          finishErr(new DeliveryValidationError('Client aborted chunk upload'));
        };

        const onWriteErr = (err: Error) => finishErr(err);

        params.stream.on('data', onData);
        params.stream.on('end', onEnd);
        params.stream.on('error', onReadErr);
        params.stream.on('aborted', onAborted);
        writeStream.on('error', onWriteErr);
      }).catch((err) => {
        if (err instanceof DeliveryValidationError && err.message.includes('exceeded declared')) {
          try {
            fs.truncateSync(partPath, params.start);
          } catch {
            // Best-effort revert of overflowing bytes
          }
        }
        throw err;
      });

      const updated: DeliveryRecord = {
        ...record,
        receivedBytes: params.end + 1,
        updatedAtMs: this.nowMs(),
      };
      writeJsonAtomic(metaPath, updated);
      return updated;
    });
  }

  commitDelivery(
    deliveryId: string,
  ): Promise<{ deduplicated: boolean; delivery: DeliveryRecord }> {
    this.assertValidDeliveryId(deliveryId);
    return this.withDeliveryLock(deliveryId, async () => {
      const { objectsDir, deliveriesDir } = this.ensureDeliveriesDirs();
      const { metaPath, partPath } = this.deliveryPaths(deliveriesDir, deliveryId);
      const record = this.readMetaIfExists(metaPath, partPath);
      if (!record) {
        throw new DeliveryNotFoundError(`Delivery "${deliveryId}" not found`);
      }

      if (record.status === 'committed') {
        return { deduplicated: true, delivery: record };
      }
      if (record.status !== 'receiving') {
        throw new DeliveryConflictError(
          `Delivery "${deliveryId}" cannot be committed from status "${record.status}"`,
        );
      }
      if (!fs.existsSync(partPath)) {
        throw new DeliveryConflictError(`Missing part file for delivery "${deliveryId}"`);
      }

      const partStat = assertRegularNonSymlinkFile(partPath);
      if (partStat.size !== record.manifest.file_size_bytes) {
        throw new DeliveryConflictError(
          `Delivery "${deliveryId}" upload is incomplete (${partStat.size}/${record.manifest.file_size_bytes} bytes)`,
          { expectedOffset: partStat.size },
        );
      }

      const verifyingRecord: DeliveryRecord = {
        ...record,
        status: 'verifying',
        receivedBytes: partStat.size,
        updatedAtMs: this.nowMs(),
      };
      writeJsonAtomic(metaPath, verifyingRecord);

      try {
        verifyMediaVolume(this.mediaRoot, this.volumeOptions);
        verifySameFilesystem(partPath, objectsDir);

        const actualSha256 = await computeFileSha256(partPath);
        if (actualSha256 !== record.manifest.sha256) {
          throw new DeliveryValidationError(
            `SHA-256 mismatch for delivery "${deliveryId}": expected ${record.manifest.sha256}, got ${actualSha256}`,
          );
        }

        const probed = await probeMediaFile(partPath, {
          ...(this.ffprobeBin !== undefined ? { ffprobeBin: this.ffprobeBin } : {}),
        });
        const loudness = await measureDeliveredAudioLoudness(partPath, {
          ...(this.ffmpegBin !== undefined ? { ffmpegBin: this.ffmpegBin } : {}),
        });
        assertAudioLoudnessWithinSpec(loudness);

        const source = this.repository.getSource(record.manifest.source_key);
        if (!source || source.licenseState !== 'offline_authorized') {
          throw new DeliveryValidationError(
            `Source "${record.manifest.source_key}" is no longer offline_authorized`,
          );
        }

        verifyMediaVolume(this.mediaRoot, this.volumeOptions);

        const objectPath = path.join(objectsDir, `${record.manifest.sha256}.mp4`);
        if (fs.existsSync(objectPath)) {
          const objStat = assertRegularNonSymlinkFile(objectPath);
          if (objStat.size !== record.manifest.file_size_bytes) {
            throw new DeliveryValidationError(
              `Existing object ${objectPath} byte size differs from verified upload`,
            );
          }
          const objSha = await computeFileSha256(objectPath);
          if (objSha !== record.manifest.sha256) {
            throw new DeliveryValidationError(
              `Existing object ${objectPath} SHA-256 mismatch`,
            );
          }
          fs.unlinkSync(partPath);
        } else {
          fs.renameSync(partPath, objectPath);
        }

        fsyncFile(objectPath);
        fsyncDirectory(objectsDir);

        const itemId = deterministicItemId(
          record.manifest.source_key,
          record.manifest.canonical_work_id,
        );
        const now = this.nowMs();
        const commitRes = this.repository.commitBatchItemsTransaction(
          [
            {
              itemId,
              sourceKey: record.manifest.source_key,
              externalKey: record.manifest.canonical_work_id,
              title: record.manifest.title,
              series: record.manifest.series ?? null,
              seriesOrder: record.manifest.series_order ?? null,
              assetSha256: record.manifest.sha256,
              bytes: record.manifest.file_size_bytes,
              durationMs: probed.durationMs,
              integratedLufs: loudness.integratedLufs,
              truePeakDbtp: loudness.truePeakDbtp,
            },
          ],
          now,
        );

        if (
          record.manifest.inbox_submission_id !== undefined &&
          record.manifest.inbox_submission_id !== null &&
          this.phase2Repository.getInboxItem(record.manifest.inbox_submission_id) !== null
        ) {
          this.phase2Repository.updateInboxItem(
            record.manifest.inbox_submission_id,
            { itemId, status: 'verified' },
            now,
          );
        }

        if (commitRes.insertedCount > 0) {
          this.onCommitted?.();
        }

        const committedRecord: DeliveryRecord = {
          ...verifyingRecord,
          status: 'committed',
          itemId,
          durationMs: probed.durationMs,
          integratedLufs: loudness.integratedLufs,
          truePeakDbtp: loudness.truePeakDbtp,
          lraLu: loudness.lraLu,
          errorMessage: null,
          updatedAtMs: now,
        };
        writeJsonAtomic(metaPath, committedRecord);
        return { deduplicated: false, delivery: committedRecord };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        writeJsonAtomic(metaPath, {
          ...verifyingRecord,
          status: 'failed',
          errorMessage: message,
          updatedAtMs: this.nowMs(),
        });

        if (
          err instanceof MediaProbeError ||
          err instanceof MediaLoudnessError ||
          err instanceof DeliveryValidationError
        ) {
          throw new DeliveryValidationError(message);
        }
        if (err instanceof ImportConflictError || err instanceof DeliveryConflictError) {
          throw new DeliveryConflictError(message);
        }
        throw err;
      }
    });
  }

  deleteDelivery(deliveryId: string): void {
    this.assertValidDeliveryId(deliveryId);
    if (this.activeLocks.has(deliveryId)) {
      throw new DeliveryConflictError(
        `Another operation is already in progress for delivery "${deliveryId}"`,
      );
    }

    const { deliveriesDir } = this.ensureDeliveriesDirs();
    const { metaPath, partPath } = this.deliveryPaths(deliveriesDir, deliveryId);
    const record = this.readMetaIfExists(metaPath, partPath);
    if (!record) {
      throw new DeliveryNotFoundError(`Delivery "${deliveryId}" not found`);
    }
    if (record.status === 'committed' || record.status === 'verifying') {
      throw new DeliveryConflictError(
        `Cannot delete delivery "${deliveryId}" in status "${record.status}"`,
      );
    }

    if (fs.existsSync(partPath)) {
      fs.unlinkSync(partPath);
    }
    fs.unlinkSync(metaPath);
  }
}
