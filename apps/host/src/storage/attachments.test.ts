import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentStore } from "./attachments.ts";
import { openDb } from "./db.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

let afterAccess: ((path: string) => void) | undefined;
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return {
    ...fs,
    access: async (...args: Parameters<typeof fs.access>) => {
      await fs.access(...args);
      afterAccess?.(String(args[0]));
    },
  };
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  afterAccess = undefined;
  for (const fn of cleanup.splice(0).reverse()) fn();
});

describe("AttachmentStore.createAsync", () => {
  it("writes image + thumbnail blobs atomically without blocking, deduplicates identical uploads, and rejects hash mismatches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-att-async-"));
    const db = openDb(join(dir, "host.db"));
    cleanup.push(
      () => db.close(),
      () => rmSync(dir, { recursive: true, force: true }),
    );
    const now = Date.now();
    db.stmt("INSERT INTO projects (id, name, personal, created_at) VALUES (?, ?, 0, ?)").run("proj-1", "Demo", now);
    db.stmt(
      "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
    ).run("ws-1", "proj-1", "host-1", "Main", dir, now);

    const store = new AttachmentStore(db, dir, () => now);
    const expectedSha = createHash("sha256").update(PNG_1X1).digest("hex");

    const ref1 = await store.createAsync("ws-1", {
      kind: "image",
      name: "shot.png",
      mime: "image/png",
      bytes: PNG_1X1,
      thumbBytes: PNG_1X1,
      sha256: expectedSha,
      width: 1,
      height: 1,
    });

    expect(ref1.sha256).toBe(expectedSha);
    const stored = store.get(ref1.id);
    expect(stored).toBeTruthy();
    expect(existsSync(stored!.filePath)).toBe(true);
    expect(readFileSync(stored!.filePath).equals(PNG_1X1)).toBe(true);
    expect(stored!.thumbMime).toBe("image/png");
    expect(stored!.thumbPath && existsSync(stored!.thumbPath)).toBe(true);

    // Concurrent / repeat upload with identical content deduplicates cleanly
    const ref2 = await store.createAsync("ws-1", {
      kind: "image",
      name: "shot.png",
      mime: "image/png",
      bytes: PNG_1X1,
      sha256: expectedSha,
    });
    expect(ref2.id).toBe(ref1.id);

    // Mismatched SHA-256 is rejected before writing
    await expect(
      store.createAsync("ws-1", {
        kind: "image",
        name: "bad.png",
        mime: "image/png",
        bytes: PNG_1X1,
        sha256: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "hash_mismatch", status: 400 });
  });
});

