import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packageClosure } from "./sparse-packages.ts";
import { discoverWorktreeBootstrap, normalizeSparseCheckoutPaths } from "./worktree.ts";
import { dependencyRecipe } from "./worktree-dependencies.ts";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("discoverWorktreeBootstrap", () => {
  it("uses a cache-friendly pnpm command for lockfile workspaces", () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-worktree-bootstrap-"));
    roots.push(root);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");

    expect(discoverWorktreeBootstrap(root, null, null)).toMatchObject({
      source: "heuristic",
      setupCommand: "pnpm install --frozen-lockfile --prefer-offline --optimistic-repeat-install",
      trusted: false,
      autoRun: false,
    });
  });

  it("keeps an explicit repository setup command unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-worktree-bootstrap-"));
    roots.push(root);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    mkdirSync(join(root, ".ramulus"));
    writeFileSync(
      join(root, ".ramulus", "worktree.json"),
      JSON.stringify({ setup: "pnpm install --frozen-lockfile" }),
      "utf8",
    );

    expect(discoverWorktreeBootstrap(root, null, null)).toMatchObject({
      source: "repo_config",
      setupCommand: "pnpm install --frozen-lockfile",
    });
  });
});

describe("pnpm Worktree dependencies", () => {
  const blobs = new Map([
    ["pnpm-workspace.yaml", "config"],
    ["pnpm-lock.yaml", "lock"],
  ]);
  it("keeps resolved directories distinct, without treating extra source paths as install filters", () => {
    expect(dependencyRecipe(["apps/api", "apps/web"], "pnpm@10.28.1", blobs)).toEqual({
      manager: "pnpm",
      lockfileBlob: "lock",
      command:
        'pnpm --filter "{apps/api}..." --filter "{apps/web}..." --fail-if-no-match install --frozen-lockfile --prefer-offline',
    });
    expect(dependencyRecipe(["apps/web"], "yarn@4.1.0", blobs)).toBeNull();
    expect(dependencyRecipe(["apps/web"], undefined, new Map())).toBeNull();
    expect(dependencyRecipe(["apps/web"], undefined, new Map([["pnpm-lock.yaml", "lock"]]))).toBeNull();
    expect(dependencyRecipe(Array(128).fill("packages/component"), undefined, blobs)).toBeNull();
  });
  it.each(["apps/$(echo)", "a;echo", "a...b", "apps/*", "a/../b", "app\nother", 'a"b', "{all}", "app[x]", "a b"])(
    "declines to generate a shell command for %s",
    (dir) => {
      expect(dependencyRecipe([dir], undefined, blobs)).toBeNull();
    },
  );
  it("requires an explicit directory when a package name collides and rejects traversal before normalization", () => {
    const manifests = new Map([
      ["web", { name: "landing" }],
      ["apps/web", { name: "web" }],
    ]);
    expect(() => packageClosure(manifests, ["web"])).toThrow(/Ambiguous/);
    expect(packageClosure(manifests, ["./web"]).targets).toEqual(["web"]);
    expect(packageClosure(manifests, ["apps/web"]).targets).toEqual(["apps/web"]);
    expect(() => packageClosure(manifests, ["./landing"])).toThrow(/Missing package.json/);
    for (const path of ["temp/../web", "temp\\..\\web", "/web", "C:/web"])
      expect(() => packageClosure(manifests, [path])).toThrow(/repository root/);
  });
  it("tracks each explicit local edge, including aliases and cycles, without requiring peer or registry links", () => {
    const graph = packageClosure(
      new Map([
        [".", { name: "root", devDependencies: { tool: "workspace:*" } }],
        [
          "apps/web",
          {
            name: "web",
            dependencies: { alias: "workspace:@test/api@*", tool: "1.0.0", common: "workspace:*" },
            peerDependencies: { tool: "workspace:*" },
          },
        ],
        ["packages/api", { name: "@test/api", dependencies: { common: "link:../common" } }],
        ["packages/common", { name: "common", devDependencies: { web: "workspace:*" } }],
        ["tools/tool", { name: "tool", optionalDependencies: { common: "workspace:*" } }],
      ]),
      ["web"],
    );
    expect(graph.localLinks).toEqual([
      { importer: "apps/web", name: "alias", target: "packages/api" },
      { importer: "apps/web", name: "common", target: "packages/common" },
      { importer: "packages/api", name: "common", target: "packages/common" },
      { importer: "packages/common", name: "web", target: "apps/web" },
    ]);
  });
});

describe("normalizeSparseCheckoutPaths", () => {
  it("normalizes repository-relative directories and removes duplicates", () => {
    expect(normalizeSparseCheckoutPaths(["packages/ui/", "packages\\ui", "./scripts", "packages/./shared"])).toEqual([
      "packages/ui",
      "scripts",
      "packages/shared",
    ]);
  });

  it.each([
    "../outside",
    "/absolute",
    "C:/absolute",
    "C:relative",
    "./C:/drive",
    "a\nb",
    "a\0b",
    "a\tb",
    "dir ",
    "",
    ".",
  ])("rejects unsafe path %s", (path) => {
    expect(() => normalizeSparseCheckoutPaths([path])).toThrow(/repository-relative|inside the repository/);
  });
});
