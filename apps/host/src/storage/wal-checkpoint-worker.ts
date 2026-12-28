import { parentPort, workerData } from "node:worker_threads";
import { createWalCheckpointTick, openWalCheckpointConnection } from "./wal-checkpoints.ts";

const port = parentPort;
const filePath: unknown = workerData;
if (!port || typeof filePath !== "string") throw new Error("WAL checkpoint worker requires a Host database path");

const db = await openWalCheckpointConnection(filePath);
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
