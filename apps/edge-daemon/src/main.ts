import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase } from './db/database.js';
import { Phase2Repository } from './db/phase2-repository.js';
import { EdgeRepository } from './db/repository.js';
import {
  AdminHttpServer,
  type AdminHttpAuthConfig,
} from './http/admin-http-server.js';
import { BatchImporter } from './import/batch-importer.js';
import {
  DeliveryIngestor,
  type VolumeUsageInfo,
} from './import/delivery-ingestor.js';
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

export interface EdgeDaemonAdminHttpConfig {
  host?: string;
  port: number;
  allowedHosts?: readonly string[];
  staticDir?: string;
  auth: AdminHttpAuthConfig;
}

export interface EdgeDaemonConfig {
  dbPath: string;
  mediaRoot: string;
  controlSocketPath: string;
  adminSocketPath: string;
  adminHttp?: EdgeDaemonAdminHttpConfig;
  backupDir?: string;
  migrationsDir?: string;
  daemonEpoch?: string;
  volumeOptions?: VerifyMediaVolumeOptions;
  ffprobeBin?: string;
  ffmpegBin?: string;
  maxVolumeUsedRatio?: number;
  getVolumeUsage?: (mediaRoot: string) => VolumeUsageInfo;
  nowMs?: () => number;
  generateId?: () => string;
  onAfterSelectCommit?: KioskRpcServerOptions['onAfterSelectCommit'];
}

export interface EdgeDaemonRuntime {
  db: Database.Database;
  repository: EdgeRepository;
  phase2Repository: Phase2Repository;
  playoutService: PlayoutService;
  batchImporter: BatchImporter;
  deliveryIngestor: DeliveryIngestor;
  kioskServer: KioskRpcServer;
  adminServer: AdminRpcServer;
  adminHttpServer: AdminHttpServer | null;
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
    const phase2Repository = new Phase2Repository(db);
    const playoutService = new PlayoutService(repository, {
      phase2Repository,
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

    const deliveryIngestor = new DeliveryIngestor({
      mediaRoot: config.mediaRoot,
      repository,
      phase2Repository,
      volumeOptions: effectiveVolumeOptions,
      ...(config.ffprobeBin !== undefined ? { ffprobeBin: config.ffprobeBin } : {}),
      ...(config.ffmpegBin !== undefined ? { ffmpegBin: config.ffmpegBin } : {}),
      ...(config.maxVolumeUsedRatio !== undefined
        ? { maxVolumeUsedRatio: config.maxVolumeUsedRatio }
        : {}),
      ...(config.getVolumeUsage !== undefined ? { getVolumeUsage: config.getVolumeUsage } : {}),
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

    const adminHttpServer = config.adminHttp
      ? new AdminHttpServer({
          port: config.adminHttp.port,
          ...(config.adminHttp.host !== undefined ? { host: config.adminHttp.host } : {}),
          ...(config.adminHttp.allowedHosts !== undefined
            ? { allowedHosts: config.adminHttp.allowedHosts }
            : {}),
          ...(config.adminHttp.staticDir !== undefined
            ? { staticDir: config.adminHttp.staticDir }
            : {}),
          auth: config.adminHttp.auth,
          repository,
          phase2Repository,
          deliveryIngestor,
          playoutService,
          ...(config.nowMs !== undefined ? { nowMs: config.nowMs } : {}),
        })
      : null;

    await kioskServer.start();
    try {
      await adminServer.start();
      if (adminHttpServer) {
        try {
          await adminHttpServer.start();
        } catch (err) {
          await adminServer.close();
          throw err;
        }
      }
    } catch (err) {
      await kioskServer.close();
      throw err;
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (adminHttpServer) {
        await adminHttpServer.close();
      }
      await adminServer.close();
      await kioskServer.close();
      db.close();
    };

    return {
      db,
      repository,
      phase2Repository,
      playoutService,
      batchImporter,
      deliveryIngestor,
      kioskServer,
      adminServer,
      adminHttpServer,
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

  let adminHttp: EdgeDaemonAdminHttpConfig | undefined;
  const httpPortRaw = process.env.LAODOU_ADMIN_HTTP_PORT?.trim();
  if (httpPortRaw) {
    if (!/^\d+$/.test(httpPortRaw)) {
      throw new Error(`Invalid LAODOU_ADMIN_HTTP_PORT: "${httpPortRaw}"`);
    }
    const parsedPort = Number(httpPortRaw);
    const bearerTokens = (process.env.LAODOU_ADMIN_TOKEN ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (bearerTokens.length === 0) {
      throw new Error('LAODOU_ADMIN_HTTP_PORT requires non-empty LAODOU_ADMIN_TOKEN');
    }
    const allowedHosts = (process.env.LAODOU_ADMIN_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const staticDir = process.env.LAODOU_ADMIN_WEB_DIR?.trim();
    adminHttp = {
      host: process.env.LAODOU_ADMIN_HTTP_HOST?.trim() || '127.0.0.1',
      port: parsedPort,
      ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
      ...(staticDir ? { staticDir } : {}),
      auth: {
        bearerTokens,
      },
    };
  }

  return {
    dbPath: process.env.LAODOU_DB_PATH || path.join(stateDir, 'laodou.sqlite'),
    backupDir: process.env.LAODOU_BACKUP_DIR || path.join(stateDir, 'backups'),
    mediaRoot,
    controlSocketPath:
      process.env.LAODOU_CONTROL_SOCKET || path.join(runtimeDir, 'laodou-tv', 'control.sock'),
    adminSocketPath:
      process.env.LAODOU_ADMIN_SOCKET || path.join(runtimeDir, 'laodou-tv', 'admin.sock'),
    ...(adminHttp !== undefined ? { adminHttp } : {}),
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
