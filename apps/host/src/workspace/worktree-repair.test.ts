import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WorktreeDependencyCheck } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preparePolicy } from "./worktree-prepare.ts";
import { addMissingLinks, verifyMissingLinks } from "./worktree-repair.ts";

const check: WorktreeDependencyCheck = {
  commit: "a".repeat(40),
  status: "missing_links",
  checkedLinks: 2,
  issues: [],
  targets: ["apps/web"],
  paths: ["apps/web", "packages/core", "packages/util"],
};
const graph = [
  { importer: "apps/web", name: "@test/alias", target: "packages/core" },
  { importer: "packages/core", name: "util", target: "packages/util" },
];
const layout = { nodeLinker: "isolated", packageManager: "pnpm@10.28.1", layoutVersion: 5, virtualStoreDir: ".pnpm" };
const lock = {
  lockfileVersion: "9.0",
  importers: {
    ".": {},
    "apps/web": {
      dependencies: {
        "@test/alias": { specifier: "workspace:core@*", version: "link:../../packages/core" },
        yaml: { specifier: "2.9.1", version: "2.9.1" },
      },
    },
    "packages/core": { devDependencies: { util: { specifier: "workspace:*", version: "link:../util" } } },
    "packages/util": {},
  },
  packages: { "yaml@2.9.1": { resolution: { integrity: "sha512-fixture" } } },
  snapshots: { "yaml@2.9.1": {} },
};
const localPackage = "node_modules/.pnpm/yaml@2.9.1/node_modules/yaml";
const yaml = { name: "yaml", version: "2.9.1" };
const modules = "apps/web/node_modules";
let base: string;
let root: string;
let home: string;
function write(file: string, value: object | string) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}
function link(file: string, destination: string) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(destination, path, process.platform === "win32" ? "junction" : "dir");
}
function plan() {
  return preparePolicy(root, check, graph, { PNPM_HOME: home });
}
async function requiredPlan() {
  const policy = await plan();
  if (typeof policy !== "object") throw new Error(`Expected repair, got ${policy}`);
  return policy;
}
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ramulus-repair-")));
  root = join(base, "checkout");
  home = join(base, "pnpm");
  write("package.json", { name: "root", private: true });
  write("pnpm-workspace.yaml", "packages: ['apps/*','packages/*']\n");
  write("apps/web/package.json", { name: "web", dependencies: { "@test/alias": "workspace:core@*", yaml: "2.9.1" } });
  write("packages/core/package.json", { name: "core", devDependencies: { util: "workspace:*" } });
  write("packages/util/package.json", { name: "util" });
  write("pnpm-lock.yaml", lock);
  write("node_modules/.pnpm/lock.yaml", lock);
  write("node_modules/.modules.yaml", layout);
  write(`${localPackage}/package.json`, yaml);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("offline Worktree link repair", () => {
  it("plans all links even when the public issue list is truncated", async () => {
    const aliases = Array.from({ length: 65 }, (_, index) => `alias-${index}`);
    const edges = aliases.map((name) => ({ importer: "apps/web", name, target: "packages/util" }));
    const specifier = "workspace:util@*";
    write("apps/web/package.json", {
      name: "web",
      dependencies: Object.fromEntries(aliases.map((name) => [name, specifier])),
    });
    const data = {
      ...lock,
      importers: {
        ...lock.importers,
        "apps/web": {
          dependencies: Object.fromEntries(
            aliases.map((name) => [name, { specifier, version: "link:../../packages/util" }]),
          ),
        },
      },
    };
    write("pnpm-lock.yaml", data);
    write("node_modules/.pnpm/lock.yaml", data);
    const issues = aliases
      .slice(0, 64)
      .map((name) => ({ kind: "missing_link" as const, path: `${modules}/${name}`, expected: "packages/util" }));
    const repair = await preparePolicy(
      root,
      { ...check, paths: ["apps/web", "packages/util"], issues, checkedLinks: 65 },
      edges,
    );
    expect(typeof repair === "object" && repair.links.map((l) => l.name)).toEqual(aliases);
    write(`${modules}/alias-64`, "keep");
    expect(await preparePolicy(root, { ...check, issues, checkedLinks: 65 }, edges)).toBe("existing_modules");
    expect(existsSync(join(root, modules, "alias-0"))).toBe(false);
  });

  it("restores aliases, transitive links and registry packages and reuses only after verification", async () => {
    const repair = await requiredPlan();
    expect(repair.links).toHaveLength(3);
    expect(existsSync(join(root, modules))).toBe(false);
    await addMissingLinks(root, repair);
    for (const { importer, name, target } of graph)
      expect(realpathSync(join(root, importer, "node_modules", name))).toBe(join(root, target));
    expect(realpathSync(join(root, modules, "yaml"))).toBe(join(root, localPackage));
    expect(await preparePolicy(root, { ...check, status: "links_verified" }, graph)).toBe("reused");
    expect(readFileSync(join(root, "node_modules/.pnpm/lock.yaml"), "utf8")).toBe(JSON.stringify(lock));
  });

  it("accepts an absolute store path only when it resolves to this checkout's local store", async () => {
    write("node_modules/.modules.yaml", { ...layout, virtualStoreDir: join(root, "node_modules/.pnpm") });
    const repair = await requiredPlan();
    expect(repair.links.find((l) => l.name === "yaml")?.destination).toBe(join(root, localPackage));
    write("node_modules/.modules.yaml", { ...layout, virtualStoreDir: join(base, "other/node_modules/.pnpm") });
    expect(await plan()).toBe("existing_modules");
  });

  it.each(["moved", "redirected"])("stops if the checkout is %s after preflight", async (change) => {
    const repair = await requiredPlan();
    const previous = join(base, "previous");
    renameSync(root, previous);
    if (change === "redirected") {
      symlinkSync(previous, root, process.platform === "win32" ? "junction" : "dir");
    } else {
      mkdirSync(join(root, "apps/web"), { recursive: true });
      write("packages/core/package.json", { name: "core" });
    }
    await expect(addMissingLinks(root, repair)).rejects.toThrow("dependency_path_changed");
    expect(existsSync(join(root, modules))).toBe(false);
    expect(existsSync(join(previous, modules))).toBe(false);
  });

  it("matches peer variants by snapshot even when the existing package name and version match", async () => {
    const version = "2.9.1(react@19.0.0)";
    const snapshot = `yaml@${version}`;
    const data = { ...structuredClone(lock), snapshots: { [snapshot]: { dependencies: { react: "19.0.0" } } } };
    data.importers["apps/web"].dependencies.yaml.version = version;
    write("pnpm-lock.yaml", data);
    write("node_modules/.pnpm/lock.yaml", data);
    const expected = "node_modules/.pnpm/yaml@2.9.1_react@19.0.0/node_modules/yaml";
    const wrong = "node_modules/.pnpm/yaml@2.9.1_react@18.0.0/node_modules/yaml";
    for (const dir of [expected, wrong]) write(`${dir}/package.json`, yaml);
    link(`${modules}/yaml`, join(root, wrong));
    expect(await plan()).toBe("existing_modules");
    write("node_modules/.modules.yaml", { ...layout, hoistedDependencies: { [snapshot]: { yaml: "private" } } });
    link("node_modules/.pnpm/node_modules/yaml", join(root, expected));
    expect(await plan()).toBe("existing_modules");
    expect(existsSync(join(root, modules, "@test"))).toBe(false);
    rmSync(join(root, modules, "yaml"));
    const repair = await requiredPlan();
    expect(repair.links.find((l) => l.name === "yaml")?.destination).toBe(join(root, expected));
    await addMissingLinks(root, repair);
    expect(await preparePolicy(root, { ...check, status: "links_verified" }, graph)).toBe("reused");
  });

  it("requires a matching private hoist in the Host's pnpm store and never scans for similar entries", async () => {
    const storeDir = join(home, "store", "v10");
    const virtualStoreDir = join(storeDir, "links");
    const dest = join(virtualStoreDir, "@", "yaml", "2.9.1", "a".repeat(64), "node_modules/yaml");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "package.json"), JSON.stringify(yaml));
    link("node_modules/.pnpm/node_modules/yaml", dest);
    write("node_modules/.modules.yaml", { ...layout, storeDir, virtualStoreDir });
    expect(await plan()).toBe("existing_modules");
    write("node_modules/.modules.yaml", {
      ...layout,
      storeDir,
      virtualStoreDir,
      hoistedDependencies: { "yaml@2.9.1": { yaml: "private" } },
    });
    expect(await preparePolicy(root, check, graph, { PNPM_HOME: join(base, "unrelated") })).toBe("existing_modules");
    const repair = await requiredPlan();
    expect(repair.links.find((l) => l.name === "yaml")?.destination).toBe(dest);
    await addMissingLinks(root, repair);
    expect(await preparePolicy(root, { ...check, status: "links_verified" }, graph, { PNPM_HOME: home })).toBe(
      "reused",
    );
  });

  it.each([
    ["wrong package", `${localPackage}/package.json`, { name: "other", version: "2.9.1" }],
    ["wrong version", `${localPackage}/package.json`, { name: "yaml", version: "2.9.2" }],
    ["unknown layout", "node_modules/.modules.yaml", { ...layout, nodeLinker: "hoisted" }],
    ["foreign store", "node_modules/.modules.yaml", { ...layout, virtualStoreDir: "../../foreign" }],
    ["stale importer", "node_modules/.pnpm/lock.yaml", JSON.stringify(lock).replace("link:../util", "link:../another")],
    [
      "different snapshot",
      "node_modules/.pnpm/lock.yaml",
      { ...lock, snapshots: { "yaml@2.9.1": { optional: true } } },
    ],
    [
      "undeclared dependency",
      "apps/web/package.json",
      { name: "web", dependencies: { "@test/alias": "workspace:core@*" } },
    ],
    ["conflicting entry", "packages/core/node_modules/util", "keep"],
  ] as const)("rejects the whole plan on %s", async (_, path, value) => {
    write(path, value);
    expect(await plan()).toBe("existing_modules");
    expect(existsSync(join(root, modules))).toBe(false);
  });

  it("rejects a workspace edge not in the actual local graph", async () => {
    expect(await preparePolicy(root, check, graph.slice(0, 1))).toBe("existing_modules");
    expect(
      await preparePolicy(
        root,
        check,
        graph.map((g) => ({ ...g, target: "packages/core" })),
      ),
    ).toBe("existing_modules");
  });
  it("keeps dangling links and refuses a symlinked scope", async () => {
    const path = join(root, modules, "yaml");
    link(`${modules}/yaml`, join(base, "missing"));
    expect(await plan()).toBe("existing_modules");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    rmSync(path);
    link(`${modules}/@test`, base);
    expect(await plan()).toBe("existing_modules");
    expect(existsSync(join(base, "alias"))).toBe(false);
  });
  it("does not overwrite a concurrent writer or follow a newly redirected parent", async () => {
    const repair = await requiredPlan();
    const alias = join(root, modules, "@test/alias");
    write(`${modules}/@test/alias`, "keep");
    await expect(addMissingLinks(root, repair)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(alias, "utf8")).toBe("keep");
    rmSync(dirname(alias), { recursive: true });
    link(`${modules}/@test`, base);
    await expect(addMissingLinks(root, repair)).rejects.toThrow("unsafe_dependency_directory");
    expect(existsSync(join(base, "alias"))).toBe(false);
  });
  it("rejects ambiguous and invalid paths before creating directories", async () => {
    const [item] = (await requiredPlan()).links;
    for (const name of ["../escape", "@bad./alias", "NUL", "file.", "x/y", "node_modules"]) {
      await expect(verifyMissingLinks(root, [{ ...item!, name }])).rejects.toThrow("invalid_dependency_path");
    }
    await expect(verifyMissingLinks(root, [{ ...item!, importer: "../other" }])).rejects.toThrow(
      "invalid_dependency_path",
    );
    await expect(verifyMissingLinks(root, [item!, { ...item!, name: item!.name.toUpperCase() }])).rejects.toThrow(
      "dependency_entry_changed",
    );
    expect(existsSync(join(root, modules))).toBe(false);
  });
});
