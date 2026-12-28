import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { openDb } from "./db.ts";
import { createWalCheckpointTick, openWalCheckpointConnection, startWalCheckpoints } from "./wal-checkpoints.ts";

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

it("retries the first WAL read across the last writer's exclusive close lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-startup-"));
  const file = join(dir, "host.db");
  const writer = new Database(file);
  try {
    writer.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL");
    writer.exec("CREATE TABLE pin(id); INSERT INTO pin VALUES (1)");
    // The first read runs synchronously under the lock. Release it before the retry without racing a timer.
    const opening = openWalCheckpointConnection(file);
    writer.close();
    const connection = await opening;
    try {
      expect(connection.pragma("busy_timeout", { simple: true })).toBe(0);
      expect(connection.pragma("synchronous", { simple: true })).toBe(1);
      expect(connection.prepare("SELECT * FROM pin").all()).toEqual([{ id: 1 }]);
      expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      connection.close();
    }
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects a non-WAL database after a lock clears without changing journal mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-mode-"));
  const file = join(dir, "host.db");
  const writer = new Database(file);
  try {
    writer.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE; CREATE TABLE pin(id)");
    const opening = openWalCheckpointConnection(file);
    writer.close();
    await expect(opening).rejects.toThrow("Host database is not in WAL mode");
    const reopened = new Database(file, { fileMustExist: true, timeout: 0 });
    try {
      expect(reopened.pragma("journal_mode", { simple: true })).toBe("delete");
      reopened.exec("BEGIN EXCLUSIVE; COMMIT");
    } finally {
      reopened.close();
    }
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "reports a persistent startup lock once and preserves the writer policy (early close = %s)",
  async (closeEarly) => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-busy-"));
    const file = join(dir, "host.db");
    const writer = new Database(file);
    const failures = vi.fn();
    let worker: ReturnType<typeof startWalCheckpoints> = null;
    try {
      writer.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL");
      writer.exec("PRAGMA wal_autocheckpoint = 37; CREATE TABLE pin(id)");
      worker = startWalCheckpoints(writer, file, failures);
      const closing = closeEarly ? worker?.close() : undefined;
      await expect.poll(() => failures.mock.calls.length, { timeout: 5_000 }).toBe(1);
      await closing;
      expect(worker?.active).toBe(false);
      expect(failures).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "database is locked" }));
      expect(writer.pragma("wal_autocheckpoint", { simple: true })).toBe(37);
    } finally {
      writer.close();
      await worker?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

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
