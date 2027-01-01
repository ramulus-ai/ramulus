import { defaultWorktreeBaseRef } from "@ramulus/core";
import { describe, expect, it } from "vitest";

describe("defaultWorktreeBaseRef", () => {
  it("prefers the origin-tracking default branch", () => {
    expect(
      defaultWorktreeBaseRef(
        {
          defaultBranch: "main",
          local: [
            {
              name: "main",
              current: false,
              isRemote: false,
              upstream: null,
              ahead: null,
              behind: null,
              worktreePath: null,
            },
          ],
          remote: [
            {
              name: "origin/main",
              current: false,
              isRemote: true,
              upstream: null,
              ahead: null,
              behind: null,
              worktreePath: null,
            },
          ],
        },
        "feat/current",
      ),
    ).toBe("origin/main");
  });

  it("falls back to the local default branch when origin is unavailable", () => {
    expect(
      defaultWorktreeBaseRef(
        {
          defaultBranch: "develop",
          local: [
            {
              name: "develop",
              current: false,
              isRemote: false,
              upstream: null,
              ahead: null,
              behind: null,
              worktreePath: null,
            },
          ],
          remote: [],
        },
        "feat/current",
      ),
    ).toBe("develop");
  });

  it("uses the current branch only after a successful read finds no default", () => {
    const empty = { defaultBranch: null, local: [], remote: [] };
    expect(defaultWorktreeBaseRef(empty, "feat/current")).toBe("feat/current");
    expect(defaultWorktreeBaseRef(empty, null)).toBe("HEAD");
  });
});
