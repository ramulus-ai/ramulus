import { expect, it } from "vitest";
import { additionalSparsePaths, GitBranchListResult, shouldRefreshWorktreeBase } from "./worktree.ts";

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
