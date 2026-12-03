import fs from 'node:fs';
import path from 'node:path';

export const MEDIA_VOLUME_MARKER_FILENAME = '.laodou-media-volume' as const;

export class MediaVolumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaVolumeError';
  }
}

export interface VerifyMediaVolumeOptions {
  expectedVolumeId?: string;
  requireMountpoint?: boolean;
  /** Only for isolated tests without a pinned volume ID. Production must pin expectedVolumeId. */
  allowUnpinnedVolumeId?: boolean;
}

function isLinuxMountpoint(targetDir: string): boolean {
  const realTarget = fs.realpathSync(targetDir);
  if (fs.existsSync('/proc/mounts')) {
    const mounts = fs.readFileSync('/proc/mounts', 'utf8');
    for (const line of mounts.split('\n')) {
      if (!line.trim()) continue;
      const fields = line.split(' ');
      const mountPoint = fields[1]?.replace(/\\040/g, ' ');
      if (mountPoint === realTarget) {
        return true;
      }
    }
    return false;
  }
  const parent = path.dirname(realTarget);
  if (parent === realTarget) return true;
  return fs.statSync(realTarget).dev !== fs.statSync(parent).dev;
}

/**
 * Verify that `/srv/tv-media` (or configured `mediaRoot`) is a real mounted volume
 * carrying the expected pinned volume marker BEFORE reading, staging, or creating subdirs.
 */
export function verifyMediaVolume(
  mediaRoot: string,
  options?: VerifyMediaVolumeOptions,
): { volumeId: string; objectsDir: string; incomingDir: string; stagingDir: string } {
  if (!fs.existsSync(mediaRoot)) {
    throw new MediaVolumeError(`Media root does not exist: ${mediaRoot}`);
  }
  const rootStat = fs.lstatSync(mediaRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new MediaVolumeError(`Media root must be a real directory (non-symlink): ${mediaRoot}`);
  }

  if (options?.requireMountpoint === true && process.platform === 'linux') {
    if (!isLinuxMountpoint(mediaRoot)) {
      throw new MediaVolumeError(`Media root is not an active mountpoint: ${mediaRoot}`);
    }
  }

  if (!options?.expectedVolumeId && options?.allowUnpinnedVolumeId !== true) {
    throw new MediaVolumeError(
      'Missing expectedVolumeId: refusing unpinned media volume (set LAODOU_MEDIA_VOLUME_ID)',
    );
  }

  const markerPath = path.join(mediaRoot, MEDIA_VOLUME_MARKER_FILENAME);
  if (!fs.existsSync(markerPath)) {
    throw new MediaVolumeError(
      `Missing media volume marker "${MEDIA_VOLUME_MARKER_FILENAME}" under ${mediaRoot}`,
    );
  }
  const markerStat = fs.lstatSync(markerPath);
  if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
    throw new MediaVolumeError(`Media volume marker must be a regular file: ${markerPath}`);
  }

  const rawMarker = fs.readFileSync(markerPath, 'utf8').trim();
  let volumeId = rawMarker;
  if (rawMarker.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawMarker) as { volumeId?: unknown };
      volumeId = typeof parsed.volumeId === 'string' ? parsed.volumeId.trim() : '';
    } catch {
      throw new MediaVolumeError(`Invalid JSON in media volume marker: ${markerPath}`);
    }
  }

  if (!volumeId) {
    throw new MediaVolumeError(`Empty volumeId in media volume marker: ${markerPath}`);
  }
  if (options?.expectedVolumeId && volumeId !== options.expectedVolumeId) {
    throw new MediaVolumeError(
      `Media volume ID mismatch: expected "${options.expectedVolumeId}", got "${volumeId}"`,
    );
  }

  const objectsDir = path.join(mediaRoot, 'objects');
  const incomingDir = path.join(mediaRoot, 'incoming');
  const stagingDir = path.join(mediaRoot, '.staging');

  for (const [subDir, mode] of [
    [objectsDir, 0o755],
    [incomingDir, 0o755],
    [stagingDir, 0o700],
  ] as const) {
    if (fs.existsSync(subDir)) {
      const st = fs.lstatSync(subDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new MediaVolumeError(`Expected real directory (non-symlink) at ${subDir}`);
      }
      if (subDir === stagingDir) {
        fs.chmodSync(stagingDir, 0o700);
      }
    } else {
      fs.mkdirSync(subDir, { recursive: true, mode });
    }
  }

  return { volumeId, objectsDir, incomingDir, stagingDir };
}

/** Verify two directories/files reside on the same filesystem so rename() is atomic. */
export function verifySameFilesystem(pathA: string, pathB: string): void {
  const statA = fs.lstatSync(pathA);
  const statB = fs.lstatSync(pathB);
  if (statA.dev !== statB.dev) {
    throw new MediaVolumeError(
      `Cross-filesystem atomic rename refused: ${pathA} (dev=${statA.dev}) != ${pathB} (dev=${statB.dev})`,
    );
  }
}
