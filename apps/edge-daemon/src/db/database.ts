import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export const BINARY_SCHEMA_VERSION = 1 as const;

export function openRawDatabase(
  dbPath: string,
  options?: { readonly?: boolean },
): Database.Database {
  return new Database(dbPath, options);
}

export class UnsupportedSchemaVersionError extends Error {
  readonly currentVersion: number;
  readonly maxSupportedVersion: number;
  readonly minCompatibleVersion: number | undefined;

  constructor(params: {
    currentVersion: number;
    maxSupportedVersion: number;
    minCompatibleVersion?: number;
    reason: string;
  }) {
    super(
      `Unsupported SQLite schema version ${params.currentVersion} (binary supports <= ${params.maxSupportedVersion}): ${params.reason}`,
    );
    this.name = 'UnsupportedSchemaVersionError';
    this.currentVersion = params.currentVersion;
    this.maxSupportedVersion = params.maxSupportedVersion;
    this.minCompatibleVersion = params.minCompatibleVersion;
  }
}

export class UnsafeBackupDestinationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeBackupDestinationError';
  }
}

export interface MigrationFile {
  version: number;
  filename: string;
  sql: string;
}

export interface OpenDatabaseOptions {
  migrationsDir?: string;
  maxSupportedVersion?: number;
}

export function resolveDefaultMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../migrations');
}

export function loadMigrations(migrationsDir: string): MigrationFile[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory does not exist: ${migrationsDir}`);
  }
  const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  const migrations: MigrationFile[] = [];
  const seenVersions = new Set<number>();

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^(\d+)_.*\.sql$/.exec(entry.name);
    if (!match) continue;
    const version = Number(match[1]);
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(`Invalid migration version in filename: ${entry.name}`);
    }
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version ${version} (${entry.name})`);
    }
    seenVersions.add(version);
    const sql = fs.readFileSync(path.join(migrationsDir, entry.name), 'utf8');
    migrations.push({ version, filename: entry.name, sql });
  }

  migrations.sort((a, b) => a.version - b.version);
  return migrations;
}

function readSchemaMetaCompatibility(
  db: Database.Database,
): { schemaVersion: number; minCompatibleVersion: number } | null {
  const hasTable = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
    .get() as { present: number } | undefined;
  if (!hasTable) return null;

  const row = db
    .prepare(
      'SELECT schema_version, min_compatible_version FROM schema_meta WHERE singleton_id = 1',
    )
    .get() as { schema_version: unknown; min_compatible_version: unknown } | undefined;
  if (!row) return null;

  if (
    typeof row.schema_version !== 'number' ||
    !Number.isInteger(row.schema_version) ||
    typeof row.min_compatible_version !== 'number' ||
    !Number.isInteger(row.min_compatible_version)
  ) {
    return null;
  }

  return {
    schemaVersion: row.schema_version,
    minCompatibleVersion: row.min_compatible_version,
  };
}

/**
 * Open SQLite database with mandatory PRAGMAs (`foreign_keys=ON`, `WAL`, `synchronous=FULL`),
 * run ordered forward migrations inside short immediate transactions, and enforce
 * backward-compatible rollback vs fail-fast schema rejection.
 */
export function openDatabase(
  dbPath: string,
  options?: OpenDatabaseOptions,
): Database.Database {
  const maxSupportedVersion = options?.maxSupportedVersion ?? BINARY_SCHEMA_VERSION;
  const migrationsDir = options?.migrationsDir ?? resolveDefaultMigrationsDir();

  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  if (!isMemory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  const db = new Database(dbPath);
  try {
    db.pragma('foreign_keys = ON');
    if (!isMemory) {
      db.pragma('journal_mode = WAL');
    }
    db.pragma('synchronous = FULL');
    db.pragma('busy_timeout = 5000');

    const fkEnabled = db.pragma('foreign_keys', { simple: true }) as number;
    if (fkEnabled !== 1) {
      throw new Error(`Expected PRAGMA foreign_keys = 1, got ${fkEnabled}`);
    }
    const syncMode = db.pragma('synchronous', { simple: true }) as number;
    if (syncMode !== 2) {
      throw new Error(`Expected PRAGMA synchronous = FULL (2), got ${syncMode}`);
    }
    if (!isMemory) {
      const journalMode = String(db.pragma('journal_mode', { simple: true })).toLowerCase();
      if (journalMode !== 'wal') {
        throw new Error(`Expected PRAGMA journal_mode = wal, got ${journalMode}`);
      }
    }

    const currentVersion = db.pragma('user_version', { simple: true }) as number;
    if (!Number.isInteger(currentVersion) || currentVersion < 0) {
      throw new Error(`Invalid PRAGMA user_version: ${currentVersion}`);
    }

    if (currentVersion > maxSupportedVersion) {
      const compat = readSchemaMetaCompatibility(db);
      if (
        compat !== null &&
        compat.schemaVersion === currentVersion &&
        compat.minCompatibleVersion <= maxSupportedVersion
      ) {
        return db;
      }

      throw new UnsupportedSchemaVersionError({
        currentVersion,
        maxSupportedVersion,
        ...(compat !== null ? { minCompatibleVersion: compat.minCompatibleVersion } : {}),
        reason:
          compat === null
            ? 'schema_meta compatibility record is absent'
            : `min_compatible_version=${compat.minCompatibleVersion} exceeds binary version ${maxSupportedVersion}`,
      });
    }

    if (currentVersion < maxSupportedVersion) {
      const migrations = loadMigrations(migrationsDir).filter(
        (m) => m.version > currentVersion && m.version <= maxSupportedVersion,
      );

      for (const migration of migrations) {
        const applyMigration = db.transaction(() => {
          db.exec(migration.sql);
          db.pragma(`user_version = ${migration.version}`);
        });
        applyMigration.immediate();
      }

      const finalVersion = db.pragma('user_version', { simple: true }) as number;
      if (finalVersion !== maxSupportedVersion) {
        throw new Error(
          `Database reached user_version=${finalVersion} instead of expected ${maxSupportedVersion}`,
        );
      }
    }

    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close error while propagating original failure
    }
    throw err;
  }
}

function resolveNormalizedPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new UnsafeBackupDestinationError(`Backup path must not be a symlink: ${targetPath}`);
    }
    return fs.realpathSync(abs);
  }
  const parent = path.dirname(abs);
  if (fs.existsSync(parent)) {
    const parentStat = fs.lstatSync(parent);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new UnsafeBackupDestinationError(`Backup parent must be a real directory: ${parent}`);
    }
    return path.join(fs.realpathSync(parent), path.basename(abs));
  }
  return abs;
}

function getLiveDatabasePaths(db: Database.Database): Set<string> {
  const rows = db.pragma('database_list') as Array<{ name: string; file: string }>;
  const forbidden = new Set<string>();
  for (const row of rows) {
    if (!row.file) continue;
    const realBase = resolveNormalizedPath(row.file);
    for (const candidate of [
      realBase,
      `${realBase}-wal`,
      `${realBase}-shm`,
      `${realBase}-journal`,
    ]) {
      forbidden.add(candidate);
    }
  }
  return forbidden;
}

export interface BackupDatabaseOptions {
  allowedBackupDir?: string;
}

/**
 * Perform a live WAL-safe snapshot using SQLite's Online Backup API,
 * fsync the temporary backup, and atomically rename into `destPath`.
 * Refuses symlinks, active database/WAL/SHM paths (including resolved aliases),
 * and paths escaping `allowedBackupDir`.
 */
export async function backupDatabase(
  db: Database.Database,
  destPath: string,
  options?: BackupDatabaseOptions,
): Promise<string> {
  if (!destPath || destPath.includes('\u0000')) {
    throw new UnsafeBackupDestinationError('Invalid backup destination path');
  }

  // Validate allowedBackupDir BEFORE creating any directories on destPath
  let realAllowedDir: string | null = null;
  if (options?.allowedBackupDir !== undefined) {
    fs.mkdirSync(options.allowedBackupDir, { recursive: true, mode: 0o700 });
    const allowedStat = fs.lstatSync(options.allowedBackupDir);
    if (allowedStat.isSymbolicLink() || !allowedStat.isDirectory()) {
      throw new UnsafeBackupDestinationError(
        `Backup directory must be a real directory: ${options.allowedBackupDir}`,
      );
    }
    realAllowedDir = fs.realpathSync(options.allowedBackupDir);

    // Resolve relative to existing ancestors without creating directories yet
    const absDest = path.resolve(destPath);
    if (fs.existsSync(absDest) && fs.lstatSync(absDest).isSymbolicLink()) {
      throw new UnsafeBackupDestinationError(`Backup path must not be a symlink: ${destPath}`);
    }
    const existingAncestor = (() => {
      let cur = path.dirname(absDest);
      while (!fs.existsSync(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return cur;
    })();
    if (fs.existsSync(existingAncestor)) {
      const ancStat = fs.lstatSync(existingAncestor);
      if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
        throw new UnsafeBackupDestinationError(
          `Backup parent must be a real directory: ${existingAncestor}`,
        );
      }
      const realAnc = fs.realpathSync(existingAncestor);
      const relFromAnc = path.relative(existingAncestor, absDest);
      const candidateResolved = path.resolve(realAnc, relFromAnc);
      const relToAllowed = path.relative(realAllowedDir, candidateResolved);
      if (
        !relToAllowed ||
        relToAllowed === '.' ||
        relToAllowed.startsWith('..') ||
        path.isAbsolute(relToAllowed)
      ) {
        throw new UnsafeBackupDestinationError(
          `Backup destination "${destPath}" must reside inside "${realAllowedDir}"`,
        );
      }
    } else {
      throw new UnsafeBackupDestinationError(
        `Backup destination "${destPath}" must reside inside "${realAllowedDir}"`,
      );
    }

    if (!absDest.endsWith('.sqlite')) {
      throw new UnsafeBackupDestinationError('Backup filename must end with ".sqlite"');
    }
  }

  const destDirRaw = path.dirname(path.resolve(destPath));
  fs.mkdirSync(destDirRaw, { recursive: true, mode: 0o700 });
  const resolvedDest = resolveNormalizedPath(destPath);

  if (realAllowedDir !== null) {
    const rel = path.relative(realAllowedDir, resolvedDest);
    if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new UnsafeBackupDestinationError(
        `Backup destination "${destPath}" must reside inside "${realAllowedDir}"`,
      );
    }
  }

  const forbiddenPaths = getLiveDatabasePaths(db);
  if (forbiddenPaths.has(resolvedDest)) {
    throw new UnsafeBackupDestinationError(
      `Refusing to overwrite active SQLite database or sidecar file: ${resolvedDest}`,
    );
  }

  const dir = path.dirname(resolvedDest);
  const tempPath = path.join(
    dir,
    `.${path.basename(resolvedDest)}.backup-${process.pid}-${Date.now()}.tmp`,
  );

  try {
    await db.backup(tempPath);
    const fd = fs.openSync(tempPath, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, resolvedDest);
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
    return resolvedDest;
  } catch (err) {
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup
      }
    }
    throw err;
  }
}
