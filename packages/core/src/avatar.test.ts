import { describe, expect, it } from "vitest";
import {
  Command,
  deriveMonogram,
  deterministicTone,
  EntityAvatar,
  isValidGitHubOwner,
  normalizeMonogramInput,
  parseGitConfigGitHub,
  parseGitHubUrlOrRef,
  resolveProjectGitHub,
  suggestMonograms,
} from "./index.ts";

describe("avatar contracts and GitHub / monogram parsers", () => {
  it("parses HTTPS, SSH, git://, shorthand, and org GitHub references", () => {
    expect(parseGitHubUrlOrRef("https://github.com/vercel/next.js.git")).toEqual({
      owner: "vercel",
      repo: "next.js",
      host: "github.com",
    });
    expect(parseGitHubUrlOrRef("git@github.com:anthropics/claude-code.git")).toEqual({
      owner: "anthropics",
      repo: "claude-code",
      host: "github.com",
    });
    expect(parseGitHubUrlOrRef("ssh://git@github.com/openai/codex.git")).toEqual({
      owner: "openai",
      repo: "codex",
      host: "github.com",
    });
    expect(parseGitHubUrlOrRef("github.com/ramulus/ramulus")).toEqual({
      owner: "ramulus",
      repo: "ramulus",
      host: "github.com",
    });
    expect(parseGitHubUrlOrRef("https://github.com/orgs/google-gemini/repositories")).toEqual({
      owner: "google-gemini",
      repo: null,
      host: "github.com",
    });
    expect(parseGitHubUrlOrRef("@vercel")).toEqual({
      owner: "vercel",
      repo: null,
      host: "github.com",
    });
    expect(parseGitHubUrlOrRef("gitlab.com/acme/repo")).toBeNull();
    expect(parseGitHubUrlOrRef("https://gitlab.com/acme/repo")).toBeNull();
    expect(parseGitHubUrlOrRef("https://github.com/settings/profile")).toBeNull();
    expect(parseGitHubUrlOrRef("plain-group-key", { requireRepoOrHost: true })).toBeNull();
    expect(parseGitHubUrlOrRef("ramulus/workbench", { requireRepoOrHost: true })).toEqual({
      owner: "ramulus",
      repo: "workbench",
      host: "github.com",
    });
  });

  it("extracts GitHub owner/repo from .git/config preferring origin then upstream", () => {
    const config = `
[core]
  repositoryformatversion = 0
[remote "fork"]
  url = git@github.com:my-user/ramulus.git
[remote "upstream"]
  url = https://github.com/upstream-org/ramulus.git
[remote "origin"]
  url = git@github.com:ramulus-ai/ramulus.git
`;
    expect(parseGitConfigGitHub(config)).toEqual({
      owner: "ramulus-ai",
      repo: "ramulus",
      host: "github.com",
    });

    const upstreamOnly = `
[remote "origin"]
  url = https://gitlab.internal.example/team/repo.git
[remote "upstream"]
  url = https://github.com/ramulus-ai/core.git
`;
    expect(parseGitConfigGitHub(upstreamOnly)).toEqual({
      owner: "ramulus-ai",
      repo: "core",
      host: "github.com",
    });
  });

  it("resolves project GitHub repo from primary workspace or groupKey", () => {
    const workspaces = [
      {
        projectId: "p1",
        archived: false,
        primary: false,
        git: { github: { owner: "secondary-org", repo: "app", host: "github.com" } },
      },
      {
        projectId: "p1",
        archived: false,
        primary: true,
        git: { github: { owner: "primary-org", repo: "app", host: "github.com" } },
      },
    ];
    expect(resolveProjectGitHub({ id: "p1", groupKey: null }, workspaces)).toEqual({
      owner: "primary-org",
      repo: "app",
      host: "github.com",
    });
    expect(resolveProjectGitHub({ id: "p2", groupKey: "github.com/ramulus/ramulus" }, workspaces)).toEqual({
      owner: "ramulus",
      repo: "ramulus",
      host: "github.com",
    });
    expect(resolveProjectGitHub({ id: "p3", groupKey: "internal-billing" }, workspaces)).toBeNull();
  });

  it("derives crisp 1-2 character monograms for Latin, camelCase, Git branches, and CJK", () => {
    expect(deriveMonogram("Ramulus")).toBe("RA");
    expect(deriveMonogram("Ramulus Workbench")).toBe("RW");
    expect(deriveMonogram("my-awesome-app")).toBe("MA");
    expect(deriveMonogram("camelCaseService")).toBe("CC");
    expect(deriveMonogram("feat/skill-cli", { isBranch: true })).toBe("SC");
    expect(deriveMonogram("fix/avatar-picker")).toBe("AP");
    expect(deriveMonogram("长文写作")).toBe("长文");
    expect(deriveMonogram("播客整理")).toBe("播客");
    expect(deriveMonogram("")).toBe("··");
    expect(normalizeMonogramInput("  ab cd  ")).toBe("AB");
    expect(normalizeMonogramInput("前端工程")).toBe("前端");
    expect(suggestMonograms("feat/skill-cli", { isBranch: true })).toContain("SC");
  });

  it("validates EntityAvatar variants and setAvatar commands safely", () => {
    expect(isValidGitHubOwner("vercel")).toBe(true);
    expect(isValidGitHubOwner("../evil")).toBe(false);
    expect(isValidGitHubOwner("settings")).toBe(false);

    expect(EntityAvatar.safeParse({ kind: "auto" }).success).toBe(true);
    expect(EntityAvatar.safeParse({ kind: "github", owner: "vercel", repo: "next.js" }).success).toBe(true);
    expect(EntityAvatar.safeParse({ kind: "monogram", text: "RM", tone: "jade" }).success).toBe(true);
    expect(EntityAvatar.safeParse({ kind: "icon", icon: "branch", tone: "amber" }).success).toBe(true);
    expect(EntityAvatar.safeParse({ kind: "emoji", emoji: "🚀", tone: "iris" }).success).toBe(true);
    expect(EntityAvatar.safeParse({ kind: "image", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }).success).toBe(true);
    expect(EntityAvatar.safeParse({ kind: "image", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" }).success).toBe(
      false,
    );

    expect(
      Command.safeParse({
        type: "project.setAvatar",
        commandId: "cmd-avatar-01",
        projectId: "p-1",
        avatar: { kind: "monogram", text: "RM", tone: "jade" },
      }).success,
    ).toBe(true);
    expect(
      Command.safeParse({
        type: "workspace.setAvatar",
        commandId: "cmd-avatar-02",
        workspaceId: "w-1",
        avatar: null,
      }).success,
    ).toBe(true);

    expect(deterministicTone("ramulus")).toBe(deterministicTone("ramulus"));
    expect(deterministicTone("next-platform")).not.toBe("ink");
  });
});
