import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceTreePages } from "./tree-pages.ts";
import { readWorkspaceTree, WorkspaceTreeWalk } from "./tree-walk.ts";

const roots: string[] = [];
const signal = new AbortController().signal;
const wide = join(tmpdir(), "synthetic-wide");
let simulation:
  | {
      active: number;
      peak: number;
      opens: number;
      closes: number;
      stats: number;
      paths: number;
      reads: number;
      onRead?: () => void;
    }
  | undefined;

// Generate entries lazily so the fixture itself never creates 50k filesystem
// nodes. Other tests below exercise the same walk with real directory handles.
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return {
    ...fs,
    realpath: async (path: string) => {
      if (!simulation) return fs.realpath(path);
      simulation.paths++;
      return path;
    },
    lstat: async (path: string, options: { bigint: true }) => {
      if (!simulation) return fs.lstat(path, options);
      simulation.stats++;
      return { isDirectory: () => true, dev: 1n, ino: 2n, mtimeNs: 3n, ctimeNs: 4n };
    },
    opendir: async (path: string) => {
      const sim = simulation;
      if (!sim) return fs.opendir(path);
      sim.opens++;
      sim.peak = Math.max(sim.peak, ++sim.active);
      await Promise.resolve();
      sim.active--;
      let pos = 0;
      return {
        closeSync: () => {
          sim.closes++;
        },
        read: async () => {
          sim.reads++;
          sim.onRead?.();
          if (path !== wide || pos > 50_000) return null;
          const index = pos++;
          const directory = index < 50_000;
          return {
            name: directory ? String(index) : "last.txt",
            isFile: () => !directory,
            isDirectory: () => directory,
            isSymbolicLink: () => false,
          };
        },
      };
    },
  };
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ramulus-tree-page-"));
  roots.push(root);
  for (let i = 0; i < 21; i++) {
    await mkdir(join(root, String(i)));
    await writeFile(join(root, String(i), "test.ts"), "text");
  }
  return root;
}

