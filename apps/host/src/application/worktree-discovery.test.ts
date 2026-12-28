import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS, type Workspace } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { resolveWorkspaceDirectory } from "../workspace/directory.ts";
import type { CommandStore } from "./ports.ts";
import { WorktreeDiscoveryService } from "./worktree-discovery.ts";

vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, realpathSync: vi.fn(fs.realpathSync) };
});

function workspace(id: string, projectId: string, path: string): Workspace {
  return {
    id,
    name: id,
    hostId: "host",
    projectId,
    path,
    archived: false,
    role: null,
    unavailable: null,
    createdAt: 0,
    branch: null,
    primary: false,
    worktree: false,
  };
}

function discovery(workspaces: Workspace[], paths: string[] = []) {
  const saveWorkspace = vi.fn();
  const repo = {
    projects: () => [...new Set(workspaces.map((ws) => ws.projectId))].map((id) => ({ id, personal: false })),
    workspaces: () => workspaces,
    worktreeDiscoverySettings: () => DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
    workspaceByPath: () => null,
    write: (fn: () => void) => fn(),
    saveWorkspace,
  } as unknown as CommandStore;
  const readWorktreesFast = vi.fn(() => ({
    entries: paths.map((path) => ({
      path,
      branch: "topic",
      primary: false,
      headCommit: null,
      detached: false,
      locked: false,
      updatedAt: null,
    })),
    registeredPaths: null,
    prunableCount: 0,
    initializingCount: 0,
    dirFingerprint: null,
  }));
  const service = new WorktreeDiscoveryService({
    repo,
    hostId: "host",
    resolveWorkspaceDirectory,
    canAutoArchive: () => false,
    scanner: { readWorktreesFast, readWorktreesDirFingerprint: () => null },
  });
  return { service, readWorktreesFast, saveWorkspace };
}

it.each([1, 10, 25])("normalizes 400 registrations once across %i projects per scan", (count) => {
  const workspaces = Array.from({ length: 400 }, (_, index) =>
    workspace(String(index), String(index % count), join(tmpdir(), `missing-workspace-${index}`)),
  );
  const { service } = discovery(workspaces);
  vi.mocked(realpathSync).mockClear();
  expect(service.scanAll({ refresh: true }).projects).toHaveLength(count);
  expect(realpathSync).toHaveBeenCalledTimes(400);
  service.scanAll();
  expect(realpathSync).toHaveBeenCalledTimes(800);
});

it("reserves archived aliases and unavailable paths and adopts a shared candidate only once", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ramulus-discovery-index-")));
  try {
    const archived = join(root, "archived");
    const alias = join(root, "alias");
    const offline = join(root, "offline");
    const fresh = join(root, "new");
    mkdirSync(archived);
    symlinkSync(archived, alias, "junction");
    mkdirSync(fresh);
    const git = {
      gitCommonDir: join(root, ".git"),
      repoKey: "0123456789abcdef",
      primaryPath: root,
      headCommit: null,
      detached: false,
    };
    const { service, saveWorkspace, readWorktreesFast } = discovery(
      [
        { ...workspace("a", "A", root), git, primary: true },
        { ...workspace("b", "B", join(root, "sibling")), git, worktree: true },
        { ...workspace("old", "C", alias), archived: true },
        { ...workspace("offline", "C", offline), unavailable: "offline" },
      ],
      [archived, offline, fresh],
    );
    const snapshot = service.scanAll({ projectIds: ["A", "B"], refresh: true, runAutoAdopt: true });
    expect(readWorktreesFast).toHaveBeenCalledTimes(1);
    expect(snapshot.projects.map((project) => project.autoAdoptedCount)).toEqual([1, 0]);
    expect(snapshot.projects.flatMap((project) => project.candidates)).toEqual([]);
    expect(saveWorkspace).toHaveBeenCalledTimes(1);
    expect(saveWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "A", path: fresh, originWorkspaceId: "a" }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
