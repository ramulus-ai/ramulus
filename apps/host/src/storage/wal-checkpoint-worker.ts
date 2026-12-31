import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { readFtsIssues } from "./fts-integrity.ts";
import { createWalCheckpointTick } from "./wal-checkpoints.ts";

if (!parentPort && process.argv[2] === "--check-fts" && process.argv[3]) {
  process.stdout.write(JSON.stringify(readFtsIssues(process.argv[3])));
} else {
  runCheckpoints();
}

function runCheckpoints() {
  const port = parentPort;
  const filePath: unknown = workerData;
  if (!port || typeof filePath !== "string") throw new Error("WAL checkpoint worker requires a Host database path");

  // Opening the existing WAL can overlap a short exclusive lock during
  // Host restart. Only this worker may wait, and only during initialization.
  // The writer keeps automatic checkpoints until it receives "ready".
  const db = new Database(filePath, { fileMustExist: true, timeout: 500 });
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