afterEach(async () => {
  simulation = undefined;
  vi.useRealTimers();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("visits 50,000 empty children once with bounded pages, queues and concurrency", async () => {
  const sim = { active: 0, peak: 0, opens: 0, closes: 0, stats: 0, paths: 0, reads: 0 };
  simulation = sim;
  const walk = new WorkspaceTreeWalk();
  const files: string[] = [];
  let pages = 0;
  let peak = 0;
  try {
    while (++pages < 100) {
      const result = await walk.read(wide, { maxDirectories: 1024, maxEntries: 1100, maxBytes: 12_000 });
      expect(result.directories).toBeLessThanOrEqual(1024);
      expect(result.entries).toBeLessThanOrEqual(1100);
      expect(result.bytes).toBeLessThanOrEqual(12_000);
      expect(result.tree.truncated).toBe(result.more);
      files.push(...result.tree.files);
      peak = Math.max(peak, result.peakQueued);
      if (!result.more) break;
    }
  } finally {
    walk.close();
  }
  expect(pages).toBe(49);
  expect(files).toEqual(["last.txt"]);
  expect(peak).toBeLessThanOrEqual(17);
  expect(sim.peak).toBeLessThanOrEqual(16);
  expect(sim.opens).toBe(50_001);
  expect(sim.closes).toBe(sim.opens);
  expect(sim.reads).toBe(100_002);
  expect(sim.paths).toBe(50_001 + pages);
  expect(sim.stats).toBeLessThanOrEqual(50_001 + 16 * pages);
}, 15_000);

it.each([undefined, ""])(
  "keeps legacy file coverage beyond the first directory batch (cursor %s)",
  async (cursor) => {
    const sim = { active: 0, peak: 0, opens: 0, closes: 0, stats: 0, paths: 0, reads: 0 };
    simulation = sim;
    const pages = new WorkspaceTreePages(Date.now, false);
    try {
      const result = await pages.read(wide, "scope", {}, signal, cursor);
      expect(result.tree).toMatchObject({ files: ["last.txt"], truncated: false });
      expect(result.tree).not.toHaveProperty("nextCursor");
      expect(sim.opens).toBe(50001);
      expect(sim.closes).toBe(sim.opens);
      expect(sim.peak).toBeLessThanOrEqual(16);
      await expect(pages.read(wide, "scope", {}, signal, "retired")).rejects.toMatchObject({ status: 409 });
    } finally {
      await pages.close();
    }
  },
  15000,
);

it.each([true, false])(
  "lets a legacy reader finish across invalidation without caching its result (paging %s)",
  async (paging) => {
    const root = await mkdtemp(join(tmpdir(), "tree-refresh-"));
    roots.push(root);
    await writeFile(join(root, "seed.txt"), "seed");
    const pages = new WorkspaceTreePages(Date.now, paging);
    try {
      const older = pages.read(root, "scope", {}, signal, paging ? undefined : "");
      pages.invalidatePrefix(root);
      const first = await older;
      expect(first.tree.files).toEqual(["seed.txt"]);
      await writeFile(join(root, "later.txt"), "later");
      const current = await pages.read(root, "scope", {}, signal);
      expect(current.tree.files).toContain("later.txt");
      expect(current).not.toBe(first);
      pages.clear();
      const pending = pages.read(root, "scope", {}, signal);
      const rejected = expect(pending).rejects.toMatchObject({ status: 409 });
      await pages.close();
      await rejected;
    } finally {
      await pages.close();
    }
  },
);

it("stops dispatching after abort and closes the read handle", async () => {
  const abort = new AbortController();
  const sim = { active: 0, peak: 0, opens: 0, closes: 0, stats: 0, paths: 0, reads: 0, onRead: () => abort.abort() };
  simulation = sim;
  await expect(readWorkspaceTree(wide, { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(sim).toMatchObject({ opens: 1, reads: 1, closes: 1, active: 0 });
});

it("preserves the legacy limit and resumes after the file cap even with pending subdirectories", async () => {
  const root = await fixture();
  await mkdir(join(root, "node_modules"));
  await writeFile(join(root, "node_modules", "skip"), "ignored");
  await symlink(tmpdir(), join(root, "outside"), "junction");
  const limited = await readWorkspaceTree(root, { maxDirectories: 2 });
  expect(limited.tree.truncated).toBe(true);
  expect(limited.tree).not.toHaveProperty("nextCursor");
  expect((await readWorkspaceTree(root, { maxDepth: 0 })).tree).toMatchObject({ files: [], truncated: true });
  const all = await readWorkspaceTree(root);
  expect(all.tree.files).toEqual(Array.from({ length: 21 }, (_, i) => `${i}/test.ts`).sort());
  expect(all.tree.truncated).toBe(false);
  expect((await readWorkspaceTree(root)).etag).toBe(all.etag);
  const legacy = await readWorkspaceTree(root, { maxFiles: 12 });
  expect(legacy.tree.files).toHaveLength(12);
  expect(legacy.tree.truncated).toBe(true);
  expect(legacy.tree).not.toHaveProperty("nextCursor");
  expect((await readWorkspaceTree(root, { maxFiles: 21 })).tree.truncated).toBe(false);
  const walks = new WorkspaceTreePages();
  const opts = { maxDirectories: 3, maxEntries: 5, maxBytes: 25, maxFiles: 12 };
  try {
    const first = await walks.read(root, "scope", opts, signal, "");
    const files = [...first.tree.files];
    let page = first;
    let n = 0;
    while (page.tree.nextCursor && ++n < 100) {
      const id = page.tree.nextCursor;
      expect(page.tree.truncated).toBe(true);
      await expect(walks.read(root, "other", opts, signal, id)).rejects.toMatchObject({ status: 409 });
      await expect(walks.read(root, "scope", { ...opts, maxDepth: 1 }, signal, id)).rejects.toMatchObject({
        status: 409,
      });
      page = await walks.read(root, "scope", opts, signal, id);
      expect(await walks.read(root, "scope", opts, signal, id)).toBe(page);
      files.push(...page.tree.files);
    }
    expect(page.tree.nextCursor).toBeUndefined();
    expect(page.tree.truncated).toBe(false);
    expect(files.sort()).toEqual(all.tree.files);
  } finally {
    await walks.close();
  }
});

it("expires idle cursors and rejects a removed or replaced directory before resuming", async () => {
  const root = await fixture();
  const walks = new WorkspaceTreePages();
  const read = (cursor = "") => walks.read(root, "scope", { maxDirectories: 1 }, signal, cursor);
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const first = await read();
    expect(first.tree.nextCursor).toBeTruthy();
    vi.advanceTimersByTime(15_001);
    await expect(read(first.tree.nextCursor)).rejects.toMatchObject({ code: "tree_cursor_expired" });
    const second = await read();
    walks.invalidatePrefix(`${root}\0`);
    await expect(read(second.tree.nextCursor)).rejects.toMatchObject({ status: 409 });
    // Also cover a parent that was entirely consumed before its children.
    await Promise.all(Array.from({ length: 10 }, (_, i) => rm(join(root, String(i)), { recursive: true })));
    const third = await read();
    const moved = `${root}-moved`;
    await rename(root, moved);
    roots.push(moved);
    await mkdir(root);
    await expect(read(third.tree.nextCursor)).rejects.toMatchObject({ status: 409 });
  } finally {
    await walks.close();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("resumes a real flat directory across repeated file windows without dropping the lookahead", async () => {
  const root = await mkdtemp(join(tmpdir(), "ramulus-tree-flat-"));
  roots.push(root);
  const names = Array.from({ length: 41 }, (_, i) => `file-${i}`);
  for (const name of names) await writeFile(join(root, name), "");
  const walks = new WorkspaceTreePages();
  const read = (cursor = "") => walks.read(root, "scope", { maxFiles: 10 }, signal, cursor);
  try {
    const files: string[] = [];
    let cursor: string | undefined;
    for (const size of [10, 10, 10, 10, 1]) {
      const { tree } = await read(cursor);
      expect(tree.files.length).toBe(size);
      files.push(...tree.files);
      cursor = tree.nextCursor;
      expect(tree.truncated).toBe(files.length < names.length);
      expect(!!cursor).toBe(tree.truncated);
    }
    expect(files.sort()).toEqual(names.sort());
  } finally {
    await walks.close();
  }
});

it("refreshes the first page of a walk evicted within the response cache lifetime", async () => {
  const root = await fixture();
  const walks = new WorkspaceTreePages(() => 1);
  const read = (scope: string, cursor = "", restart = false) =>
    walks.read(root, scope, { maxDirectories: 1 }, signal, cursor, restart);
  try {
    const first = await read("a");
    const second = await read("a", first.tree.nextCursor);
    expect(second.tree.nextCursor).toBeTruthy();
    for (let i = 0; i < 8; i++) await read(`b${i}`);
    await expect(read("a", second.tree.nextCursor)).rejects.toMatchObject({ code: "tree_cursor_expired" });
    const fresh = await read("a");
    expect(fresh.tree.nextCursor).toBeTruthy();
    expect(fresh.tree.nextCursor).not.toBe(first.tree.nextCursor);
    const latest = await read("a", "", true);
    for (let i = 0; i < 7; i++) await read(`c${i}`);
    // Evicting the superseded walk must not discard a newer page for the same scope.
    expect(await read("a")).toBe(latest);
    await expect(read("a", latest.tree.nextCursor)).resolves.toHaveProperty("tree.files");
  } finally {
    await walks.close();
  }
});
