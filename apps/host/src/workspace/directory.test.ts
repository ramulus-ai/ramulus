import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import { createWorkspaceMetadataCache, readWorkspaceDetails } from "./directory.ts";

it("resolves relative Git worktree metadata and rechecks whether the directory is usable", () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-workspace-details-"));
  try {
    const path = join(root, "worktree");
    const gitDir = join(root, "repo", ".git", "worktrees", "worktree");
    mkdirSync(path);
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(path, ".git"), "gitdir: ../repo/.git/worktrees/worktree\n");
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/topic\n");
    expect(readWorkspaceDetails(path)).toMatchObject({
      branch: "topic",
      primary: false,
      worktree: true,
      unavailable: null,
      git: { detached: false, headCommit: null },
    });
    const nonDirectory = join(path, "check.txt");
    writeFileSync(nonDirectory, "");
    expect(readWorkspaceDetails(nonDirectory).unavailable).toBeTruthy();
  } finally {
    rmSync(root, { recursive: true });
  }
});

it("re-probes previously unavailable directories once they exist and invalidates cache before saveWorkspace emits", () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-workspace-meta-cache-"));
  try {
    let now = 1_000;
    const cache = createWorkspaceMetadataCache(15_000, () => now, 1_500);
    const futurePath = join(root, "new-worktree");

    // Probed before creation -> cached as unavailable.
    expect(cache.read(futurePath).unavailable).toBeTruthy();

    // Directory is created on disk; after hotHitMs (still well within 15s ttlMs), cache MUST detect availability.
    mkdirSync(futurePath);
    now += 2_000;
    expect(cache.read(futurePath).unavailable).toBeNull();

    // Inside hotHitMs, Repo.saveWorkspace MUST invalidate stale unavailable metadata BEFORE emitting `workspace.upserted`.
    const secondPath = join(root, "hot-worktree");
    expect(cache.read(secondPath).unavailable).toBeTruthy();
    mkdirSync(secondPath);
    const db = openDb(join(root, "host.db"));
    try {
      const repo = new Repo(db, cache.read, undefined, cache.invalidate);
      const emitted: Array<{ id: string; unavailable: string | null }> = [];
      repo.subscribe((ev) => {
        if (ev.type === "workspace.upserted") {
          emitted.push({ id: ev.workspace.id, unavailable: ev.workspace.unavailable });
        }
      });
      repo.write(() => {
        repo.saveProject({ id: "p-1", name: "Demo", personal: false, createdAt: now });
        repo.saveWorkspace({
          id: "w-hot",
          projectId: "p-1",
          hostId: "h-1",
          name: "hot-worktree",
          path: secondPath,
          branch: null,
          primary: false,
          worktree: false,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: now,
        });
      });
      expect(emitted).toEqual([{ id: "w-hot", unavailable: null }]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});
