import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase } from './db/database.js';
import { EdgeRepository } from './db/repository.js';
import { BatchImporter } from './import/batch-importer.js';
import {
  verifyMediaVolume,
  type VerifyMediaVolumeOptions,
} from './platform/volume-guard.js';
import { PlayoutService } from './playout/playout-service.js';
import {
  AdminRpcServer,
  KioskRpcServer,
  type KioskRpcServerOptions,
} from './rpc/unix-rpc-server.js';

export interface EdgeDaemonConfig {
  dbPath: string;
  mediaRoot: string;
  controlSocketPath: string;
  adminSocketPath: string;
  backupDir?: string;
  migrationsDir?: string;
  daemonEpoch?: string;
  volumeOptions?: VerifyMediaVolumeOptions;
  ffprobeBin?: string;
  nowMs?: () => number;
  generateId?: () => string;
  onAfterSelectCommit?: KioskRpcServerOptions['onAfterSelectCommit'];
}

export interface EdgeDaemonRuntime {
  db: Database.Database;
  repository: EdgeRepository;
  playoutService: PlayoutService;
  batchImporter: BatchImporter;
  kioskServer: KioskRpcServer;
  adminServer: AdminRpcServer;
  close: () => Promise<void>;
}

/**
 * Boot the edge-daemon runtime:
 * 1. Verify media volume mountpoint and pinned volume marker BEFORE touching DB or sockets.
 * 2. Open SQLite with Migration 001 and WAL/FULL/foreign_keys PRAGMAs.
 * 3. Start PlayoutService, control.sock, and admin.sock.
 */
export async function startEdgeDaemon(config: EdgeDaemonConfig): Promise<EdgeDaemonRuntime> {
  const effectiveVolumeOptions: VerifyMediaVolumeOptions = config.volumeOptions ?? {
    requireMountpoint: process.platform === 'linux',
    ...(process.env.LAODOU_MEDIA_VOLUME_ID
      ? { expectedVolumeId: process.env.LAODOU_MEDIA_VOLUME_ID }
      : {}),
  };

  verifyMediaVolume(config.mediaRoot, effectiveVolumeOptions);

  const db = openDatabase(config.dbPath, {
    ...(config.migrationsDir !== undefined ? { migrationsDir: config.migrationsDir } : {}),
  });

  try {
    const repository = new EdgeRepository(db);
    const playoutService = new PlayoutService(repository, {
      ...(config.daemonEpoch !== undefined ? { daemonEpoch: config.daemonEpoch } : {}),
      ...(config.nowMs !== undefined ? { nowMs: config.nowMs } : {}),
      ...(config.generateId !== undefined ? { generateId: config.generateId } : {}),
    });

    const batchImporter = new BatchImporter({
      mediaRoot: config.mediaRoot,
      repository,
      volumeOptions: effectiveVolumeOptions,
      ...(config.ffprobeBin !== undefined ? { ffprobeBin: config.ffprobeBin } : {}),
      ...(config.nowMs !== undefined ? { nowMs: config.nowMs } : {}),
      onCommitted: () => {
        playoutService.notifyCatalogUpdated();
      },
    });

    const kioskServer = new KioskRpcServer({
      socketPath: config.controlSocketPath,
      playoutService,
      ...(config.onAfterSelectCommit !== undefined
        ? { onAfterSelectCommit: config.onAfterSelectCommit }
        : {}),
    });

    const allowedBackupDir =
      config.backupDir ?? path.join(path.dirname(path.resolve(config.dbPath)), 'backups');

    const adminServer = new AdminRpcServer({
      socketPath: config.adminSocketPath,
      db,
      repository,
      batchImporter,
      allowedBackupDir,
      onSourcesUpdated: () => {
        playoutService.notifyCatalogUpdated();
      },
      ...(config.nowMs !== undefined ? { nowMs: config.nowMs } : {}),
    });

    await kioskServer.start();
    try {
      await adminServer.start();
    } catch (err) {
      await kioskServer.close();
      throw err;
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await adminServer.close();
      await kioskServer.close();
      db.close();
    };

    return {
      db,
      repository,
      playoutService,
      batchImporter,
      kioskServer,
      adminServer,
      close,
    };
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore secondary close error
    }
    throw err;
  }
}

export function resolveDefaultEdgeDaemonConfig(): EdgeDaemonConfig {
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/tmp/laodou-tv-${process.getuid?.() ?? 0}`;
  const stateDir = process.env.LAODOU_STATE_DIR || '/var/lib/laodou-tv';
  const mediaRoot = process.env.LAODOU_MEDIA_ROOT || '/srv/tv-media';
  const expectedVolumeId = process.env.LAODOU_MEDIA_VOLUME_ID;
  const allowMountSkip = process.env.LAODOU_REQUIRE_MOUNTPOINT === '0';

  return {
    dbPath: process.env.LAODOU_DB_PATH || path.join(stateDir, 'laodou.sqlite'),
    backupDir: process.env.LAODOU_BACKUP_DIR || path.join(stateDir, 'backups'),
    mediaRoot,
    controlSocketPath:
      process.env.LAODOU_CONTROL_SOCKET || path.join(runtimeDir, 'laodou-tv', 'control.sock'),
    adminSocketPath:
      process.env.LAODOU_ADMIN_SOCKET || path.join(runtimeDir, 'laodou-tv', 'admin.sock'),
    volumeOptions: {
      ...(expectedVolumeId ? { expectedVolumeId } : {}),
      requireMountpoint: process.platform === 'linux' && !allowMountSkip,
      allowUnpinnedVolumeId: false,
    },
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('main.js') || process.argv[1].endsWith('main.ts'));

if (isEntrypoint) {
  startEdgeDaemon(resolveDefaultEdgeDaemonConfig())
    .then((runtime) => {
      const shutdown = () => {
        runtime
          .close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('edge-daemon startup failed:', err);
      process.exit(1);
    });
}
