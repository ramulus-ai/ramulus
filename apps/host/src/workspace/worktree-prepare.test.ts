import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { WorktreeDependencyCheck } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareFromStore, preparePolicy } from "./worktree-prepare.ts";

const lock = {
  lockfileVersion: "9.0",
  importers: {
    ".": {},
    "apps/web": { dependencies: { yaml: { specifier: "2.9.1", version: "2.9.1" } } },
  },
  packages: { "yaml@2.9.1": { resolution: { integrity: "sha512-fixture" } } },
};
const check: WorktreeDependencyCheck = {
  commit: "a".repeat(40),
  status: "no_local_links",
  checkedLinks: 0,
  issues: [],
  targets: ["apps/web"],
  paths: ["apps/web"],
};
let base: string;
let root: string;
function write(file: string, value: string | object) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "ramulus-offline-"));
  root = join(base, "checkout");
  write("package.json", { name: "root", private: true, packageManager: "pnpm@10.28.1" });
  write(".npmrc", "engine-strict=true\n");
  write("apps/web/package.json", { name: "web", dependencies: { yaml: "2.9.1" } });
  write("pnpm-workspace.yaml", "packages: ['apps/*']\n");
  write("pnpm-lock.yaml", lock);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("offline Worktree preparation", () => {
  it("distinguishes missing registry links, installed versions and a clean leaf across requests", async () => {
    expect(await preparePolicy(root, check)).toBe("eligible");
    write("node_modules/.pnpm/lock.yaml", lock);
    expect(await preparePolicy(root, check)).toBe("existing_modules");
    expect(await preparePolicy(root, { ...check, status: "links_verified", checkedLinks: 1 })).toBe("existing_modules");
    const store = join(root, "node_modules/.pnpm/yaml@2.9.1/node_modules/yaml");
    write("node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/package.json", { name: "yaml", version: "2.9.1" });
    mkdirSync(join(root, "apps/web/node_modules"));
    symlinkSync(store, join(root, "apps/web/node_modules/yaml"), process.platform === "win32" ? "junction" : "dir");
    expect(await preparePolicy(root, check)).toBe("reused");
    expect(await preparePolicy(root, check)).toBe("reused");
    write("node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/package.json", { name: "yaml", version: "2.8.0" });
    expect(await preparePolicy(root, check)).toBe("existing_modules");
    write("node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/package.json", { name: "yaml", version: "2.9.1" });
    write("node_modules/.pnpm/lock.yaml", JSON.stringify(lock).replaceAll("2.9.1", "2.8.0"));
    expect(await preparePolicy(root, check)).toBe("existing_modules");
    write("apps/web/package.json", { name: "web", dependencies: { yaml: "2.9.2" } });
    expect(await preparePolicy(root, check)).toBe("lockfile");
  });

  it.each([
    [".npmrc", "modules-dir=../elsewhere"],
    ["apps/web/.npmrc", "registry=https://example.invalid"],
    [".pnpmfile.cjs", "throw Error()"],
    [".corepack.env", "COREPACK_ENABLE_NETWORK=1"],
    ["pnpm-workspace.yaml", "packages: ['../*']"],
    ["pnpm-workspace.yaml", "packages: ['apps/*']\nvirtualStoreDir: ../outside"],
    ["package.json", JSON.stringify({ packageManager: "npm@10.1.0" })],
  ])("does not launch with custom settings in %s", async (path, value) => {
    write(path, value);
    expect(await preparePolicy(root, check)).toBe("custom_config");
  });

  it.each(["link:../../../outside", "file:../../elsewhere", "https://example.invalid/pkg"])(
    "rejects redirected input %s",
    async (version) => {
      const data = structuredClone(lock);
      data.importers["apps/web"].dependencies.yaml.version = version;
      write("pnpm-lock.yaml", data);
      expect(await preparePolicy(root, check)).toBe("lockfile");
    },
  );

  it("rejects arbitrary selectors before launching any executable", async () => {
    for (const dir of ["../private", "web*", "a...", "a/test;echo", "/tmp/web"])
      await expect(prepareFromStore(root, [dir], {})).rejects.toThrow("invalid_dependency_selection");
    expect(await prepareFromStore(root, check.targets, { PATH: root })).toBe("unavailable");
  });

  it.skipIf(process.platform === "win32")(
    "uses fixed arguments and a private config without passing through Host credentials",
    async () => {
      const pnpm = join(base, "pnpm");
      writeFileSync(
        pnpm,
        `#!/usr/bin/env node
const {writeFileSync}=require('node:fs');
const env=process.env;
writeFileSync('run.json',JSON.stringify({args:process.argv.slice(2),env}));
process.stderr.write("ERR_PNPM_NO_OFFLINE_TARBALL private-registry");
process.exitCode=1;
`,
        { mode: 0o700 },
      );
      const source = {
        PATH: [root, base, dirname(process.execPath)].join(delimiter),
        RAMULUS_AGENT_TOKEN: "private",
        NODE_OPTIONS: "--require=private",
        npm_config_registry: "private",
        XDG_CONFIG_HOME: root,
      };
      expect(await prepareFromStore(root, check.targets, source)).toBe("cache_miss");
      const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
      expect(run.args).toEqual([
        "--filter",
        "{apps/web}...",
        "--fail-if-no-match",
        "install",
        "--offline",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--config.manage-package-manager-versions=false",
        "--reporter=append-only",
      ]);
      expect(run.env).toMatchObject({
        COREPACK_ENABLE_NETWORK: "0",
        npm_config_offline: "true",
        npm_config_ignore_scripts: "true",
      });
      for (const key of ["RAMULUS_AGENT_TOKEN", "NODE_OPTIONS", "npm_config_registry"])
        expect(run.env[key]).toBeUndefined();
      expect(run.env.PATH.split(delimiter)).not.toContain(root);
      expect(run.env.XDG_CONFIG_HOME).not.toBe(root);
      expect(existsSync(run.env.XDG_CONFIG_HOME)).toBe(false);
    },
  );
});