describe("attachment reclamation", () => {
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-gc-"));
    const db = openDb(join(dir, "host.db"));
    cleanup.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => db.close(),
    );
    let now = 0;
    const store = new AttachmentStore(db, dir, () => now);
    const input = (i: number) => ({
      kind: "image" as const,
      name: `${i}.png`,
      mime: "image/png",
      bytes: Buffer.concat([PNG_1X1, Buffer.from(`original${i}`)]),
      thumbBytes: Buffer.concat([PNG_1X1, Buffer.from(`thumb${i}`)]),
    });
    const expire = () => {
      now += 86_400_001;
    };
    const addLiveRows = (count: number) => {
      db.stmt(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
        INSERT INTO attachments(id, workspace_id, sha256, kind, name, mime, size, bound_at, created_at, meta_json)
        SELECT 'live-' || n, 'ws', printf('%064x', n), 'image', 'live.png', 'image/png', 10, 1, 1,
          json_object('thumbSha', printf('%064x', n), 'thumbMime', 'image/png') FROM seq`).run(count);
    };
    return { db, dir, store, input, expire, addLiveRows };
  }

  // Count real rows returned by SQLite, including NULL metadata. Counting
  // statements alone would miss repeated scans within a single statement.
  function countReads(db: ReturnType<typeof openDb>, onRead: () => void = () => {}) {
    const live = new Set<string>();
    let visits = 0;
    db.function("count_live", (id: string, hash: string) => {
      if (id.startsWith("live-")) {
        visits++;
        live.add(id);
        onRead();
      }
      return hash;
    });
    const queries: string[] = [];
    const prepare = db.stmt.bind(db);
    db.stmt = ((sql: string) => {
      queries.push(sql);
      return prepare(sql.replace("SELECT rowid, sha256,", "SELECT rowid, count_live(id, sha256) AS sha256,"));
    }) as typeof db.stmt;
    return { live, queries, visits: () => visits };
  }

  it.each(["sync", "background"])(
    "checks 20 missing thumbnails in one pass over 10,000 live rows (%s)",
    async (mode) => {
      const { store, db, input, expire, addLiveRows } = fixture();
      const paths = Array.from({ length: 20 }, (_, i) => store.get(store.create("ws", input(i)).id)!.thumbPath!);
      expire();
      addLiveRows(10_000);
      const reads = countReads(db);
      if (mode === "sync") {
        expect(store.gcOrphans()).toBe(20);
      } else {
        const signal = new AbortController().signal;
        const collecting = store.collectOrphans(signal);
        expect(store.collectOrphans(signal)).toBe(collecting);
        await yieldTurn();
        expect(reads.visits()).toBeGreaterThan(0);
        expect(reads.visits()).toBeLessThan(10_000);
        expect(db.inTransaction).toBe(false);
        // Unrelated writes must neither block nor invalidate attachment work.
        db.stmt("INSERT INTO projects (id, name, personal, created_at) VALUES ('new', 'Demo', 0, 0)").run();
        await collecting;
      }
      expect(reads.queries.some((sql) => sql.includes("instr("))).toBe(false);
      expect(reads.live.size).toBe(10_000);
      expect(reads.visits()).toBe(10_000);
      expect(paths.every((p) => !existsSync(p))).toBe(true);
    },
  );

  it.each([false, true])("limits sparse scans by page count and elapsed time (slow page: %s)", async (slow) => {
    const { db, store, input, expire, addLiveRows } = fixture();
    const old = store.create("ws", input(1));
    expire();
    addLiveRows(512);
    db.exec("UPDATE attachments SET meta_json = NULL WHERE bound_at IS NOT NULL");
    let elapsed = 0;
    const reads = countReads(db, () => {
      if (slow) elapsed += 1;
    });
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const controller = new AbortController();
    try {
      const collecting = store.collectOrphans(controller.signal);
      controller.abort();
      await collecting;
      // One step plans the orphan. At most three more 64-row pages fit
      // before yielding. A slow page exhausts the time budget on its own.
      expect(reads.visits()).toBe((slow ? 64 : 192) - 1);
      expect(store.get(old.id)?.thumbPath).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
    await store.collectOrphans(new AbortController().signal);
    expect(store.get(old.id)).toBeNull();
  });

  it("closes during deletion and resumes without losing a shared path within the batch", async () => {
    const { db, dir, store, input, expire } = fixture();
    const first = store.get(store.create("ws", input(0)).id)!;
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 127)
      INSERT INTO attachments(id, workspace_id, sha256, kind, name, mime, size, created_at, meta_json)
      SELECT 'old-' || n, 'ws', sha256, kind, name, mime, size, n, meta_json FROM attachments, seq`);
    expire();
    expire();
    const controller = new AbortController();
    const collecting = store.collectOrphans(controller.signal);
    for (let i = 0; i < 10 && store.get(first.ref.id); i++) await yieldTurn();
    controller.abort();
    const ids = "SELECT id FROM attachments ORDER BY created_at";
    const remaining = db.stmt(ids).all().length;
    expect(remaining).toBeLessThan(128);
    expect(remaining).toBeGreaterThanOrEqual(120);
    expect(existsSync(first.filePath)).toBe(true);
    expect(existsSync(first.thumbPath!)).toBe(true);
    store.bindToAgent("ws", "agent", [store.get("old-127")!.ref]);
    db.close();
    await collecting;
    const reopened = openDb(join(dir, "host.db"));
    cleanup.push(() => reopened.close());
    const resumed = new AttachmentStore(reopened, dir, () => 172_800_002);
    await resumed.collectOrphans(new AbortController().signal);
    expect(reopened.stmt(ids).all()).toEqual([{ id: "old-127" }]);
    expect(resumed.get("old-127")?.thumbPath).toBe(first.thumbPath);
  });

  it("keeps original-only batches indexed and continues beyond 128 rows", async () => {
    const { db, store, input, expire, addLiveRows } = fixture();
    const old = store.get(store.create("ws", { ...input(1), thumbBytes: null }).id)!;
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 256)
      INSERT INTO attachments(id, workspace_id, sha256, kind, name, mime, size, created_at)
      SELECT 'old-' || n, 'ws', sha256, kind, name, mime, size, n FROM attachments, seq`);
    expire();
    expire();
    addLiveRows(512);
    const reads = countReads(db);
    expect(store.gcOrphans()).toBe(128);
    expect(existsSync(old.filePath)).toBe(true);
    await store.collectOrphans(new AbortController().signal);
    expect(existsSync(old.filePath)).toBe(false);
    expect(reads.visits()).toBe(0);
    expect(reads.queries.some((sql) => sql.includes("INDEXED BY attachments_sha256"))).toBe(true);
  });

  it.each(["same", "second"])(
    "rejects a stale scan after an earlier page changes on the %s connection",
    async (source) => {
      const { db, dir, store, input, expire, addLiveRows } = fixture();
      const old = store.get(store.create("ws", input(1)).id)!;
      expire();
      addLiveRows(1_000);
      const writer = source === "same" ? db : openDb(join(dir, "host.db"));
      if (writer !== db) cleanup.push(() => writer.close());
      const reads = countReads(db);
      const collecting = store.collectOrphans(new AbortController().signal);
      await yieldTurn();
      expect(reads.live.has("live-1")).toBe(true);
      writer
        .stmt("UPDATE attachments SET meta_json = (SELECT meta_json FROM attachments WHERE id = ?) WHERE id = 'live-1'")
        .run(old.ref.id);
      await collecting;
      expect(store.get(old.ref.id)?.thumbPath).toBe(old.thumbPath);
      await store.collectOrphans(new AbortController().signal);
      expect(existsSync(old.filePath)).toBe(false);
      expect(existsSync(old.thumbPath!)).toBe(true);
    },
  );

  it("rechecks binding, hash reuse and cross-workspace uploads after yielding", async () => {
    const { db, store, input, expire, addLiveRows } = fixture();
    const bound = store.create("ws", input(1));
    const reused = store.create("ws", input(2));
    const shared = store.create("ws", input(3));
    const path = store.get(shared.id)!.thumbPath;
    expire();
    addLiveRows(1_000);
    const collecting = store.collectOrphans(new AbortController().signal);
    store.bindToAgent("ws", "agent", [bound]);
    expect(store.findByHash("other", reused.sha256)).toBeNull();
    expect(store.findByHash("ws", reused.sha256)?.id).toBe(reused.id);
    const fresh = await store.createAsync("other", { ...input(4), thumbBytes: input(3).thumbBytes });
    await collecting;
    await store.collectOrphans(new AbortController().signal);
    expect(store.get(bound.id)?.agentId).toBe("agent");
    expect(store.get(reused.id)).toBeTruthy();
    expect(store.get(shared.id)).toBeNull();
    expect(store.get(fresh.id)?.thumbPath).toBe(path);
    expect(db.inTransaction).toBe(false);
  });

  it("abandons a completed scan when a new upload publishes a shared thumbnail before deletion", async () => {
    const { store, input, expire } = fixture();
    const shared = store.get(store.create("ws", input(1)).id)!;
    store.create("ws", input(2));
    expire();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      // Planning, one metadata page and two hash lookups fill the first slice.
      const collecting = store.collectOrphans(new AbortController().signal);
      const other = store.create("other", { ...input(3), thumbBytes: input(1).thumbBytes });
      await collecting;
      expect(store.get(shared.ref.id)).toBeTruthy();
      await store.collectOrphans(new AbortController().signal);
      expect(store.get(shared.ref.id)).toBeNull();
      expect(store.get(other.id)?.thumbPath).toBe(shared.thumbPath);
    } finally {
      clock.mockRestore();
    }
  });

  function openConnection(dir: string) {
    const db = openDb(join(dir, "host.db"));
    cleanup.push(() => db.close());
    return db;
  }

  it.each(["both", "thumbnail"])("restores %s after GC on another connection during reuse", async (reuse) => {
    const { db, dir, store, input, expire } = fixture();
    const original = input(1);
    const old = store.get(store.create("ws", original).id)!;
    expire();
    const writer = openConnection(dir);
    const other = new AttachmentStore(writer, dir);
    const upload = reuse === "both" ? original : { ...input(2), thumbBytes: original.thumbBytes };
    const observed = new Set([old.thumbPath!]);
    if (reuse === "both") observed.add(old.filePath);
    let collected = false;
    // Run GC after the last successful access, before its result reaches the writer.
    afterAccess = (path) => {
      if (!observed.delete(path) || observed.size) return;
      afterAccess = undefined;
      collected = store.gcOrphans() === 1 && !existsSync(old.filePath) && !existsSync(old.thumbPath!);
    };
    const ref = await other.createAsync("other", upload);
    expect(collected).toBe(true);
    const check = (reader: AttachmentStore) => {
      const stored = reader.get(ref.id)!;
      expect(stored.workspaceId).toBe("other");
      expect(stored.ref.sha256).toBe(createHash("sha256").update(upload.bytes).digest("hex"));
      expect(readFileSync(stored.filePath)).toEqual(upload.bytes);
      expect(stored.thumbPath).toBe(old.thumbPath);
      expect(readFileSync(stored.thumbPath!)).toEqual(upload.thumbBytes);
    };
    check(store);
    writer.close();
    db.close();
    check(new AttachmentStore(openConnection(dir), dir));
  });

  // Interpose only after a second SQLite connection sees the committed DELETE.
  // Both transactions, the competing write and all filesystem operations are real.
  function afterRetirement(db: ReturnType<typeof openDb>, observer: typeof db, id: string, action: () => void) {
    const row = observer.stmt<[string]>("SELECT id FROM attachments WHERE id = ?");
    const transaction = db.transaction.bind(db);
    let fired = false;
    db.transaction = (fn) => {
      const tx = transaction(fn);
      return Object.assign(tx.bind(db), tx, {
        immediate: (...args: Parameters<typeof tx.immediate>) => {
          const result = tx.immediate(...args);
          if (!fired && !row.get(id)) {
            fired = true;
            action();
          }
          return result;
        },
      });
    };
  }

  it("preserves files republished on another connection between deletion commit and unlink", () => {
    const { db, dir, store, input, expire } = fixture();
    const old = store.get(store.create("ws", input(1)).id)!;
    expire();
    const writer = openConnection(dir);
    const other = new AttachmentStore(writer, dir);
    let published = "";
    afterRetirement(db, writer, old.ref.id, () => {
      expect(existsSync(old.filePath)).toBe(true);
      expect(existsSync(old.thumbPath!)).toBe(true);
      published = other.create("other", input(1)).id;
    });
    expect(store.gcOrphans()).toBe(1);
    expect(store.get(published)).toMatchObject({ filePath: old.filePath, thumbPath: old.thumbPath });
  });

  it("reclaims both files after an unrelated commit between retirement and unlink", () => {
    const { db, dir, store, input, expire } = fixture();
    const old = store.get(store.create("ws", input(1)).id)!;
    expire();
    const writer = openConnection(dir);
    afterRetirement(db, writer, old.ref.id, () => {
      expect(existsSync(old.filePath)).toBe(true);
      expect(existsSync(old.thumbPath!)).toBe(true);
      writer.exec("INSERT INTO projects (id, name, personal, created_at) VALUES ('other', 'Demo', 0, 0)");
    });
    expect(store.gcOrphans()).toBe(1);
    expect(db.stmt("SELECT id FROM projects WHERE id = 'other'").get()).toEqual({ id: "other" });
    expect(existsSync(old.filePath)).toBe(false);
    expect(existsSync(old.thumbPath!)).toBe(false);
  });

  it.each(["neither", "original", "thumbnail"])("resumes after restart with %s republished", async (reuse) => {
    const { db, dir, store, input, expire } = fixture();
    const image = input(1);
    const old = store.get(store.create("ws", image).id)!;
    expire();
    const writer = openConnection(dir);
    afterRetirement(db, writer, old.ref.id, () => {
      throw new Error("interrupted after retirement");
    });
    expect(() => store.gcOrphans()).toThrow("interrupted after retirement");
    expect(writer.stmt("SELECT id FROM attachments").all()).toEqual([]);
    expect(existsSync(old.filePath)).toBe(true);
    expect(existsSync(old.thumbPath!)).toBe(true);
    db.close();
    const replacement = input(2);
    if (reuse === "original") replacement.bytes = image.bytes;
    if (reuse === "thumbnail") replacement.thumbBytes = image.thumbBytes;
    const fresh = new AttachmentStore(writer, dir).create("other", replacement);
    writer.close();

    const reopened = openConnection(dir);
    const resumed = new AttachmentStore(reopened, dir);
    await resumed.collectOrphans(new AbortController().signal);
    expect(existsSync(old.filePath)).toBe(reuse === "original");
    expect(existsSync(old.thumbPath!)).toBe(reuse === "thumbnail");
    const live = resumed.get(fresh.id)!;
    expect(readFileSync(live.filePath)).toEqual(replacement.bytes);
    expect(readFileSync(live.thumbPath!)).toEqual(replacement.thumbBytes);
    expect(reopened.stmt("SELECT key FROM host_kv WHERE key GLOB 'storage.attachments.gc.*'").all()).toEqual([]);
    expect(resumed.gcOrphans()).toBe(0);
  });

  it("retries a failed unlink after reopening", () => {
    const { db, dir, store, input, expire } = fixture();
    const old = store.get(store.create("ws", input(1)).id)!;
    expire();
    const thumb = old.thumbPath!;
    renameSync(thumb, `${thumb}.saved`);
    mkdirSync(thumb);
    expect(() => store.gcOrphans()).toThrow();
    expect(db.inTransaction).toBe(false);
    expect(db.stmt("SELECT id FROM attachments").all()).toEqual([]);
    expect(existsSync(old.filePath)).toBe(false);
    const next = store.get(store.create("ws", input(2)).id)!;
    expire();
    expect(() => store.gcOrphans()).toThrow();
    expect(existsSync(next.filePath)).toBe(false);
    expect(existsSync(next.thumbPath!)).toBe(false);
    db.close();
    rmSync(thumb, { recursive: true });
    renameSync(`${thumb}.saved`, thumb);
    const resumed = new AttachmentStore(openConnection(dir), dir);
    expect(resumed.gcOrphans()).toBe(0);
    expect(existsSync(old.filePath)).toBe(false);
    expect(existsSync(thumb)).toBe(false);
  });

  it("keeps both files queued when another writer holds the lock", () => {
    const { db, dir, store, input, expire } = fixture();
    const old = store.get(store.create("ws", input(1)).id)!;
    expire();
    const writer = openConnection(dir);
    const timeout = db.pragma("busy_timeout", { simple: true });
    afterRetirement(db, writer, old.ref.id, () => writer.exec("BEGIN IMMEDIATE"));
    try {
      expect(() => store.gcOrphans()).toThrow("database is locked");
      expect(db.pragma("busy_timeout", { simple: true })).toBe(timeout);
      expect(existsSync(old.filePath)).toBe(true);
      expect(existsSync(old.thumbPath!)).toBe(true);
    } finally {
      if (writer.inTransaction) writer.exec("ROLLBACK");
    }
    expect(store.gcOrphans()).toBe(0);
    expect(existsSync(old.filePath)).toBe(false);
    expect(existsSync(old.thumbPath!)).toBe(false);
  });

  it("rolls back retirement if enqueue fails", () => {
    const { db, store, input, expire } = fixture();
    const old = store.get(store.create("ws", input(1)).id)!;
    expire();
    db.exec(`CREATE TEMP TRIGGER fail_gc BEFORE INSERT ON host_kv
      WHEN new.key GLOB 'storage.attachments.gc.*' BEGIN SELECT RAISE(ABORT, 'queue full'); END`);
    expect(() => store.gcOrphans()).toThrow("queue full");
    expect(store.get(old.ref.id)).toEqual(old);
    db.exec("DROP TRIGGER fail_gc");
    expect(store.gcOrphans()).toBe(1);
  });

  it("reports a hash miss when another connection retires the row before refresh", () => {
    const { dir, store, input, expire } = fixture();
    const ref = store.create("ws", input(1));
    expire();
    const other = new AttachmentStore(openConnection(dir), dir, () => {
      expect(store.gcOrphans()).toBe(1);
      return 86_400_001;
    });
    expect(other.findByHash("ws", ref.sha256)).toBeNull();
    expect(store.get(ref.id)).toBeNull();
  });

  it("locks reused files against another connection inside a deferred transaction", () => {
    const { db, dir, store, input, expire } = fixture();
    const old = store.get(store.create("ws", input(1)).id)!;
    expire();
    const writer = openConnection(dir);
    db.pragma("busy_timeout = 0");
    const other = new AttachmentStore(writer, dir, () => {
      // Publication has checked the paths but has not inserted the new row yet.
      expect(() => store.gcOrphans()).toThrow("database is locked");
      return 86_400_001;
    });
    const ref = writer.transaction(() => other.create("other", input(1))).deferred();
    expect(store.gcOrphans()).toBe(1);
    expect(store.get(ref.id)).toMatchObject({ filePath: old.filePath, thumbPath: old.thumbPath });
  });

  it("does not unlink files when an enclosing transaction could restore their rows", () => {
    const { db, store, input, expire } = fixture();
    const old = store.get(store.create("ws", input(1)).id)!;
    expire();
    db.exec("BEGIN IMMEDIATE");
    try {
      expect(store.gcOrphans()).toBe(0);
    } finally {
      db.exec("ROLLBACK");
    }
    expect(store.get(old.ref.id)).toEqual(old);
    expect(store.gcOrphans()).toBe(1);
  });

  it("retains thumbnails on unreadable metadata in a later page", async () => {
    const { db, store, input, expire, addLiveRows } = fixture();
    const old = store.get(store.create("ws", input(0)).id)!;
    expire();
    addLiveRows(512);
    db.exec("UPDATE attachments SET meta_json = json_object('padding', printf('%040000d', 1)) WHERE id = 'live-512'");
    await store.collectOrphans(new AbortController().signal);
    expect(existsSync(old.filePath)).toBe(false);
    expect(existsSync(old.thumbPath!)).toBe(true);
    db.exec("UPDATE attachments SET meta_json = NULL WHERE id = 'live-512'");
    await store.collectOrphans(new AbortController().signal);
    expect(existsSync(old.thumbPath!)).toBe(false);
  });

  it("retains a legacy webp still referenced by another original through modern metadata", () => {
    const { db, store, input, expire } = fixture();
    const one = store.create("ws", input(1));
    const original = store.get(one.id)!;
    const legacy = original.filePath.replace(/\.png$/, ".thumb.webp");
    writeFileSync(legacy, "legacy");
    db.stmt("UPDATE attachments SET meta_json = ? WHERE id = ?").run('{"hasThumb":true}', one.id);
    expire();
    const two = store.create("ws", input(2));
    db.stmt("UPDATE attachments SET meta_json = ? WHERE id = ?").run(
      JSON.stringify({ thumbSha: one.sha256, thumbMime: "image/webp" }),
      two.id,
    );
    store.gcOrphans();
    expect(existsSync(legacy)).toBe(true);
  });

  it("protects shared, damaged and concurrently republished references across maintenance batches", async () => {
    const { db, store, input, expire } = fixture();
    const create = (i: number) => store.get(store.create("ws", input(i)).id)!;
    const old = [create(1), create(2), create(3)];
    expire();
    const live = store.create("ws", { ...input(4), thumbBytes: input(1).thumbBytes });
    db.stmt("UPDATE attachments SET meta_json = json_pretty(meta_json) WHERE id = ?").run(live.id);
    const pending = store.createAsync("other", { ...input(5), thumbBytes: input(2).thumbBytes });
    expect(store.gcOrphans()).toBe(3);
    expect(existsSync(old[0]!.thumbPath!)).toBe(true);
    expect(existsSync(old[1]!.thumbPath!)).toBe(true);
    expect(existsSync(old[2]!.thumbPath!)).toBe(false);
    await pending;
    expire();
    const malformed = create(6);
    db.stmt("UPDATE attachments SET meta_json = '{' WHERE id = ?").run(malformed.ref.id);
    store.gcOrphans();
    expect(existsSync(old[0]!.thumbPath!)).toBe(true);
  });
});
