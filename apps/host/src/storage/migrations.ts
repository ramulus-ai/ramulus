// Versioned, transactional forward SQLite schema migration runner with WAL-consistent pre-migration backup.
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type Database from "better-sqlite3";

export interface SchemaMigration {
  /** Target schema version reached after this migration step commits (strictly sequential N -> N+1). */
  readonly version: number;
  /** Short machine-readable identifier recorded in `schema_migrations`. */
  readonly name: string;
  /**
   * Set true only when this step rebuilds tables and needs `PRAGMA foreign_keys = OFF` outside the transaction.
   * The runner enforces `PRAGMA foreign_key_check` before COMMIT and always restores `foreign_keys = ON`.
   */
  readonly disableForeignKeys?: boolean;
  /** Execute the migration inside the runner's exclusive `BEGIN IMMEDIATE` transaction. */
  up(db: Database.Database): void;
}

export interface MigrationProgressEvent {
  phase: "backup" | "step" | "done";
  fromVersion: number;
  toVersion: number;
  currentVersion: number;
  stepName?: string;
  backupPath?: string | null;
}

export interface OpenDbOptions {
  /** Directory for pre-migration rolling backups (defaults to `RAMULUS_DB_BACKUP_DIR` or `dirname(file)`). */
  backupDir?: string;
  /** Skip pre-migration backup (defaults to false for file-backed DBs; always skipped for `:memory:`). */
  skipBackup?: boolean;
  /** Optional progress hook forwarded to Supervisor IPC during managed Host startup. */
  onMigrationProgress?: (event: MigrationProgressEvent) => void;
  /** Optional custom migration list for deterministic unit/recovery tests. */
  migrations?: readonly SchemaMigration[];
  /** Optional target schema version override paired with `migrations` in tests. */
  targetVersion?: number;
  /** Optional free-space probe override for deterministic low-disk tests. */
  availableBytes?: (dir: string) => number | null;
  /** Optional environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  appliedAt: number;
  durationMs: number;
  backupPath: string | null;
}

export const SCHEMA_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  backup_path TEXT
);
`;

const BACKUP_HEADROOM_RATIO = 1.15;
const BACKUP_MIN_MARGIN_BYTES = 32 * 1024 * 1024;
export const DEFAULT_PRE_MIGRATION_BACKUP_TTL_MS = 7 * 24 * 60 * 60_000;

function isFileBackedDb(file: string): boolean {
  const trimmed = file.trim();
  return Boolean(trimmed) && trimmed !== ":memory:" && !trimmed.startsWith("file:");
}

function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function defaultAvailableBytes(dir: string): number | null {
  try {
    const info = statfsSync(dir);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return null;
  }
}

function formatMiB(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MiB`;
}

function pruneOlderPreMigrationBackups(backupDir: string, dbBasename: string, keepFilename: string): void {
  const prefix = `${dbBasename}.pre-v`;
  try {
    for (const entry of readdirSync(backupDir)) {
      if (entry === keepFilename) continue;
      if (entry.startsWith(prefix) && entry.endsWith(".bak")) {
        rmSync(join(backupDir, entry), { force: true });
      }
    }
  } catch {
    // Best-effort rolling backup cleanup; never fail a migration because pruning failed.
  }
}

/**
 * Removes obsolete `<dbBasename>.pre-v*.bak` pre-migration backups older than `maxAgeMs`
 * (defaults to 7 days; pass `maxAgeMs: 0` to prune all pre-migration backups explicitly).
 */
export function pruneAgedPreMigrationBackups(
  backupDir: string,
  dbBasename: string,
  options?: { maxAgeMs?: number; now?: number; dryRun?: boolean },
): { removed: string[]; bytesFreed: number } {
  const maxAgeMs = Math.max(0, options?.maxAgeMs ?? DEFAULT_PRE_MIGRATION_BACKUP_TTL_MS);
  const now = options?.now ?? Date.now();
  const dryRun = options?.dryRun === true;
  const prefix = `${dbBasename}.pre-v`;
  const removed: string[] = [];
  let bytesFreed = 0;
  try {
    for (const entry of readdirSync(backupDir)) {
      if (!entry.startsWith(prefix) || !entry.endsWith(".bak")) continue;
      const fullPath = join(backupDir, entry);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
      if (!dryRun) {
        rmSync(fullPath, { force: true });
      }
      removed.push(fullPath);
      bytesFreed += st.size;
    }
  } catch {
    // Best-effort backup retention cleanup.
  }
  return { removed, bytesFreed };
}

function createPreMigrationBackup(
  db: Database.Database,
  file: string,
  fromVersion: number,
  options: OpenDbOptions,
): string | null {
  if (options.skipBackup || !isFileBackedDb(file)) return null;
  const env = options.env ?? process.env;
  const resolvedFile = resolve(file);
  const backupDir = resolve(options.backupDir?.trim() || env.RAMULUS_DB_BACKUP_DIR?.trim() || dirname(resolvedFile));
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const dbBytes = fileSizeOrZero(resolvedFile) + fileSizeOrZero(`${resolvedFile}-wal`);
  const requiredBytes = Math.ceil(dbBytes * BACKUP_HEADROOM_RATIO) + BACKUP_MIN_MARGIN_BYTES;
  const freeBytes = (options.availableBytes ?? defaultAvailableBytes)(backupDir);
  if (freeBytes !== null && freeBytes < requiredBytes) {
    throw new Error(
      `Insufficient disk space in ${backupDir} for pre-migration SQLite backup (need ~${formatMiB(requiredBytes)}, available ${formatMiB(freeBytes)}). Free space or set RAMULUS_DB_BACKUP_DIR to another volume and restart.`,
    );
  }

  const dbName = basename(resolvedFile);
  const finalName = `${dbName}.pre-v${fromVersion}.bak`;
  const finalPath = join(backupDir, finalName);
  const tmpPath = join(backupDir, `.${dbName}.pre-v${fromVersion}.${process.pid}.${Date.now()}.tmp`);
  const escapedTmp = tmpPath.replace(/'/g, "''");

  try {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    // VACUUM INTO writes a single-file, transactionally consistent SQLite snapshot including all WAL frames.
    db.exec(`VACUUM INTO '${escapedTmp}'`);
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod failures on filesystems that do not support POSIX mode bits.
      }
    }
    renameSync(tmpPath, finalPath);
    pruneOlderPreMigrationBackups(backupDir, dbName, finalName);
    return finalPath;
  } catch (error) {
    rmSync(tmpPath, { force: true });
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Pre-migration SQLite backup failed at ${backupDir}: ${detail}`);
  }
}

export function validateMigrationChain(
  migrations: readonly SchemaMigration[],
  minVersion: number,
  targetVersion: number,
): Map<number, SchemaMigration> {
  const byVersion = new Map<number, SchemaMigration>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= minVersion) {
      throw new Error(`Invalid SQLite migration version ${migration.version} (must be > ${minVersion})`);
    }
    if (byVersion.has(migration.version)) {
      throw new Error(`Duplicate SQLite migration registered for version ${migration.version}`);
    }
    byVersion.set(migration.version, migration);
  }
  for (let v = minVersion + 1; v <= targetVersion; v += 1) {
    if (!byVersion.has(v)) {
      throw new Error(
        `Missing SQLite migration step for version ${v} (expected contiguous chain up to ${targetVersion})`,
      );
    }
  }
  return byVersion;
}

export function listAppliedMigrations(db: Database.Database): AppliedMigrationRecord[] {
  const exists = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get() as { ok?: number } | undefined;
  if (!exists?.ok) return [];
  const rows = db
    .prepare("SELECT version, name, applied_at, duration_ms, backup_path FROM schema_migrations ORDER BY version ASC")
    .all() as Array<{
    version: number;
    name: string;
    applied_at: number;
    duration_ms: number;
    backup_path: string | null;
  }>;
  return rows.map((row) => ({
    version: row.version,
    name: row.name,
    appliedAt: row.applied_at,
    durationMs: row.duration_ms,
    backupPath: row.backup_path,
  }));
}

export function applySchemaAndMigrations(params: {
  db: Database.Database;
  file: string;
  schemaSql: string;
  minMigratableVersion: number;
  targetVersion: number;
  migrations: readonly SchemaMigration[];
  options?: OpenDbOptions;
}): { migratedFrom: number | null; backupPath: string | null } {
  const { db, file, schemaSql, minMigratableVersion, targetVersion, migrations, options = {} } = params;
  const currentVersion = db.pragma("user_version", { simple: true }) as number;
  const hasTables =
    (
      db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get() as {
        n: number;
      }
    ).n > 0;

  if (!hasTables && currentVersion === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(schemaSql);
      db.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
      db.prepare(
        "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at, duration_ms, backup_path) VALUES (?, ?, ?, ?, ?)",
      ).run(targetVersion, "initial_schema", Date.now(), 0, null);
      db.pragma(`user_version = ${targetVersion}`);
      db.exec("COMMIT");
    } catch (error) {
      if (db.inTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve original init error if rollback fails.
        }
      }
      throw error;
    }
    return { migratedFrom: null, backupPath: null };
  }

  if (currentVersion > targetVersion) {
    throw new Error(
      `Host database schema version is v${currentVersion}, which is newer than this Host build (v${targetVersion}). Downgrading is not supported; install a newer Ramulus build or restore a pre-migration backup.`,
    );
  }

  if (currentVersion === targetVersion) {
    // Idempotently ensure schema declarations exist without re-running completed one-time migrations.
    db.exec(schemaSql);
    db.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
    return { migratedFrom: null, backupPath: null };
  }

  if (currentVersion < minMigratableVersion) {
    throw new Error(
      `Host database schema version is v${currentVersion}, which predates automatic migrations (minimum supported baseline: v${minMigratableVersion}). Move or remove ${file} and restart.`,
    );
  }

  const byVersion = validateMigrationChain(migrations, minMigratableVersion, targetVersion);
  const progress = options.onMigrationProgress;

  const shouldBackup = !options.skipBackup && isFileBackedDb(file);
  if (shouldBackup) {
    progress?.({
      phase: "backup",
      fromVersion: currentVersion,
      toVersion: targetVersion,
      currentVersion,
    });
  }
  const backupPath = shouldBackup ? createPreMigrationBackup(db, file, currentVersion, options) : null;

  db.exec(SCHEMA_MIGRATIONS_TABLE_SQL);

  for (let next = currentVersion + 1; next <= targetVersion; next += 1) {
    const migration = byVersion.get(next);
    if (!migration) {
      throw new Error(`Missing SQLite migration step for version ${next}`);
    }
    progress?.({
      phase: "step",
      fromVersion: currentVersion,
      toVersion: targetVersion,
      currentVersion: next,
      stepName: migration.name,
      backupPath,
    });
    const startedAt = Date.now();
    if (migration.disableForeignKeys) {
      db.pragma("foreign_keys = OFF");
    }
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        migration.up(db);
        if (migration.disableForeignKeys) {
          const violations = db.pragma("foreign_key_check") as unknown[];
          if (violations.length > 0) {
            throw new Error(
              `Foreign key integrity check failed after migration v${next} (${migration.name}): ${violations.length} violation(s)`,
            );
          }
        }
        const durationMs = Math.max(0, Date.now() - startedAt);
        db.prepare(
          "INSERT OR REPLACE INTO schema_migrations (version, name, applied_at, duration_ms, backup_path) VALUES (?, ?, ?, ?, ?)",
        ).run(next, migration.name, Date.now(), durationMs, backupPath);
        db.pragma(`user_version = ${next}`);
        db.exec("COMMIT");
      } catch (error) {
        if (db.inTransaction) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Preserve original migration failure if rollback itself throws.
          }
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `SQLite migration v${next - 1} -> v${next} (${migration.name}) failed and was rolled back: ${detail}${backupPath ? ` (pre-migration backup: ${backupPath})` : ""}`,
        );
      }
    } finally {
      if (migration.disableForeignKeys) {
        db.pragma("foreign_keys = ON");
      }
    }
  }

  db.exec(schemaSql);
  progress?.({
    phase: "done",
    fromVersion: currentVersion,
    toVersion: targetVersion,
    currentVersion: targetVersion,
    backupPath,
  });

  return { migratedFrom: currentVersion, backupPath };
}
