import {
  constants,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPANION_HOT_MEMORY_MAX_BYTES, COMPANION_WARM_MEMORY_WARN_BYTES } from "@ramulus/companion";
import { afterEach, expect, it, vi } from "vitest";
import { CompanionWorkspaceSyncService } from "./workspace-sync.ts";

const counts = vi.hoisted(() => ({
  root: "",
  reads: 0,
  checks: 0,
  scans: 0,
  bytes: 0,
  largest: 0,
  flags: 0,
  beforeRead: null as (() => void) | null,
}));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  const count = (path: unknown) => !!counts.root && String(path).startsWith(counts.root);
  const opened = new Set<number>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      if (count(args[0])) {
        opened.add(fd);
        counts.flags = Number(args[1]);
      }
      return fd;
    },
    closeSync: (fd: number) => {
      opened.delete(fd);
      fs.closeSync(fd);
    },
    readSync: (...args: Parameters<typeof fs.readSync>) => {
      if (!opened.has(args[0])) return fs.readSync(...args);
      counts.beforeRead?.();
      const bytes = fs.readSync(...args);
      counts.reads++;
      counts.bytes += bytes;
      counts.largest = Math.max(counts.largest, bytes);
      return bytes;
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (count(args[0])) throw new Error("Unbounded memory read");
      return fs.readFileSync(...args);
    },
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      if (count(args[0])) counts.checks++;
      return fs.statSync(...args);
    },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
      if (count(args[0])) counts.checks++;
      return fs.lstatSync(...args);
    },
  };
});
vi.mock("@ramulus/companion", async (load) => {
  const companion = await load<typeof import("@ramulus/companion")>();
  return {
    ...companion,
    scanMemorySecrets: (body: string) => {
      counts.scans++;
      return companion.scanMemorySecrets(body);
    },
  };
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "memory-version-")));
  mkdirSync(join(root, "memory"));
  const service = new CompanionWorkspaceSyncService({ dataDir: root } as ConstructorParameters<
    typeof CompanionWorkspaceSyncService
  >[0]);
  Object.assign(counts, { root, checks: 0, reads: 0, scans: 0, bytes: 0, largest: 0, flags: 0, beforeRead: null });
  return { service, root };
}
afterEach(() => {
  if (counts.root) rmSync(counts.root, { recursive: true, force: true });
  counts.root = "";
});

it.each([10, 100, 1000])(
  "revalidates %i warm topics across queued snapshots and silent expiry without rereading unchanged bodies",
  (count) => {
    const { service, root } = setup();
    for (let i = 0; i < count; i++) {
      const path = join(root, "memory", `${i}.md`);
      writeFileSync(path, `# topic ${i}`);
      utimesSync(path, 1700000000.25, 1700000000.25);
    }
    const first = service.computeMemorySnapshot(root);
    expect(Object.keys(first.memoryFileHashes)).toHaveLength(count);
    expect(counts).toMatchObject({ reads: count, scans: count });
    Object.assign(counts, { reads: 0, scans: 0, checks: 0 });
    expect(service.computeMemorySnapshot(root)).toEqual(first);
    expect(service.inspectWarmMemory(root, "2026-01-01")).toEqual({ hasExpired: false, nearCap: false });
    expect(counts).toMatchObject({ reads: 0, scans: 0 });
    expect(counts.checks).toBeGreaterThanOrEqual(2 * count);
    expect(counts.checks).toBeLessThan(3 * count + 30);
  },
  15000,
);

it("updates hashes, expiry and hot guidance after edits, same-name replacement and deletion, keeping separate roots isolated", () => {
  const { service, root } = setup();
  const other = join(root, "other");
  mkdirSync(join(other, "memory"), { recursive: true });
  const hot = join(root, "MEMORY.md");
  const warm = join(root, "memory", "note.md");
  writeFileSync(hot, "personal");
  writeFileSync(join(other, "MEMORY.md"), "other");
  writeFileSync(warm, "---\nexpires: 2025-04-01\n---\nold");
  const first = service.computeMemorySnapshot(root);
  expect(service.readSafeHotMemory(root).content).toBe("personal");
  expect(service.readSafeHotMemory(other).content).toBe("other");
  expect(service.inspectWarmMemory(root, "2025-03-31").hasExpired).toBe(false);
  expect(service.inspectWarmMemory(root, "2025-04-02").hasExpired).toBe(true);
  const prev = statSync(warm);
  writeFileSync(warm, "---\nexpires: 2035-04-01\n---\nnew");
  utimesSync(warm, prev.atime, prev.mtime);
  expect(service.computeMemorySnapshot(root).memoryRevision).not.toBe(first.memoryRevision);
  expect(service.inspectWarmMemory(root, "2025-04-02").hasExpired).toBe(false);
  writeFileSync(`${hot}.next`, "replaced");
  renameSync(`${hot}.next`, hot);
  expect(service.readSafeHotMemory(root).content).toBe("replaced");
  rmSync(warm);
  expect(Object.keys(service.computeMemorySnapshot(root).memoryFileHashes)).toEqual(["MEMORY.md"]);
  symlinkSync(tmpdir(), warm, "junction");
  expect(() => service.computeMemorySnapshot(root)).toThrow(/escapes/);
});

