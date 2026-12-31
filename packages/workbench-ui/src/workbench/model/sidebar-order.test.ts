import type { Agent, Project, Workspace } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { indexAgents, orderWorkspacesAsFamilies, sortProjects, workspacesOf } from "../../model/tree.ts";
import { applySyncedPrefs, defaultPrefs, extractSyncedPrefs, sanitizeSidebarOrderPrefs } from "../../state/ui-store.ts";
import {
  hasCustomSidebarOrder,
  mergeSubsetOrder,
  moveIdInList,
  nudgeIdInList,
  nudgeWorkspaceFamily,
  promoteIdInOrder,
  reorderWorkspaceFamilies,
  resetSidebarOrder,
  resolveEffectiveDropSide,
  resolveWorkspaceDrop,
  workspaceMoveFlags,
} from "./sidebar-order.ts";

function makeProject(overrides: Partial<Project> & Pick<Project, "id" | "name">): Project {
  return {
    personal: false,
    createdAt: 100,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<Workspace> & Pick<Workspace, "id" | "name">): Workspace {
  return {
    projectId: "p-1",
    hostId: "h-1",
    path: `/tmp/${overrides.id}`,
    branch: null,
    primary: false,
    worktree: false,
    role: null,
    unavailable: null,
    archived: false,
    createdAt: 100,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> & Pick<Agent, "id" | "title">): Agent {
  return {
    workspaceId: "w-1",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "ask",
    state: "idle",
    parentId: null,
    forkOf: null,
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe("sidebar-order pure helpers", () => {
  it("derives move flags identical to the keyboard operation for mixed and orphaned worktrees", () => {
    let seed = 7231;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    for (let round = 0; round < 20; round++) {
      const families = Array.from({ length: random(45) }, (_, i) => ({
        ws: makeWorkspace({ id: String(i), name: String(i) }),
        isFamilyChild: random(3) === 1,
        parentWsId: random(5) === 0 ? null : String(random(i + 4)),
      }));
      const flags = workspaceMoveFlags(families);
      expect(flags.size).toBe(families.length);
      for (const { ws } of families) {
        expect(flags.get(ws.id)).toEqual({
          up: nudgeWorkspaceFamily(families, ws.id, "up") !== null,
          down: nudgeWorkspaceFamily(families, ws.id, "down") !== null,
        });
      }
    }
  });

  it("moves IDs cleanly and rejects no-op moves", () => {
    expect(moveIdInList(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(moveIdInList(["a", "b", "c"], "a", "c", "after")).toEqual(["b", "c", "a"]);
    expect(moveIdInList(["a", "b", "c"], "a", "b", "before")).toBeNull();
    expect(moveIdInList(["a", "b", "c"], "b", "a", "after")).toBeNull();
    expect(moveIdInList(["a", "b", "c"], "a", "a", "before")).toBeNull();
    expect(moveIdInList(["a", "b", "c"], "missing", "a", "before")).toBeNull();
  });

  it("flips adjacent no-op drop sides so 2-item and adjacent swaps feel immediate", () => {
    expect(resolveEffectiveDropSide(["a", "b"], "a", "b", "before")).toBe("after");
    expect(resolveEffectiveDropSide(["a", "b"], "b", "a", "after")).toBe("before");
    expect(resolveEffectiveDropSide(["a", "b", "c"], "a", "c", "before")).toBe("before");
    expect(resolveEffectiveDropSide(["a", "b", "c"], "a", "c", "after")).toBe("after");
    expect(resolveEffectiveDropSide(["a", "b", "c"], "a", "a", "before")).toBeNull();
  });

  it("nudges items up/down and respects list boundaries", () => {
    expect(nudgeIdInList(["a", "b", "c"], "b", "up")).toEqual(["b", "a", "c"]);
    expect(nudgeIdInList(["a", "b", "c"], "b", "down")).toEqual(["a", "c", "b"]);
    expect(nudgeIdInList(["a", "b", "c"], "a", "up")).toBeNull();
    expect(nudgeIdInList(["a", "b", "c"], "c", "down")).toBeNull();
  });

  it("merges reordered subsets while preserving hidden or remote-Host IDs", () => {
    expect(mergeSubsetOrder(["remote-1", "p1", "p2"], ["p1", "p2"], ["p2", "p1"])).toEqual(["remote-1", "p2", "p1"]);
    expect(mergeSubsetOrder(["a", "archived", "b"], ["a", "b"], ["b", "a"])).toEqual(["b", "archived", "a"]);
    expect(mergeSubsetOrder(undefined, ["a", "b"], ["b", "a"])).toEqual(["b", "a"]);
    expect(mergeSubsetOrder(["a", "b"], ["new", "a", "b"], ["a", "new", "b"])).toEqual(["a", "new", "b"]);
  });

  it("promotes a pinned ID only when a custom list already exists", () => {
    expect(promoteIdInOrder(undefined, "a")).toBeUndefined();
    expect(promoteIdInOrder([], "a")).toBeUndefined();
    expect(promoteIdInOrder(["b", "a", "c"], "a")).toEqual(["a", "b", "c"]);
  });

  it("reorders Worktree Families atomically and restricts worktree children to their own family", () => {
    const repoGit = {
      gitCommonDir: "/repo/.git",
      repoKey: "0123456789abcdef",
      primaryPath: "/repo",
      headCommit: "abc",
      detached: false,
    };
    const primary = makeWorkspace({ id: "w-main", name: "Main", primary: true, git: repoGit });
    const wt1 = makeWorkspace({ id: "w-wt1", name: "WT 1", worktree: true, git: repoGit });
    const wt2 = makeWorkspace({ id: "w-wt2", name: "WT 2", worktree: true, git: repoGit });
    const other = makeWorkspace({ id: "w-docs", name: "Docs" });
    const entries = orderWorkspacesAsFamilies([primary, wt1, wt2, other]);

    // Dropping standalone workspace after primary anchors visually at last child wt2 and moves whole block cleanly
    const dropAfterFamily = resolveWorkspaceDrop(entries, "w-docs", "w-main", "before");
    expect(dropAfterFamily).toEqual({
      targetId: "w-main",
      side: "before",
      visualAnchorId: "w-main",
      visualSide: "before",
    });
    expect(reorderWorkspaceFamilies(entries, "w-docs", "w-main", "before")).toEqual([
      "w-docs",
      "w-main",
      "w-wt1",
      "w-wt2",
    ]);

    // Dragging primary repo downward over standalone workspace moves primary + wt1 + wt2 together
    const moveFamilyDown = resolveWorkspaceDrop(entries, "w-main", "w-docs", "before");
    expect(moveFamilyDown?.side).toBe("after");
    expect(reorderWorkspaceFamilies(entries, "w-main", "w-docs", "after")).toEqual([
      "w-docs",
      "w-main",
      "w-wt1",
      "w-wt2",
    ]);

    // Reordering sibling worktree children stays inside the family
    expect(resolveWorkspaceDrop(entries, "w-wt2", "w-wt1", "after")).toEqual({
      targetId: "w-wt1",
      side: "before",
      visualAnchorId: "w-wt1",
      visualSide: "before",
    });
    expect(reorderWorkspaceFamilies(entries, "w-wt2", "w-wt1", "before")).toEqual([
      "w-main",
      "w-wt2",
      "w-wt1",
      "w-docs",
    ]);

    // Worktree child cannot drop onto another workspace or its own primary
    expect(resolveWorkspaceDrop(entries, "w-wt1", "w-docs", "before")).toBeNull();
    expect(resolveWorkspaceDrop(entries, "w-wt1", "w-main", "before")).toBeNull();
    expect(resolveWorkspaceDrop(entries, "w-main", "w-wt1", "after")).toBeNull();

    // Keyboard nudge works at both family and child levels
    expect(nudgeWorkspaceFamily(entries, "w-main", "down")).toEqual(["w-docs", "w-main", "w-wt1", "w-wt2"]);
    expect(nudgeWorkspaceFamily(entries, "w-wt1", "down")).toEqual(["w-main", "w-wt2", "w-wt1", "w-docs"]);
    expect(nudgeWorkspaceFamily(entries, "w-wt1", "up")).toBeNull();
  });
});

describe("tree custom order integration & preference sync", () => {
  it("sorts Projects and Workspaces with custom order while placing newly created entities predictably", () => {
    const pPersonal = makeProject({ id: "p-personal", name: "Personal", personal: true, createdAt: 1 });
    const pA = makeProject({ id: "p-a", name: "Alpha", createdAt: 10 });
    const pB = makeProject({ id: "p-b", name: "Beta", createdAt: 20 });
    const pNew = makeProject({ id: "p-new", name: "Gamma", createdAt: 30 });

    expect(sortProjects([pB, pA, pPersonal]).map((p) => p.id)).toEqual(["p-personal", "p-a", "p-b"]);
    expect(sortProjects([pPersonal, pA, pB, pNew], ["p-b", "p-personal", "p-a"]).map((p) => p.id)).toEqual([
      "p-b",
      "p-personal",
      "p-a",
      "p-new",
    ]);

    const w1 = makeWorkspace({ id: "w1", name: "One" });
    const w2 = makeWorkspace({ id: "w2", name: "Two" });
    const w3 = makeWorkspace({ id: "w3", name: "Three" });
    expect(workspacesOf("p-1", [w1, w2, w3], ["w2", "w1"]).map((w) => w.id)).toEqual(["w2", "w1", "w3"]);
  });

  it("sorts Agents in manual mode by container while keeping pinned first, new roots at top of unpinned, and new subagents appended", () => {
    const aPinned = makeAgent({ id: "a-pin", title: "Pinned", pinned: true, createdAt: 50, updatedAt: 50 });
    const a1 = makeAgent({ id: "a1", title: "One", createdAt: 100, updatedAt: 300 });
    const a2 = makeAgent({ id: "a2", title: "Two", createdAt: 200, updatedAt: 200 });
    const a3 = makeAgent({ id: "a3", title: "Three", createdAt: 300, updatedAt: 100 });
    const aNew = makeAgent({ id: "a-new", title: "Brand New", createdAt: 400, updatedAt: 400 });
    const c1 = makeAgent({ id: "c1", title: "Child 1", parentId: "a1", createdAt: 100, updatedAt: 300 });
    const c2 = makeAgent({ id: "c2", title: "Child 2", parentId: "a1", createdAt: 200, updatedAt: 100 });
    const cNew = makeAgent({ id: "c-new", title: "Child 3", parentId: "a1", createdAt: 300, updatedAt: 300 });

    const manualOrders = {
      "w:w-1": ["a-pin", "a3", "a1", "a2"],
      "a:a1": ["c2", "c1"],
    };

    // Default created sort: pinned first, newest roots first, chronological dispatch order (ASC) for subagents
    const createdIdx = indexAgents([aPinned, a1, a2, a3, aNew, c2, c1, cNew], "created");
    expect(createdIdx.roots.get("w-1")?.map((a) => a.id)).toEqual(["a-pin", "a-new", "a3", "a2", "a1"]);
    expect(createdIdx.kids.get("a1")?.map((a) => a.id)).toEqual(["c1", "c2", "c-new"]);

    // Manual sort: pinned stays above brand-new unpinned roots; newly spawned subagents append after manually ordered siblings
    const idx = indexAgents([aPinned, a1, a2, a3, aNew, c1, c2, cNew], "manual", manualOrders);
    expect(idx.roots.get("w-1")?.map((a) => a.id)).toEqual(["a-pin", "a-new", "a3", "a1", "a2"]);
    expect(idx.kids.get("a1")?.map((a) => a.id)).toEqual(["c2", "c1", "c-new"]);

    // Switching back to recent ignores manual order cleanly
    const recent = indexAgents([a1, a2, a3, aNew], "recent", manualOrders);
    expect(recent.roots.get("w-1")?.map((a) => a.id)).toEqual(["a-new", "a1", "a2", "a3"]);
  });

  it("keeps subagent ranks separate across views, resets and Host preference sync", () => {
    const parentId = "other~parent";
    const children = ["other~first", "other~second"];
    const agents = [
      makeAgent({ id: parentId, title: "Parent" }),
      ...children.map((id) => makeAgent({ id, title: id, parentId })),
    ];
    const reversed = [...children].reverse();
    const order = {
      projects: [],
      workspaces: {},
      agents: { [`a:${parentId}`]: children, [`t:${parentId}`]: reversed },
    };
    const scope = { hostPrefix: "other" };
    const doc = extractSyncedPrefs({ ...defaultPrefs(), sidebarOrder: order }, 5000, scope);
    const restored = applySyncedPrefs(defaultPrefs(), doc, scope).sidebarOrder;
    expect(restored).toEqual(order);
    for (const view of ["threads", "worktrees"] as const) {
      const idx = indexAgents(agents, "manual", restored.agents, undefined, undefined, undefined, view);
      expect(idx.kids.get(parentId)?.map((a) => a.id)).toEqual(view === "threads" ? reversed : children);
      const reset = resetSidebarOrder(restored, view);
      expect(hasCustomSidebarOrder(reset, view)).toBe(false);
      expect(hasCustomSidebarOrder(reset, view === "threads" ? "worktrees" : "threads")).toBe(true);
    }
  });

  it("sanitizes and syncs sidebarOrder through portable Host preferences", () => {
    const sanitized = sanitizeSidebarOrderPrefs({
      projects: ["p2", "", "p1", "p2", 42],
      workspaces: { "p-1": ["w2", "w1", "w2"], empty: [] },
      agents: { "w:w1": ["a3", "a1"] },
    });
    expect(sanitized).toEqual({
      projects: ["p2", "p1"],
      workspaces: { "p-1": ["w2", "w1"] },
      agents: { "w:w1": ["a3", "a1"] },
    });

    const source = { ...defaultPrefs(), sidebarOrder: sanitized };
    const doc = extractSyncedPrefs(source, 5000);
    const merged = applySyncedPrefs(defaultPrefs(), doc);
    expect(merged.sidebarOrder).toEqual(sanitized);
  });

  it("builds recursive multi-level worktree forests, resolves lineage chains, and reorders subtrees without splitting descendants", async () => {
    const { buildWorktreeForest, findWorktreeParent, worktreeLineageChain } = await import("../../model/tree.ts");
    const repoGit = {
      repoKey: "rk-stack",
      gitCommonDir: "/repo/.git",
      primaryPath: "/repo",
      headCommit: "abc",
      detached: false,
    };
    const main = makeWorkspace({
      id: "w-main",
      name: "Main",
      primary: true,
      worktree: false,
      branch: "main",
      git: repoGit,
    });
    const wtA = makeWorkspace({
      id: "w-a",
      name: "Auth",
      worktree: true,
      originWorkspaceId: "w-main",
      branch: "feat/auth",
      git: repoGit,
    });
    const wtA1 = makeWorkspace({
      id: "w-a1",
      name: "Auth OAuth",
      worktree: true,
      originWorkspaceId: "w-a",
      branch: "feat/auth-oauth",
      git: repoGit,
    });
    const wtB = makeWorkspace({
      id: "w-b",
      name: "Billing",
      worktree: true,
      originWorkspaceId: "w-main",
      branch: "feat/billing",
      git: repoGit,
    });

    const forest = buildWorktreeForest([main, wtA, wtB, wtA1]);
    expect(forest.map((n) => [n.ws.id, n.depth, n.parentWsId, n.parentBranch])).toEqual([
      ["w-main", 0, null, null],
      ["w-a", 1, "w-main", "main"],
      ["w-a1", 2, "w-a", "feat/auth"],
      ["w-b", 1, "w-main", "main"],
    ]);
    expect(findWorktreeParent(wtA1, [main, wtA, wtB, wtA1])?.id).toBe("w-a");
    expect(worktreeLineageChain(wtA1, [main, wtA, wtB, wtA1]).map((w) => w.id)).toEqual(["w-main", "w-a", "w-a1"]);

    // Dragging wtB before wtA keeps wtA's child subtree (wtA1) attached to wtA!
    const drop = resolveWorkspaceDrop(forest, "w-b", "w-a", "before");
    expect(drop).toMatchObject({ targetId: "w-a", side: "before" });
    const reordered = reorderWorkspaceFamilies(forest, "w-b", "w-a", "before");
    expect(reordered).toEqual(["w-main", "w-b", "w-a", "w-a1"]);

    // Nudging wtA down moves wtA + wtA1 together below wtB!
    const nudged = nudgeWorkspaceFamily(forest, "w-a", "down");
    expect(nudged).toEqual(["w-main", "w-b", "w-a", "w-a1"]);
  });
});
