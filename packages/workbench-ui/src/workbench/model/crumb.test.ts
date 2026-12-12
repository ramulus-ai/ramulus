import type { Project, Workspace } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { resolveWorkbenchCrumb, sameCrumbName } from "./crumb.ts";

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "p-1",
    name: "ramulus",
    personal: false,
    groupKey: "github.com/ramulus/ramulus",
    avatar: null,
    createdAt: 1,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "w-1",
    projectId: "p-1",
    hostId: "local",
    name: "ramulus",
    path: "/Users/dev/ramulus",
    branch: "main",
    role: null,
    primary: true,
    worktree: false,
    archived: false,
    unavailable: null,
    originWorkspaceId: null,
    baseRef: null,
    avatar: null,
    git: {
      repoKey: "repo-1",
      gitCommonDir: "/Users/dev/ramulus/.git",
      primaryPath: "/Users/dev/ramulus",
      headCommit: "abcdef1",
      detached: false,
      github: { owner: "ramulus", repo: "ramulus", host: "github.com" },
    },
    createdAt: 1,
    ...overrides,
  };
}

describe("sameCrumbName", () => {
  it("matches case-insensitively with trimmed whitespace", () => {
    expect(sameCrumbName("ramulus", "  Ramulus  ")).toBe(true);
    expect(sameCrumbName("ramulus", "ramulus-wt")).toBe(false);
    expect(sameCrumbName("", "")).toBe(false);
    expect(sameCrumbName(null, undefined)).toBe(false);
  });
});

describe("resolveWorkbenchCrumb", () => {
  it("collapses Project and Workspace when their names match (e.g. ramulus / ramulus)", () => {
    const project = makeProject({ name: "ramulus" });
    const ws = makeWorkspace({ name: "ramulus", branch: "main" });
    expect(resolveWorkbenchCrumb(project, ws, [ws])).toEqual({
      showProject: false,
      duplicateWorkspaceAvatar: false,
      preferProjectAvatarWhenCollapsed: false,
      showBranchPill: true,
      foldBranchIntoWorkspace: false,
    });
  });

  it("prefers an explicit Project custom avatar when collapsed and Workspace has none", () => {
    const project = makeProject({
      name: "ramulus",
      avatar: { kind: "emoji", emoji: "🌿", tone: "jade" },
    });
    const ws = makeWorkspace({ name: "ramulus", avatar: null });
    expect(resolveWorkbenchCrumb(project, ws, [ws]).preferProjectAvatarWhenCollapsed).toBe(true);

    const wsWithCustom = makeWorkspace({
      name: "ramulus",
      avatar: { kind: "icon", icon: "code", tone: "slate" },
    });
    expect(resolveWorkbenchCrumb(project, wsWithCustom, [wsWithCustom]).preferProjectAvatarWhenCollapsed).toBe(false);
  });

  it("marks Workspace avatar as duplicate when Project and Workspace have different names but resolve to the same GitHub owner", () => {
    const project = makeProject({ name: "Ramulus" });
    const ws = makeWorkspace({ name: "主检出", branch: "main" });
    expect(resolveWorkbenchCrumb(project, ws, [ws])).toEqual({
      showProject: true,
      duplicateWorkspaceAvatar: true,
      preferProjectAvatarWhenCollapsed: false,
      showBranchPill: true,
      foldBranchIntoWorkspace: false,
    });
  });

  it("keeps both avatars when Workspace has a distinct custom or system avatar", () => {
    const personal = makeProject({ id: "p-personal", name: "Personal", personal: true, groupKey: null });
    const home = makeWorkspace({
      id: "w-home",
      projectId: "p-personal",
      name: "个人空间",
      role: "home",
      branch: null,
      git: null,
    });
    expect(resolveWorkbenchCrumb(personal, home, [home])).toEqual({
      showProject: true,
      duplicateWorkspaceAvatar: false,
      preferProjectAvatarWhenCollapsed: false,
      showBranchPill: false,
      foldBranchIntoWorkspace: false,
    });

    const project = makeProject({ name: "Ramulus" });
    const customWs = makeWorkspace({
      name: "Docs",
      avatar: { kind: "emoji", emoji: "📚", tone: "amber" },
    });
    expect(resolveWorkbenchCrumb(project, customWs, [customWs]).duplicateWorkspaceAvatar).toBe(false);
  });

  it("folds branch into the Workspace segment when a Worktree is named after its branch", () => {
    const project = makeProject({ name: "ramulus" });
    const wt = makeWorkspace({
      id: "w-wt",
      name: "feat/sidebar-hover",
      branch: "feat/sidebar-hover",
      worktree: true,
      primary: false,
    });
    expect(resolveWorkbenchCrumb(project, wt, [wt])).toEqual({
      showProject: true,
      duplicateWorkspaceAvatar: true,
      preferProjectAvatarWhenCollapsed: false,
      showBranchPill: false,
      foldBranchIntoWorkspace: true,
    });
  });

  it("handles missing Project cleanly without requesting a Project segment", () => {
    const ws = makeWorkspace({ projectId: "missing", name: "scratch", branch: "dev", git: null });
    expect(resolveWorkbenchCrumb(undefined, ws, [ws])).toEqual({
      showProject: false,
      duplicateWorkspaceAvatar: false,
      preferProjectAvatarWhenCollapsed: false,
      showBranchPill: true,
      foldBranchIntoWorkspace: false,
    });
  });
});
