import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireServiceLease } from "@ramulus/host-service/runtime";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compactHostDatabase, compactLegacyToolItemsBatch, compactStoredToolCallJson } from "./compaction.ts";
import { openDb, resolveSqliteMmapBytes } from "./db.ts";
import { pruneAgedPreMigrationBackups } from "./migrations.ts";
import { Repo } from "./repo.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedOversizedToolItems(db: Database.Database, count: number): void {
  const now = Date.now();
  db.prepare("INSERT INTO projects(id, name, personal, created_at) VALUES('p1', 'Proj', 0, ?)").run(now);
  db.prepare(
    "INSERT INTO workspaces(id, project_id, host_id, name, path, archived, created_at) VALUES('w1', 'p1', 'h1', 'WS', '/tmp/ws', 0, ?)",
  ).run(now);
  db.prepare(
    "INSERT INTO agents(id, workspace_id, archived, state, updated_at, created_at, data) VALUES('a1', 'w1', 1, 'idle', ?, ?, '{}')",
  ).run(now, now);
  db.prepare("INSERT INTO turns(id, agent_id, idx, status, data) VALUES('t1', 'a1', 1, 'completed', '{}')").run();

  const lines = Array.from({ length: 1_800 }, (_, i) => `export const row_${i} = "${"x".repeat(48)}";`);
  const oldText = `${lines.join("\n")}\n`;
  const edited = [...lines];
  edited[900] = 'export const row_900 = "CHANGED";';
  const newText = `${edited.join("\n")}\n`;

  const insertItem = db.prepare(
    "INSERT INTO items(id, agent_id, turn_id, kind, status, data) VALUES(?, 'a1', 't1', 'tool_call', ?, ?)",
  );
  for (let i = 0; i < count; i += 1) {
    const payload = {
      id: `tc-${i}`,
      agentId: "a1",
      turnId: "t1",
      order: i + 1,
      createdAt: now,
      completedAt: now + 10,
      kind: "tool_call",
      callId: `call-${i}`,
      toolKind: "edit",
      title: `Edit file-${i}.ts`,
      status: "completed",
      input: {
        Path: `/repo/file-${i}.ts`,
        Target: "t".repeat(12_000),
        Replacement: "r".repeat(12_000),
      },
      output: "L".repeat(60_000),
      exitCode: 0,
      locations: [{ path: `/repo/file-${i}.ts`, line: 901 }],
      diffs: [{ path: `/repo/file-${i}.ts`, changeKind: "edit", oldText, newText }],
    };
    insertItem.run(`tc-${i}`, "completed", JSON.stringify(payload));
  }
  // Running item must never be modified.
  insertItem.run(
    "tc-running",
    "running",
    JSON.stringify({
      id: "tc-running",
      agentId: "a1",
      turnId: "t1",
      order: count + 1,
      createdAt: now,
      kind: "tool_call",
      callId: "call-running",
      toolKind: "edit",
      title: "Running edit",
      status: "running",
      input: { Path: "/repo/live.ts", Target: "a".repeat(20_000) },
      output: "x".repeat(50_000),
      exitCode: null,
      locations: [],
      diffs: [{ path: "/repo/live.ts", changeKind: "edit", oldText, newText }],
    }),
  );
}