it("reuses validated summaries without scheduling pinned, expired or sensitive topics for idle review", () => {
  const { root, service } = setup();
  const put = (name: string, header: string) =>
    writeFileSync(join(root, "memory", `${name}.md`), header.padEnd(COMPANION_WARM_MEMORY_WARN_BYTES, " "));
  put("fixed", "---\npinned: true\nexpires: 2025-02-01\n---\n");
  put("sensitive", `---\nexpires: 2025-02-01\n---\nghp_${"a".repeat(36)}\n`);
  put("dated", "---\nexpires: 2026-02-01\n---\n");
  const snapshot = service.computeMemorySnapshot(root);
  expect(Object.keys(snapshot.secretWarnings)).toEqual(["memory/sensitive.md"]);
  Object.assign(counts, { reads: 0, scans: 0 });
  expect(service.inspectWarmMemory(root, "2026-02-01")).toEqual({ hasExpired: false, nearCap: true });
  expect(service.inspectWarmMemory(root, "2026-02-02")).toEqual({ hasExpired: true, nearCap: false });
  rmSync(join(root, "memory", "dated.md"));
  expect(service.inspectWarmMemory(root, "2026-02-02")).toEqual({ hasExpired: false, nearCap: false });
  expect(counts).toMatchObject({ reads: 0, scans: 0 });
});

it("keeps oversized topics and indexes out of idle reads, including cross-day sweeps of other notes", () => {
  const { root, service } = setup();
  const topic = join(root, "memory", "big.md");
  const hot = join(root, "MEMORY.md");
  for (const file of [topic, hot]) {
    writeFileSync(file, "---\nexpires: 2025-01-01\n---\nexternal\n");
    truncateSync(file, 64 * 1024 * 1024);
  }
  const first = service.computeMemorySnapshot(root);
  for (const day of ["2026-01-01", "2026-01-02"]) {
    expect(service.inspectWarmMemory(root, day)).toEqual({ hasExpired: false, nearCap: false });
    expect(service.readSafeHotMemory(root).content).toBeNull();
    expect(service.computeMemorySnapshot(root)).toEqual(first);
  }
  expect(counts).toMatchObject({ reads: 0, bytes: 0, scans: 0 });

  writeFileSync(join(root, "memory", "due.md"), "---\nexpires: 2025-01-01\n---\nold");
  writeFileSync(join(root, "memory", "later.md"), "x".repeat(COMPANION_WARM_MEMORY_WARN_BYTES));
  const inspect = () => service.inspectWarmMemory(root, "2026-01-02");
  expect(inspect()).toEqual({ hasExpired: false, nearCap: true });
  writeFileSync(topic, "---\npinned: true\n---\nfixed");
  expect(inspect().hasExpired).toBe(false);
  writeFileSync(hot, "restored");
  expect(inspect()).toEqual({ hasExpired: true, nearCap: true });
  expect(service.readSafeHotMemory(root).content).toBe("restored");
  const archive = join(root, "memory", ".archive");
  mkdirSync(archive);
  const month = join(archive, "2026-01.md");
  writeFileSync(month, "existing archive");
  truncateSync(month, 2 * 1024 * 1024 + 1);
  expect(inspect().hasExpired).toBe(false);
  expect(service.inspectWarmMemory(root, "2026-02-01").hasExpired).toBe(true);
  expect(counts.bytes).toBeLessThan(16 * 1024);
});

it("bounds reads at 2 MiB and reuses only fully scanned hot guidance, including secrets in the last block", () => {
  const { root, service } = setup();
  const path = join(root, "MEMORY.md");
  const limit = 2 * 1024 * 1024;
  const text = "first line\n".padEnd(limit, "x");
  writeFileSync(path, text);
  utimesSync(path, 1700000000.25, 1700000000.25);
  service.computeMemorySnapshot(root);
  const guidance = service.readSafeHotMemory(root);
  expect(guidance.content).toContain("first line");
  expect(Buffer.byteLength(guidance.content ?? "")).toBeLessThanOrEqual(COMPANION_HOT_MEMORY_MAX_BYTES);
  expect(guidance.bytes).toBe(limit);
  expect(counts).toMatchObject({ bytes: limit, scans: 1 });
  expect(counts.largest).toBeLessThanOrEqual(64 * 1024);

  const secret = `\nghp_${"a".repeat(36)}`;
  writeFileSync(path, `${text.slice(0, -secret.length)}${secret}`);
  expect(service.readSafeHotMemory(root)).toMatchObject({ content: null, secretWarning: expect.any(String) });
  truncateSync(path, limit + 1);
  expect(service.readSafeHotMemory(root).content).toBeNull();
  expect(counts).toMatchObject({ bytes: 2 * limit, scans: 2 });
});

it("rejects a topic growing during a bounded read without scanning or reusing its expired prefix", () => {
  const { root, service } = setup();
  const path = join(root, "memory", "race.md");
  const prefix = "---\nexpires: 2025-01-01\n---\nold";
  writeFileSync(path, prefix);
  counts.beforeRead = () => truncateSync(path, 64 * 1024 * 1024);
  const inspect = () => service.inspectWarmMemory(root, "2026-01-01");
  expect(inspect).toThrow(/changed while reading/);
  counts.beforeRead = null;
  if (constants.O_NONBLOCK) expect(counts.flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
  expect(inspect()).toEqual({ hasExpired: false, nearCap: false });
  expect(counts).toMatchObject({ bytes: Buffer.byteLength(prefix), scans: 0 });
  writeFileSync(path, prefix);
  expect(inspect().hasExpired).toBe(true);
});
