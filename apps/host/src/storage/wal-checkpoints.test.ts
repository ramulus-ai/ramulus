import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { openDb } from "./db.ts";
import { createWalCheckpointTick, startWalCheckpoints } from "./wal-checkpoints.ts";

it("retries an idle truncate after a reader of the latest commit leaves without any further writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-reader-"));
  const file = join(dir, "host.db");
  const writer = openDb(file);
  const reader = new Database(file, { readonly: true });
  const connection = new Database(file, { timeout: 0 });
  try {
    const tick = createWalCheckpointTick(connection, file, 1);
    writer.exec("CREATE TABLE pin(id INTEGER); INSERT INTO pin VALUES (1)");
    reader.exec("BEGIN; SELECT * FROM pin");
    tick();
    tick();
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    reader.exec("COMMIT");
    tick();
    expect(statSync(`${file}-wal`).size).toBe(0);
    expect(reader.prepare("SELECT * FROM pin").get()).toEqual({ id: 1 });
  } finally {
    reader.close();
    connection.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("checks WAL in the background and retries when a reader releases its snapshot", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-worker-"));
  const file = join(dir, "host.db");
  const writer = openDb(file);
  writer.exec("CREATE TABLE worker_test(id INTEGER PRIMARY KEY, payload BLOB)");
  const failures = vi.fn();
  const worker = startWalCheckpoints(writer, file, failures);
  const reader = new Database(file, { readonly: true });
  try {
    expect(worker).not.toBeNull();
    await expect.poll(() => worker?.active, { timeout: 5_000 }).toBe(true);
    expect(writer.pragma("wal_autocheckpoint", { simple: true })).toBe(0);

    reader.exec("BEGIN");
    expect(reader.prepare("SELECT count(*) AS n FROM worker_test").get()).toEqual({ n: 0 });
    const insert = writer.prepare("INSERT INTO worker_test(payload) VALUES (?)");
    const rows = 1_200;
    const payload = Buffer.alloc(4_096, 1);
    writer.transaction(() => {
      for (let i = 0; i < rows; i++) insert.run(payload);
    })();
    const remainingFrames = () => {
      const [state] = writer.pragma("main.wal_checkpoint(NOOP)") as { log: number; checkpointed: number }[];
      return state!.log - state!.checkpointed;
    };
    expect(remainingFrames()).toBeGreaterThan(1_000);
    expect(reader.prepare("SELECT count(*) AS n FROM worker_test").get()).toEqual({ n: 0 });
    reader.exec("COMMIT");
    await expect.poll(remainingFrames, { timeout: 9_000 }).toBe(0);
    expect(reader.prepare("SELECT count(*) AS n FROM worker_test").get()).toEqual({ n: rows });

    await worker?.close();
    expect(writer.pragma("wal_autocheckpoint", { simple: true })).toBeGreaterThan(0);
    expect(failures).not.toHaveBeenCalled();
  } finally {
    reader.close();
    writer.close();
    await worker?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("survives a short exclusive lock while opening the checkpoint connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-reopen-"));
  const file = join(dir, "host.db");
  const writer = new Database(file);
  writer.pragma("locking_mode = EXCLUSIVE");
  writer.pragma("journal_mode = WAL");
  writer.exec("CREATE TABLE reopen(id INTEGER)");
  const worker = new Worker(new URL("./wal-checkpoint-worker.ts", import.meta.url), { workerData: file });
  try {
    const ready = once(worker, "message");
    void ready.catch(() => {});
    await once(worker, "online");
    // A delayed shutdown can hold the exclusive lock past the old 500 ms timeout.
    await sleep(1_000);
    writer.close();
    await expect(ready).resolves.toEqual(["ready"]);
    const closed = once(worker, "exit");
    worker.postMessage("close");
    await expect(closed).resolves.toEqual([0]);
  } finally {
    await worker.terminate();
    if (writer.open) writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["brief", "persistent"] as const)("handles a %s lock while opening the WAL worker", async (lock) => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-start-"));
  const file = join(dir, "host.db");
  const owner = new Database(file);
  const writer = new Database(file, { timeout: 0 });
  const failures = vi.fn();
  let worker: ReturnType<typeof startWalCheckpoints> = null;
  try {
    // Hold the exclusive lock that can coincide with a worker's first journal_mode read on shutdown.
    owner.pragma("journal_mode = WAL");
    owner.pragma("locking_mode = EXCLUSIVE");
    owner.exec("CREATE TABLE entries(id INTEGER); INSERT INTO entries VALUES (1)");
    expect(() => writer.pragma("journal_mode")).toThrow(/locked/);
    writer.pragma("wal_autocheckpoint = 321");
    worker = startWalCheckpoints(writer, file, failures);
    if (lock === "brief") {
      await sleep(100);
      owner.close();
      await expect.poll(() => worker?.active || failures.mock.calls.length > 0, { timeout: 5_000 }).toBe(true);
      expect(failures).not.toHaveBeenCalled();
      expect(writer.pragma("wal_autocheckpoint", { simple: true })).toBe(0);
    } else {
      await expect.poll(() => failures.mock.calls.length, { timeout: 5_000 }).toBe(1);
      expect(worker?.active).toBe(false);
      expect(writer.pragma("wal_autocheckpoint", { simple: true })).toBe(321);
      owner.close();
    }
    await worker?.close();
    expect(writer.pragma("wal_autocheckpoint", { simple: true })).toBe(321);
    expect(writer.prepare("SELECT id FROM entries").get()).toEqual({ id: 1 });
  } finally {
    if (owner.open) owner.close();
    await worker?.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("retains the writer checkpoint policy if the worker cannot open its database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-worker-fail-"));
  const db = openDb(join(dir, "host.db"));
  const failures = vi.fn();
  const worker = startWalCheckpoints(db, join(dir, "missing.db"), failures);
  try {
    await expect.poll(() => failures.mock.calls.length, { timeout: 5_000 }).toBe(1);
    expect(worker?.active).toBe(false);
    expect(db.pragma("wal_autocheckpoint", { simple: true })).toBeGreaterThan(0);
  } finally {
    db.close();
    await worker?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