describe("Host SQLite storage compaction, dynamic mmap, and backup retention", () => {
  it("scales mmap_size conservatively with total RAM", () => {
    const MiB = 1024 ** 2;
    const GiB = 1024 ** 3;
    expect(resolveSqliteMmapBytes(8 * GiB)).toBe(64 * MiB);
    expect(resolveSqliteMmapBytes(16 * GiB)).toBe(128 * MiB);
    expect(resolveSqliteMmapBytes(32 * GiB)).toBe(256 * MiB);
    expect(resolveSqliteMmapBytes(64 * GiB)).toBe(512 * MiB);
  });

  it("retains unowned backup files even during explicit cleanup", async () => {
    const dir = makeTempDir("ramulus-bak-prune-");
    const oldBak = join(dir, "host.db.pre-v26.bak");
    const freshBak = join(dir, "host.db.pre-v27.bak");
    const unrelated = join(dir, "keep.txt");
    writeFileSync(oldBak, "x".repeat(1024));
    writeFileSync(freshBak, "y".repeat(2048));
    writeFileSync(unrelated, "z".repeat(512));

    const now = Date.now();
    const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60_000);
    utimesSync(oldBak, tenDaysAgo, tenDaysAgo);

    const res = await pruneAgedPreMigrationBackups(dir, join(dir, "host.db"), { maxAgeMs: 7 * 24 * 60 * 60_000, now });
    expect(res.removed).toEqual([]);
    const all = await pruneAgedPreMigrationBackups(dir, join(dir, "host.db"), { maxAgeMs: 0, now });
    expect(all.removed).toEqual([]);
  });

  it("prunes by UTF-8 byte size while retaining the minimum number of recent events", () => {
    const db = openDb(join(makeTempDir("ramulus-event-limit-"), "host.db"), { skipBackup: true });
    try {
      const repo = new Repo(db, () => ({ unavailable: null, branch: null, primary: true, worktree: false, git: null }));
      const append = db.prepare("INSERT INTO events(data) VALUES (?)");
      const read = () => db.prepare("SELECT data FROM events ORDER BY seq").pluck().all();
      for (const text of ["a", "🌲", "树", "b"]) append.run(JSON.stringify(text));
      repo.pruneEvents(100, 8, 1);
      expect(read()).toEqual(['"树"', '"b"']);
      repo.pruneEvents(100, 1, 2);
      expect(read()).toEqual(['"树"', '"b"']);
    } finally {
      db.close();
    }
  });

  it("stops stepping SQLite rows at the soft deadline and resumes from the committed row", () => {
    const db = openDb(join(makeTempDir("ramulus-batch-limit-"), "host.db"), { skipBackup: true });
    try {
      seedOversizedToolItems(db, 3);
      let clock = 0;
      const length = vi.fn((value: string) => {
        clock += 45;
        return Buffer.byteLength(value);
      });
      db.function("octet_length", length);
      const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
      try {
        const first = compactLegacyToolItemsBatch(db);
        expect(first).toMatchObject({ scanned: 1, compacted: 1, done: false });
        expect(length).toHaveBeenCalledOnce();
        const next = compactLegacyToolItemsBatch(db, { timeBudgetMs: 1_000 });
        expect(next).toMatchObject({ scanned: 3, compacted: 2, done: true });
        expect(next.lastRowid).toBeGreaterThan(first.lastRowid);
        expect(length).toHaveBeenCalledTimes(3);
      } finally {
        now.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("compacts legacy diffs, redundant edit input, and oversized inline output in bounded batches", () => {
    const dir = makeTempDir("ramulus-batch-compact-");
    const dbPath = join(dir, "host.db");
    const db = openDb(dbPath, { skipBackup: true });
    try {
      seedOversizedToolItems(db, 5);
      const b1 = compactLegacyToolItemsBatch(db, { scanLimit: 3, timeBudgetMs: 10_000 });
      expect(b1.scanned).toBe(3);
      expect(b1.compacted).toBe(3);
      expect(b1.bytesSaved).toBeGreaterThan(200_000);
      expect(b1.done).toBe(false);

      const b2 = compactLegacyToolItemsBatch(db, { scanLimit: 10, timeBudgetMs: 10_000 });
      expect(b2.scanned).toBe(3); // 2 remaining completed + 1 running
      expect(b2.compacted).toBe(2); // running skipped
      expect(b2.done).toBe(true);

      // Re-running after cursor caught up is a zero-work no-op.
      const b3 = compactLegacyToolItemsBatch(db, { scanLimit: 10 });
      expect(b3.scanned).toBe(0);
      expect(b3.compacted).toBe(0);
      expect(b3.done).toBe(true);

      const row = db.prepare("SELECT data FROM items WHERE id = 'tc-0'").get() as { data: string };
      const parsed = JSON.parse(row.data) as {
        input: Record<string, unknown>;
        diffs: Array<{ patch?: string; oldText: string | null; newText: string }>;
        output: string;
        outputTruncated?: boolean;
        outputTotalBytes?: number;
      };
      expect(parsed.input).toEqual({ Path: "/repo/file-0.ts" });
      expect(parsed.diffs[0]?.oldText).toBeNull();
      expect(parsed.diffs[0]?.newText).toBe("");
      expect(parsed.diffs[0]?.patch).toContain('+export const row_900 = "CHANGED";');
      expect(parsed.outputTruncated).toBe(true);
      expect(parsed.outputTotalBytes).toBe(60_000);
      expect(parsed.output.startsWith("L".repeat(16 * 1024))).toBe(true);
      expect(parsed.output.endsWith("L".repeat(24 * 1024))).toBe(true);
      expect(compactStoredToolCallJson(row.data)).toBeNull();

      // Running item stays untouched.
      const runningRow = db.prepare("SELECT data FROM items WHERE id = 'tc-running'").get() as { data: string };
      expect(JSON.parse(runningRow.data).output.length).toBe(50_000);
      expect(compactStoredToolCallJson(runningRow.data)).toBeNull();

      // Rows written before the 8 KiB spill threshold may still contain a complete
      // 8–40 KiB inline output. Legacy compaction must preserve that text because
      // no external spill file is guaranteed for those rows.
      const legacyInline = JSON.stringify({
        kind: "tool_call",
        status: "completed",
        output: "legacy-inline-output-".padEnd(16 * 1024, "x"),
      });
      expect(compactStoredToolCallJson(legacyInline)).toBeNull();
      const oldPreview = `${"H".repeat(16 * 1024)}…[omitted]…${"T".repeat(24 * 1024)}`;
      const marked = JSON.stringify({
        kind: "tool_call",
        status: "completed",
        output: oldPreview,
        outputTruncated: true,
      });
      expect(compactStoredToolCallJson(marked)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("refuses offline compaction when instance.lease is held, supports read-only dry-run, and vacuums + enables incremental auto_vacuum offline", async () => {
    const dir = makeTempDir("ramulus-offline-compact-");
    const dbPath = join(dir, "host.db");

    const db = openDb(dbPath, { skipBackup: true });
    // Simulate a legacy DB initialized before auto_vacuum = INCREMENTAL was added.
    db.pragma("auto_vacuum = NONE");
    db.exec("VACUUM");
    seedOversizedToolItems(db, 6);
    // Delete a few items after adding bloat so freelist pages exist under auto_vacuum = 0.
    db.exec("DELETE FROM items WHERE id IN ('tc-4', 'tc-5')");
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(db.pragma("auto_vacuum", { simple: true })).toBe(0);
    db.close();

    const staleBak = join(dir, "host.db.pre-v27.bak");
    writeFileSync(staleBak, "b".repeat(8192));

    // Hold live Host lease -> offline compaction must refuse cleanly, while dry-run succeeds read-only.
    const release = acquireServiceLease(join(dir, "instance.lease"), "Test Host");
    try {
      await expect(compactHostDatabase(dbPath, { dataDir: dir })).rejects.toThrow(/while Ramulus Host is running/i);
      const dry = await compactHostDatabase(dbPath, { dataDir: dir, dryRun: true, pruneBackups: true });
      expect(dry.dryRun).toBe(true);
      expect(dry.rowsCompacted).toBe(4);
      expect(dry.itemBytesSaved).toBeGreaterThan(200_000);
      expect(dry.freelistBytesBefore).toBeGreaterThan(0);
      expect(dry.backupsPruned).toBe(0);
    } finally {
      release();
    }

    // With Host stopped (lease free), real compaction shrinks file, enables auto_vacuum=2, zeroes freelist, and preserves unowned files.
    const result = await compactHostDatabase(dbPath, { dataDir: dir, pruneBackups: true });
    expect(result.dryRun).toBe(false);
    expect(result.integrityOk).toBe(true);
    expect(result.rowsCompacted).toBe(4);
    expect(result.autoVacuumBefore).toBe(0);
    expect(result.autoVacuumAfter).toBe(2);
    expect(result.freelistAfter).toBe(0);
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore * 0.5);
    expect(result.bytesSaved).toBeGreaterThan(200_000);
    expect(result.backupsPruned).toBe(0);
    expect(result.backupsBytesFreed).toBe(0);
  });
});
