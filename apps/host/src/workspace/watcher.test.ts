import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WorkspaceChangesWatcher, type WorkspaceDirtyReason } from "./watcher.ts";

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

    // Allow macOS FSEvents to drain initial directory-setup notifications before testing filtering.
    await new Promise((r) => setTimeout(r, 250));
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
    watcher.dropWorkspace("w1");
    expect(watcher.activeCount()).toBe(0);
  } finally {
    watcher.close();
    await rm(root, { recursive: true, force: true });
  }
});
