import { describe, expect, it } from "vitest";
import { canonicalizeNodeExecutable, isVersionedNodePath, stableNodeSymlinkCandidates } from "./node-path.ts";

describe("node-path canonicalization", () => {
  it("detects versioned Node installation paths across common managers and platforms", () => {
    const versioned = [
      "/opt/homebrew/Cellar/node/24.1.0/bin/node",
      "/opt/homebrew/Cellar/node@22/22.14.0/bin/node",
      "/usr/local/Cellar/node/23.11.0/bin/node",
      "/home/linuxbrew/.linuxbrew/Cellar/node/24.1.0/bin/node",
      "/Users/alice/Library/pnpm/nodejs/24.21.0/bin/node",
      "/home/alice/.local/share/pnpm/nodejs/24.21.0/bin/node",
      "C:\\Users\\alice\\AppData\\Local\\pnpm\\nodejs\\24.21.0\\node.exe",
      "/Users/alice/.nvm/versions/node/v22.14.0/bin/node",
      "C:\\Users\\alice\\AppData\\Roaming\\nvm\\v22.14.0\\node.exe",
      "/Users/alice/.local/share/fnm/node-versions/v22.14.0/installation/bin/node",
      "/Users/alice/.local/share/mise/installs/node/22.14.0/bin/node",
      "/Users/alice/.asdf/installs/nodejs/22.14.0/bin/node",
      "/Users/alice/.nodenv/versions/22.14.0/bin/node",
      "/Users/alice/.volta/tools/image/node/22.14.0/bin/node",
      "C:\\Users\\alice\\scoop\\apps\\nodejs\\22.14.0\\node.exe",
      "/nix/store/abc123-nodejs-22.14.0/bin/node",
    ];
    for (const p of versioned) {
      expect(isVersionedNodePath(p), p).toBe(true);
    }

    const stable = [
      "/opt/homebrew/bin/node",
      "/opt/homebrew/opt/node/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
      "/Users/alice/Library/pnpm/node",
      "/Users/alice/.volta/bin/node",
      "/Users/alice/.local/share/mise/shims/node",
      "/Users/alice/.asdf/shims/node",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Users\\alice\\scoop\\apps\\nodejs\\current\\node.exe",
      "node",
    ];
    for (const p of stable) {
      expect(isVersionedNodePath(p), p).toBe(false);
    }
  });

  it("maps versioned Node paths to deterministic stable symlink candidates", () => {
    expect(stableNodeSymlinkCandidates("/opt/homebrew/Cellar/node/24.1.0/bin/node")).toEqual([
      "/opt/homebrew/bin/node",
      "/opt/homebrew/opt/node/bin/node",
    ]);
    expect(stableNodeSymlinkCandidates("/opt/homebrew/Cellar/node@22/22.14.0/bin/node")).toEqual([
      "/opt/homebrew/opt/node@22/bin/node",
      "/opt/homebrew/bin/node",
    ]);
    expect(stableNodeSymlinkCandidates("/Users/alice/Library/pnpm/nodejs/24.21.0/bin/node")).toEqual([
      "/Users/alice/Library/pnpm/node",
    ]);
    expect(stableNodeSymlinkCandidates("C:\\Users\\alice\\scoop\\apps\\nodejs\\22.14.0\\node.exe")).toEqual([
      "C:\\Users\\alice\\scoop\\apps\\nodejs\\current\\node.exe",
    ]);
  });

  it("canonicalizes to the stable symlink when executable and preserves rawPath otherwise", () => {
    expect(
      canonicalizeNodeExecutable("/opt/homebrew/Cellar/node/24.1.0/bin/node", {
        platform: "darwin",
        isExecutable: (p) => p === "/opt/homebrew/bin/node",
      }),
    ).toBe("/opt/homebrew/bin/node");

    expect(
      canonicalizeNodeExecutable("/opt/homebrew/Cellar/node/24.1.0/bin/node", {
        platform: "darwin",
        isExecutable: () => false,
      }),
    ).toBe("/opt/homebrew/Cellar/node/24.1.0/bin/node");

    expect(
      canonicalizeNodeExecutable("/usr/local/bin/node", {
        platform: "darwin",
        isExecutable: () => true,
      }),
    ).toBe("/usr/local/bin/node");
  });
});
