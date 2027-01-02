import { expect, it } from "vitest";
import {
  additionalSparsePaths,
  GitBranchListResult,
  shouldRefreshWorktreeBase,
  WorktreeOperation,
} from "./worktree.ts";

it("round-trips the checkout base and accepts interrupted creation records from older Hosts", () => {
  const legacy = {
    id: "wtop-old",
    commandId: "c-create",
    kind: "create",
    repoKey: "repo",
    gitCommonDir: null,
    sourceWorkspaceId: "w-source",
    targetPath: "feature",
    branch: "feature",
    status: "unknown",
    workspaceId: null,
    projectId: null,
    error: null,
    createdAt: 1,
    updatedAt: 2,
  };
  expect(WorktreeOperation.parse(legacy)).toEqual(legacy);
  const current = { ...legacy, baseRef: "origin/main", sparseCheckout: { mode: "full", paths: [] } };
  expect(WorktreeOperation.parse(current)).toEqual(current);
});

it("refreshes only a literal origin branch, preserving local names and restored selections", () => {
  const branches = GitBranchListResult.parse({
    current: "topic",
    defaultBranch: "stable/v1",
    local: [{ name: "origin/local" }],
    remote: [{ name: "origin/stable/v1" }, { name: "origin/HEAD" }],
  });
  expect(shouldRefreshWorktreeBase("origin/stable/v1", branches)).toBe(true);
  expect(shouldRefreshWorktreeBase("origin/local", branches)).toBe(false);
  expect(shouldRefreshWorktreeBase("origin/local", undefined, "origin/local")).toBe(false);
  expect(shouldRefreshWorktreeBase("origin/stable/v1", undefined, "topic")).toBe(true);
  for (const ref of ["origin/HEAD", "main", "origin/stable/v1~2", "origin/main^", "origin/main@{1}"]) {
    expect(shouldRefreshWorktreeBase(ref, branches)).toBe(false);
    expect(shouldRefreshWorktreeBase(ref, null)).toBe(false);
  }
});

it("previews only new cone roots regardless of order, duplicates or sibling prefixes", () => {
  expect(
    additionalSparsePaths(
      ["apps/web", "packages"],
      ["apps/web/widgets", "packages/ui", "apps/web-old", "tests/e2e", "tests", "tests", "lib/语言, data"],
    ),
  ).toEqual(["apps/web-old", "tests", "lib/语言, data"]);
  expect(additionalSparsePaths(["apps/web"], ["apps", "apps/web", "apps/api"])).toEqual(["apps"]);
  expect(additionalSparsePaths(["apps"], ["apps/web", "apps"])).toEqual([]);
});
