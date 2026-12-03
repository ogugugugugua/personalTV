import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseMediaManifest, type ManifestItem } from '@laodou/contracts';
import {
  ImportConflictError,
  type BatchImportItemInput,
  type EdgeRepository,
} from '../db/repository.js';
import { probeMediaFile } from '../platform/ffprobe.js';
import {
  verifyMediaVolume,
  verifySameFilesystem,
  type VerifyMediaVolumeOptions,
} from '../platform/volume-guard.js';

const SAFE_BATCH_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class BatchImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BatchImportValidationError';
  }
}

export interface BatchImportHooks {
  /** Test hook invoked right after staging copy and before staging verification/publish. */
  afterStagingCopy?: () => void;
  /** Test hook invoked strictly AFTER rename to objects/ and BEFORE fsync/SQLite commit. */
  beforeFsync?: () => void;
  /** Test hook invoked strictly AFTER fsync and BEFORE SQLite commit. */
  beforeSqliteCommit?: () => void;
}

export interface BatchImportOptions {
  mediaRoot: string;
  repository: EdgeRepository;
  volumeOptions?: VerifyMediaVolumeOptions;
  ffprobeBin?: string;
  nowMs?: () => number;
  onCommitted?: () => void;
  afterStagingCopy?: () => void;
  beforeFsync?: () => void;
  beforeSqliteCommit?: () => void;
}

export interface BatchImportResult {
  batchId: string;
  insertedCount: number;
  deduplicatedCount: number;
}

interface UniqueAssetPlan {
  sha256: string;
  expectedBytes: number;
  expectedDurationMs: number;
  incomingFilePath: string;
  stagedFilePath: string | null;
  objectFilePath: string;
  alreadyInObjects: boolean;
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

function assertRegularFileSize(filePath: string, expectedBytes: number): fs.Stats {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BatchImportValidationError(`Expected regular non-symlink file at ${filePath}`);
  }
  if (st.size !== expectedBytes) {
    throw new BatchImportValidationError(
      `Size mismatch for ${filePath}: expected ${expectedBytes} bytes, got ${st.size}`,
    );
  }
  return st;
}

/**
 * Copy `srcPath` into a brand-new daemon-exclusive inode (`0o600`, `O_CREAT | O_EXCL`)
 * inside `.staging/` so external writers holding `incoming/` descriptors or paths
 * cannot mutate content after verification.
 */
async function copyToExclusiveStagingFile(srcPath: string, destPath: string): Promise<void> {
  const readStream = fs.createReadStream(srcPath);
  const writeStream = fs.createWriteStream(destPath, { flags: 'wx', mode: 0o600 });
  await pipeline(readStream, writeStream);
}

function deterministicItemId(sourceKey: string, externalKey: string): string {
  const digest = createHash('sha256')
    .update(`${sourceKey}\u0000${externalKey}`)
    .digest('hex')
    .slice(0, 24);
  return `item_${digest}`;
}

