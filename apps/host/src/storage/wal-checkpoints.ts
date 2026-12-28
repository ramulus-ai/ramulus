import { statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";

const WAL_TRUNCATE_THRESHOLD_BYTES = 64 * 1024 * 1024;
const WAL_STARTUP_RETRY_MS = [5, 10, 20, 40, 80, 160];

export function runMaintenanceCheckpoint(
  db: Database.Database,
  filePath?: string,
  truncateThresholdBytes = WAL_TRUNCATE_THRESHOLD_BYTES,
): { busy: number; log: number; checkpointed: number; mode: "passive" | "truncate"; walBytesBefore: number } {
  let walBytesBefore = 0;
  if (filePath && filePath !== ":memory:" && !filePath.startsWith("file:")) {
    walBytesBefore = statSync(`${filePath}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  }
  const mode = walBytesBefore >= truncateThresholdBytes ? "truncate" : "passive";
  const [result] = db.pragma(`main.wal_checkpoint(${mode.toUpperCase()})`) as Array<{
    busy: number;
    log: number;
    checkpointed: number;
  }>;
  return {
    mode,
    busy: result?.busy ?? 0,
    log: result?.log ?? 0,
    checkpointed: result?.checkpointed ?? 0,
    walBytesBefore,
  };
}

/**
 * A fast shutdown can leave the writer checkpointing under an exclusive lock at the worker's first read.
 * Retry setup on the same connection for up to 315 ms of backoff. Checkpoint ticks still never wait on locks.
 */
export async function openWalCheckpointConnection(filePath: string): Promise<Database.Database> {
  const db = new Database(filePath, { fileMustExist: true, timeout: 0 });
  for (let attempt = 0; ; attempt++) {
    try {
      if (db.pragma("journal_mode", { simple: true }) !== "wal") throw new Error("Host database is not in WAL mode");
      db.pragma("synchronous = NORMAL");
      return db;
    } catch (error) {
      const wait = WAL_STARTUP_RETRY_MS[attempt];
      if (wait === undefined || !(error instanceof Database.SqliteError) || !error.code.startsWith("SQLITE_BUSY")) {
        db.close();
        throw error;
      }
      await delay(wait);
    }
  }
}

/** Worker-only polling. A reader can pin the latest snapshot even after all frames were copied. */
export function createWalCheckpointTick(
  db: Database.Database,
  filePath: string,
  truncateThresholdBytes = WAL_TRUNCATE_THRESHOLD_BYTES,
) {
  let checkpointedVersion: unknown;
  let pendingTruncate = false;
  return () => {
    const version = db.pragma("data_version", { simple: true });
    if (version !== checkpointedVersion) {
      // Never request a writer lock during an active write burst.
      const result = runMaintenanceCheckpoint(db, filePath, Infinity);
      if (result.busy === 0 && result.log === result.checkpointed) {
        checkpointedVersion = version;
        pendingTruncate = result.walBytesBefore >= truncateThresholdBytes;
      }
    } else if (pendingTruncate) {
      const result = runMaintenanceCheckpoint(db, filePath, truncateThresholdBytes);
      pendingTruncate = result.busy !== 0;
    }
  };
}

/** Move checkpoint fsync off the Host's SQLite writer once the worker has opened its own connection. */
export function startWalCheckpoints(db: Database.Database, filePath: string, reportFailure: (error: unknown) => void) {
  const previousAutoCheckpoint = db.pragma("wal_autocheckpoint", { simple: true }) as number;
  const workerUrl = new URL(
    import.meta.url.endsWith(".mjs") ? "./wal-checkpoint-worker.mjs" : "./wal-checkpoint-worker.ts",
    import.meta.url,
  );
  let worker: Worker;
  try {
    worker = new Worker(workerUrl, { workerData: filePath, name: "wal-checkpoint" });
  } catch (error) {
    reportFailure(error);
    return null;
  }

  let active = false;
  let closing = false;
  let exited = false;
  let failure: unknown;
  worker.once("message", (message: unknown) => {
    if (message !== "ready" || closing || !db.open) return;
    try {
      db.pragma("wal_autocheckpoint = 0");
      active = true;
    } catch (error) {
      failure = error;
      worker.postMessage("close");
    }
  });
  worker.once("error", (error) => {
    failure = error;
  });
  const stopped = new Promise<void>((resolve) => {
    worker.once("exit", (code) => {
      exited = true;
      try {
        try {
          if (active && db.open) db.pragma(`wal_autocheckpoint = ${previousAutoCheckpoint}`);
        } catch (error) {
          failure ??= error;
        }
        if (!closing || failure) reportFailure(failure ?? new Error(`WAL checkpoint worker exited (${code})`));
      } finally {
        active = false;
        resolve();
      }
    });
  });
  worker.unref();

  return {
    get active() {
      return active;
    },
    async close() {
      if (!closing) {
        closing = true;
        if (!exited) {
          worker.ref();
          worker.postMessage("close");
        }
      }
      await stopped;
    },
  };
}
