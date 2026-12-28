import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pruneLinuxWatchBatch, WorkspaceChangesWatcher, type WorkspaceDirtyReason } from "./watcher.ts";

// A macOS watcher can coalesce removal and recreation of the same path
// without delivering the parent rename that inotify reports on Linux.
const linux = vi.hoisted(() => ({ events: null as Map<string, EventEmitter> | null }));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => {
      const sources = linux.events;
      if (!sources) return fs.watch(...args);
      const path = String(args[0]);
      const callback = args.at(-1);
      if (typeof callback !== "function") throw Error("Missing change listener");
      const events = new EventEmitter().on("change", callback);
      sources.set(path, events);
      return Object.assign(events, {
        close() {
          if (sources.get(path) === events) sources.delete(path);
        },
      });
    },
  };
});

describe("WorkspaceChangesWatcher", () => {
  it("prunes 10,000 nested removals in one pass without touching similarly named directories", () => {
    const root = join(tmpdir(), "linux-watch");
    const parent = join(root, "src");
    const sibling = join(root, "src2");
    const paths = new Set<string>();
    class CountedMap extends Map<string, string> {
      traversals = 0;
      override [Symbol.iterator]() {
        this.traversals++;
        return super[Symbol.iterator]();
      }
    }
    const watchers = new CountedMap([
      [root, "root"],
      [parent, "old"],
      [sibling, "sibling"],
    ]);
    for (let i = 0; i < 10_000; i++) {
      const path = join(parent, String(i));
      paths.add(path);
      paths.add(path);
      if (i < 1024) watchers.set(path, String(i));
    }
    paths.add(parent);
    paths.add(join(root, "file"));
    const closed = vi.fn();
    expect(pruneLinuxWatchBatch(root, paths, watchers, closed)).toEqual({
      watched: [parent],
      unknown: [join(root, "file")],
    });
    expect(watchers.traversals).toBe(1);
    expect(closed).toHaveBeenCalledTimes(1025);
    expect(watchers.size).toBe(2);
    expect(watchers.has(sibling)).toBe(true);
    pruneLinuxWatchBatch(root, new Set([join(root, "file")]), watchers, closed);
    expect(watchers.traversals).toBe(1);
  });

  it("watches an aliased root across repeated drops without following child links or late events", async () => {
    const parent = await mkdtemp(join(tmpdir(), "ramulus-watcher-alias-"));
    const target = join(parent, "workspace");
    const root = join(parent, "alias");
    const outside = join(parent, "other");
    const events = new Map<string, EventEmitter>();
    const dirty = vi.fn();
    const watcher = new WorkspaceChangesWatcher({
      platform: "linux",
      enableCanary: false,
      resolveWorkspace: (id) => ({ id, path: root, archived: false, unavailable: null }),
      onDirty: dirty,
    });
    try {
      await mkdir(join(target, "src"), { recursive: true });
      await mkdir(outside);
      await symlink(target, root, "junction");
      await symlink(outside, join(target, "link"), "junction");
      linux.events = events;
      let old: EventEmitter | undefined;
      for (let cycle = 0; cycle < 3; cycle++) {
        watcher.touchWorkspace("w");
        expect([...events.keys()]).toEqual([root, join(root, "src")]);
        const before = watcher.readVersion("w");
        expect(before).not.toBeNull();
        old?.emit("change", "change", "obsolete");
        expect(watcher.readVersion("w")).toBe(before);
        old = events.get(root);
        old?.emit("change", "rename", "src");
        expect(watcher.readVersion("w")).not.toBe(before);
        if (cycle === 2) {
          old?.emit("error", new Error("watch unavailable"));
          expect(watcher.isDegraded("w")).toBe(true);
          expect(watcher.readVersion("w")).toBeNull();
        }
        await watcher.dropWorkspaceAsync("w");
        expect(events.size).toBe(0);
        expect(watcher.getDiagnostics()).toMatchObject({ watchedHandles: 0, pendingStats: 0 });
      }
      expect(dirty).not.toHaveBeenCalled();
    } finally {
      linux.events = null;
      await watcher.closeAsync();
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("reattaches a replacement subtree and releases obsolete descendants", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-replaced-"));
    const src = join(root, "src");
    await mkdir(join(src, "old", "nested"), { recursive: true });
    const dirty = vi.fn();
    const events = new Map<string, EventEmitter>();
    linux.events = events;
    const watcher = new WorkspaceChangesWatcher({
      platform: "linux",
      enableCanary: false,
      debounceMs: 40,
      maxDirWatchers: 4,
      resolveWorkspace: (id) => ({ id, path: root, archived: false, unavailable: null }),
      onDirty: dirty,
    });
    try {
      watcher.touchWorkspace("w");
      const version = watcher.readVersion("w");
      expect(watcher.getDiagnostics().watchedHandles).toBe(4);
      const stale = events.get(src);
      await rm(src, { recursive: true });
      await mkdir(join(src, "new"), { recursive: true });
      stale?.emit("change", "rename", "old");
      events.get(root)?.emit("change", "rename", "src");
      events.get(root)?.emit("change", "rename", "src");
      await vi.waitFor(() => expect(watcher.getDiagnostics().watchedHandles).toBe(3), { timeout: 4000 });
      expect(watcher.readVersion("w")).not.toEqual(version);
      expect(watcher.isDegraded("w")).toBe(false);
      expect(events.has(join(src, "old", "nested"))).toBe(false);
      expect(events.get(src)).not.toBe(stale);
      dirty.mockClear();
      stale?.emit("change", "change", "lost");
      await writeFile(join(src, "new", "file"), "content");
      events.get(join(src, "new"))?.emit("change", "change", "file");
      await vi.waitFor(() => expect(dirty).toHaveBeenCalledWith("w", root, "fs", ["src/new/file"], undefined), {
        timeout: 4000,
      });
    } finally {
      linux.events = null;
      await watcher.closeAsync();
      await rm(root, { recursive: true, force: true });
    }
    expect(events.size).toBe(0);
    expect(watcher.getDiagnostics()).toMatchObject({ watchedHandles: 0, pendingStats: 0 });
  });

  it("emits debounced dirty events for workspace edits and git index changes while ignoring noisy dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-"));
    execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });

    const events: {
      workspaceId: string;
      reason: WorkspaceDirtyReason;
      paths?: string[];
      fileSizes?: Record<string, number | null>;
    }[] = [];
    const watcher = new WorkspaceChangesWatcher({
      resolveWorkspace: (id) => (id === "w1" ? { id, path: root, archived: false, unavailable: null } : null),
      onDirty: (workspaceId, _path, reason, paths, fileSizes) => {
        events.push({ workspaceId, reason, ...(paths && { paths }), ...(fileSizes && { fileSizes }) });
      },
      debounceMs: 60,
      maxWaitMs: 250,
      idleTtlMs: 10_000,
    });

    try {
      watcher.setStreamWorkspace("op:s1", "w1");
      expect(watcher.activeCount()).toBe(1);

      // Allow initial FSEvents + canary probe to settle cleanly without spurious dirty signals.
      await new Promise((r) => setTimeout(r, 300));
      events.length = 0;

      // Ignored noise inside node_modules should NOT fire.
      await writeFile(join(root, "node_modules", "pkg", "index.js"), "ignored");
      await new Promise((r) => setTimeout(r, 180));
      expect(events).toEqual([]);

      // Real source edit should fire "fs".
      await writeFile(join(root, "src", "main.ts"), "export const ok = true;\n");
      await vi.waitFor(
        () => {
          expect(
            events.some((e) => e.workspaceId === "w1" && e.reason === "fs" && e.paths?.includes("src/main.ts")),
          ).toBe(true);
        },
        { timeout: 5000 },
      );

      events.length = 0;
      watcher.acknowledgeMutation("w1", ["src/main.ts"]);
      await writeFile(join(root, "src", "main.ts"), "text");
      await writeFile(join(root, "src", "other.ts"), "other");
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.fileSizes?.["src/main.ts"] === 4)).toBe(true);
          expect(events.some((e) => e.paths?.includes("src/other.ts"))).toBe(true);
        },
        { timeout: 5000 },
      );

      const countBeforeGit = events.length;
      execFileSync("git", ["add", "src/main.ts"], { cwd: root });
      await new Promise((r) => setTimeout(r, 220));
      expect(events.length).toBeGreaterThan(countBeforeGit);

      watcher.removeStream("op:s1");
      await watcher.dropWorkspaceAsync("w1");
      expect(watcher.activeCount()).toBe(0);
      expect(watcher.getDiagnostics().watchedHandles).toBe(0);
    } finally {
      await watcher.closeAsync();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses ignore-pruned directory watchers on Linux and repairs newly created subtrees without watching node_modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-linux-"));
    execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
    await mkdir(join(root, "src", "sub"), { recursive: true });
    await mkdir(join(root, "node_modules", "deep", "a", "b"), { recursive: true });
    await mkdir(join(root, "dist", "chunks"), { recursive: true });

    const events: Array<{ reason: WorkspaceDirtyReason; paths?: string[] }> = [];
    const watcher = new WorkspaceChangesWatcher({
      platform: "linux",
      resolveWorkspace: (id) => (id === "w-linux" ? { id, path: root, archived: false, unavailable: null } : null),
      onDirty: (_wsId, _path, reason, paths) => {
        events.push({ reason, ...(paths ? { paths } : {}) });
      },
      debounceMs: 50,
      maxWaitMs: 200,
      enableCanary: false,
    });

    try {
      watcher.setStreamWorkspace("s1", "w-linux");
      const diag = watcher.getDiagnostics();
      expect(diag.platform).toBe("linux");
      expect(diag.activeObservations).toBe(1);
      expect(diag.degradedWorkspaces).toBe(0);
      // Only root + src + src/sub (+ .git + refs/heads) should be watched, NOT node_modules or dist subtrees.
      expect(diag.watchedHandles).toBeLessThanOrEqual(6);

      await new Promise((r) => setTimeout(r, 150));
      events.length = 0;

      // Edits in ignored trees are never watched.
      await writeFile(join(root, "node_modules", "deep", "a", "b", "x.js"), "nope");
      await new Promise((r) => setTimeout(r, 150));
      expect(events).toEqual([]);

      // Creating a brand-new directory attaches a watcher via trailing repair and catches files inside it.
      await mkdir(join(root, "src", "fresh"), { recursive: true });
      await new Promise((r) => setTimeout(r, 250));
      events.length = 0;
      await writeFile(join(root, "src", "fresh", "hello.ts"), "export const x = 1;\n");
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.paths?.includes("src/fresh/hello.ts"))).toBe(true);
        },
        { timeout: 5000 },
      );

      // Awaited teardown guarantees zero callbacks after workspace removal.
      await watcher.dropWorkspaceAsync("w-linux");
      events.length = 0;
      await writeFile(join(root, "src", "fresh", "after-close.ts"), "x");
      await new Promise((r) => setTimeout(r, 150));
      expect(events).toEqual([]);
    } finally {
      await watcher.closeAsync();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["last", "deep"])(
    "revalidates the workspace when only the %s file outside the Linux poll sample changes",
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-partial-"));
      const dirty = vi.fn();
      const watcher = new WorkspaceChangesWatcher({
        platform: "linux",
        maxDirWatchers: 1,
        degradedPollBaseMs: 50,
        degradedPollMaxMs: 200,
        debounceMs: 20,
        enableCanary: false,
        resolveWorkspace: (id) => ({ id, path: root, archived: false, unavailable: null }),
        onDirty: dirty,
      });
      try {
        const dir = kind === "deep" ? join(root, "a", "b", "c", "d", "e") : join(root, "src");
        await mkdir(dir, { recursive: true });
        if (kind === "last") {
          for (let i = 0; i < 260; i++) await writeFile(join(root, String(i)), "stable");
        }
        // The final file is below the root so even an unordered directory
        // stream must exhaust its breadth-first budget before reaching it.
        const file = join(dir, "z.txt");
        await writeFile(file, "before");
        watcher.setStreamWorkspace("s", "w");
        expect(watcher.isDegraded("w")).toBe(true);
        await vi.waitFor(() => expect(dirty).toHaveBeenCalled());
        for (const content of ["after1", "after2"]) {
          dirty.mockClear();
          await writeFile(file, content);
          await vi.waitFor(() => expect(dirty).toHaveBeenCalledWith("w", root, "fs", undefined, undefined), {
            timeout: 3000,
          });
        }
        await watcher.dropWorkspaceAsync("w");
        expect(watcher.getDiagnostics()).toMatchObject({ watchedHandles: 0, pendingStats: 0 });
      } finally {
        await watcher.closeAsync();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("degrades smoothly to bounded polling when Linux directory watcher cap is exceeded", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-cap-"));
    await mkdir(join(root, "a"), { recursive: true });
    await mkdir(join(root, "b"), { recursive: true });
    await mkdir(join(root, "c"), { recursive: true });

    const events: WorkspaceDirtyReason[] = [];
    const watcher = new WorkspaceChangesWatcher({
      platform: "linux",
      maxDirWatchers: 2,
      degradedPollBaseMs: 60,
      degradedPollMaxMs: 240,
      debounceMs: 30,
      maxWaitMs: 100,
      enableCanary: false,
      resolveWorkspace: (id) => (id === "w-cap" ? { id, path: root, archived: false, unavailable: null } : null),
      onDirty: (_wsId, _path, reason) => events.push(reason),
    });

    try {
      watcher.setStreamWorkspace("s1", "w-cap");
      expect(watcher.isDegraded("w-cap")).toBe(true);
      expect(watcher.getDiagnostics().degradedWorkspaces).toBe(1);
      expect(watcher.getDiagnostics().watchedHandles).toBe(0);

      // Wait for initial degraded baseline poll, then mutate a file and verify polling picks it up.
      await new Promise((r) => setTimeout(r, 100));
      events.length = 0;
      await writeFile(join(root, "c", "poll-test.txt"), "changed");
      await writeFile(join(root, "top-level.txt"), "top");
      await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 3000 });
    } finally {
      await watcher.closeAsync();
      await rm(root, { recursive: true, force: true });
    }
  });
});