function fsyncDirectory(dirPath: string): void {
  const fd = fs.openSync(dirPath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncFile(filePath: string): void {
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomic batch importer (`incoming/<batchId>` -> daemon-exclusive copied inode in `.staging` ->
 * SHA-256 + ffprobe on staged copy -> `objects/<sha256>.mp4` -> fsync -> single SQLite tx).
 * Deduplicates physical staging/verification/publish per unique `sha256` across multi-item batches.
 */
export class BatchImporter {
  private readonly mediaRoot: string;
  private readonly repository: EdgeRepository;
  private readonly volumeOptions: VerifyMediaVolumeOptions | undefined;
  private readonly ffprobeBin: string | undefined;
  private readonly nowMs: () => number;
  private readonly onCommitted: (() => void) | undefined;
  private readonly afterStagingCopy: (() => void) | undefined;
  private readonly beforeFsync: (() => void) | undefined;
  private readonly beforeSqliteCommit: (() => void) | undefined;

  constructor(options: BatchImportOptions) {
    this.mediaRoot = options.mediaRoot;
    this.repository = options.repository;
    this.volumeOptions = options.volumeOptions;
    this.ffprobeBin = options.ffprobeBin;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onCommitted = options.onCommitted;
    this.afterStagingCopy = options.afterStagingCopy;
    this.beforeFsync = options.beforeFsync;
    this.beforeSqliteCommit = options.beforeSqliteCommit;
  }

  async importBatch(
    batchId: string,
    overrideHooks?: BatchImportHooks,
  ): Promise<BatchImportResult> {
    if (!SAFE_BATCH_ID_RE.test(batchId)) {
      throw new BatchImportValidationError(`Invalid batchId "${batchId}"`);
    }

    const { objectsDir, incomingDir, stagingDir } = verifyMediaVolume(
      this.mediaRoot,
      this.volumeOptions,
    );

    const batchDir = path.join(incomingDir, batchId);
    if (!fs.existsSync(batchDir)) {
      throw new BatchImportValidationError(`Batch directory does not exist: ${batchDir}`);
    }
    const batchStat = fs.lstatSync(batchDir);
    if (batchStat.isSymbolicLink() || !batchStat.isDirectory()) {
      throw new BatchImportValidationError(`Batch path must be a real directory: ${batchDir}`);
    }

    verifySameFilesystem(batchDir, objectsDir);
    verifySameFilesystem(stagingDir, objectsDir);

    const manifestPath = path.join(batchDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new BatchImportValidationError(`Missing manifest.json at ${manifestPath}`);
    }
    const manifestStat = fs.lstatSync(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new BatchImportValidationError(`manifest.json must be a regular file: ${manifestPath}`);
    }

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BatchImportValidationError(`Invalid manifest.json JSON: ${msg}`);
    }

    const parsedManifest = parseMediaManifest(rawManifest);
    if (!parsedManifest.ok) {
      throw new BatchImportValidationError(`Manifest schema validation failed: ${parsedManifest.error}`);
    }
    if (parsedManifest.value.batchId !== batchId) {
      throw new BatchImportValidationError(
        `Manifest batchId "${parsedManifest.value.batchId}" does not match directory "${batchId}"`,
      );
    }

    const filesDir = path.join(batchDir, 'files');
    if (fs.existsSync(filesDir)) {
      const filesStat = fs.lstatSync(filesDir);
      if (filesStat.isSymbolicLink() || !filesStat.isDirectory()) {
        throw new BatchImportValidationError(`files/ must be a real directory: ${filesDir}`);
      }
      verifySameFilesystem(filesDir, objectsDir);
    }

    const stagingRunDir = path.join(stagingDir, `${batchId}-${randomUUID()}`);
    fs.mkdirSync(stagingRunDir, { recursive: false, mode: 0o700 });

    try {
      // Phase A1: Validate manifest sources, conflicts, and deduplicate unique physical assets by sha256
      const commitItems: BatchImportItemInput[] = [];
      const uniqueAssets = new Map<string, UniqueAssetPlan>();

      for (const item of parsedManifest.value.items) {
        const source = this.repository.getSource(item.sourceKey);
        if (!source) {
          throw new BatchImportValidationError(`Unknown sourceKey "${item.sourceKey}"`);
        }
        if (source.licenseState !== 'offline_authorized') {
          throw new BatchImportValidationError(
            `Source "${item.sourceKey}" is not offline_authorized (licenseState=${source.licenseState})`,
          );
        }

        const existing = this.repository.findExistingItemByExternalKey(
          item.sourceKey,
          item.externalKey,
        );
        if (existing) {
          if (
            existing.assetSha256 !== item.sha256 ||
            existing.bytes !== item.bytes ||
            existing.durationMs !== item.durationMs
          ) {
            throw new ImportConflictError(
              item.sourceKey,
              item.externalKey,
              `existing sha256=${existing.assetSha256} differs from incoming sha256=${item.sha256}`,
            );
          }
        }

        const existingPlan = uniqueAssets.get(item.sha256);
        if (existingPlan) {
          if (
            existingPlan.expectedBytes !== item.bytes ||
            Math.abs(existingPlan.expectedDurationMs - item.durationMs) > 2_000
          ) {
            throw new BatchImportValidationError(
              `Inconsistent metadata for shared sha256 ${item.sha256} inside batch`,
            );
          }
        } else {
          const incomingFilePath = path.join(filesDir, `${item.sha256}.mp4`);
          const objectFilePath = path.join(objectsDir, `${item.sha256}.mp4`);
          const hasIncoming = fs.existsSync(incomingFilePath);
          const hasObject = fs.existsSync(objectFilePath);

          if (!hasIncoming && !hasObject) {
            throw new BatchImportValidationError(
              `Missing media file ${incomingFilePath} (and not present in objects/)`,
            );
          }

          uniqueAssets.set(item.sha256, {
            sha256: item.sha256,
            expectedBytes: item.bytes,
            expectedDurationMs: item.durationMs,
            incomingFilePath,
            stagedFilePath: hasIncoming ? path.join(stagingRunDir, `${item.sha256}.mp4`) : null,
            objectFilePath,
            alreadyInObjects: hasObject,
          });
        }

        commitItems.push({
          itemId: deterministicItemId(item.sourceKey, item.externalKey),
          sourceKey: item.sourceKey,
          externalKey: item.externalKey,
          title: item.title,
          series: item.series ?? null,
          seriesOrder: item.order ?? null,
          assetSha256: item.sha256,
          bytes: item.bytes,
          durationMs: item.durationMs,
          integratedLufs: item.audio.integratedLufs,
          truePeakDbtp: item.audio.truePeakDbtp,
        });
      }

      // Phase A2: Copy each unique incoming asset into a daemon-exclusive 0o600 inode in .staging/
      for (const asset of uniqueAssets.values()) {
        if (asset.stagedFilePath !== null) {
          assertRegularFileSize(asset.incomingFilePath, asset.expectedBytes);
          await copyToExclusiveStagingFile(asset.incomingFilePath, asset.stagedFilePath);
        }
      }

      const afterCopyHook = overrideHooks?.afterStagingCopy ?? this.afterStagingCopy;
      afterCopyHook?.();

      // Phase A3: Verify size, SHA-256, and ffprobe strictly on our exclusive staged inode / existing object
      const verifyTarget = async (targetPath: string, asset: UniqueAssetPlan): Promise<void> => {
        assertRegularFileSize(targetPath, asset.expectedBytes);
        const digest = await computeFileSha256(targetPath);
        if (digest !== asset.sha256) {
          throw new BatchImportValidationError(
            `SHA-256 mismatch for ${targetPath}: expected ${asset.sha256}, got ${digest}`,
          );
        }
        await probeMediaFile(targetPath, {
          expectedDurationMs: asset.expectedDurationMs,
          ...(this.ffprobeBin !== undefined ? { ffprobeBin: this.ffprobeBin } : {}),
        });
      };

      for (const asset of uniqueAssets.values()) {
        if (asset.stagedFilePath !== null) {
          await verifyTarget(asset.stagedFilePath, asset);
        }
        if (asset.alreadyInObjects) {
          await verifyTarget(asset.objectFilePath, asset);
        }
      }

      // Re-verify volume mount/marker right before publishing
      verifyMediaVolume(this.mediaRoot, this.volumeOptions);

      // Phase B: Atomic rename of the exclusive verified inode -> objects/ + fsync
      const objectsToSync = new Set<string>();
      for (const asset of uniqueAssets.values()) {
        if (asset.stagedFilePath !== null) {
          if (!asset.alreadyInObjects) {
            fs.renameSync(asset.stagedFilePath, asset.objectFilePath);
          } else {
            fs.unlinkSync(asset.stagedFilePath);
          }
        }
        objectsToSync.add(asset.objectFilePath);
      }

      const preFsyncHook = overrideHooks?.beforeFsync ?? this.beforeFsync;
      preFsyncHook?.();

      for (const objPath of objectsToSync) {
        fsyncFile(objPath);
      }
      if (objectsToSync.size > 0) {
        fsyncDirectory(objectsDir);
      }

      const preCommitHook = overrideHooks?.beforeSqliteCommit ?? this.beforeSqliteCommit;
      preCommitHook?.();

      // Phase C: Single short atomic SQLite transaction
      const commitRes = this.repository.commitBatchItemsTransaction(commitItems, this.nowMs());

      if (commitRes.insertedCount > 0) {
        this.onCommitted?.();
      }

      return {
        batchId,
        insertedCount: commitRes.insertedCount,
        deduplicatedCount: commitRes.deduplicatedCount,
      };
    } finally {
      fs.rmSync(stagingRunDir, { recursive: true, force: true });
    }
  }
}
