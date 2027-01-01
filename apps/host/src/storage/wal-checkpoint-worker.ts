import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { historyCounts, readFtsIssues } from "./fts-integrity.ts";
import { createWalCheckpointTick } from "./wal-checkpoints.ts";

if (!parentPort && process.argv[2] === "--check-fts" && process.argv[3]) {
  process.stdout.write(JSON.stringify(readFtsIssues(process.argv[3])));
} else if (!parentPort && process.argv[2] === "--count-history" && process.argv[3]) {
  const db = new Database(process.argv[3], { readonly: true, fileMustExist: true, timeout: 500 });
  try {
    process.stdout.write(JSON.stringify(historyCounts(db)));
  } finally {
    db.close();
  }
} else {
  runCheckpoints();
}

function runCheckpoints() {
  const port = parentPort;
  const filePath: unknown = workerData;
  if (!port || typeof filePath !== "string") throw new Error("WAL checkpoint worker requires a Host database path");

  // Allow a short exclusive lock to clear during Host restart. Only this worker
  // waits. The writer keeps automatic checkpoints until "ready", and subsequent
  // ticks still skip busy databases immediately.
  const db = new Database(filePath, { fileMustExist: true, timeout: 3_000 });
  try {
    if (db.pragma("journal_mode", { simple: true }) !== "wal") throw new Error("Host database is not in WAL mode");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 0");
  } catch (error) {
    db.close();
    throw error;
  }

  const tick = createWalCheckpointTick(db, filePath);
  const timer = setInterval(() => {
    try {
      tick();
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY")) return;
      clearInterval(timer);
      db.close();
      throw error;
    }
  }, 3_000);

  port.once("message", () => {
    clearInterval(timer);
    try {
      db.close();
    } finally {
      port.close();
    }
  });
  port.postMessage("ready");
}
