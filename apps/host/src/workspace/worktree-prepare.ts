import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, posix, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WorktreeDependencyCheck } from "@ramulus/core";
import { parse } from "yaml";
import type { WorktreeDependencyPreparation } from "../application/worktree.ts";
import { resolveExecutablesOnPath } from "../runtime/manager.ts";
import type { LocalPackageLink } from "./sparse-packages.ts";
import { literalFilter } from "./worktree-dependencies.ts";
import {
  addMissingLinks,
  type DependencyLink,
  type InstalledLayout,
  identifyCheckout,
  linkExists,
  registryDestination,
  validPackageName,
  verifyMissingLinks,
  virtualStore,
} from "./worktree-repair.ts";

const workspaceSettings = new Set([
  "packages",
  "catalog",
  "catalogs",
  "overrides",
  "onlyBuiltDependencies",
  "ignoredBuiltDependencies",
  "enableGlobalVirtualStore",
  "useNodeVersion",
]);

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function input(path: string, max: number) {
  const file = await lstat(path);
  if (!file.isFile() || file.size > max) throw new Error("unsupported_input");
  return readFile(path, "utf8");
}

// Restrict automatic preparation to regular workspace globs, registry
// artifacts and links within the checkout. Settings that redirect writes,
// load plugins or select a new runtime require a separate operator decision.
function regularWorkspace(text: string) {
  const settings = parse(text, { maxAliasCount: 0 });
  return (
    settings &&
    Object.keys(settings).every((key) => workspaceSettings.has(key)) &&
    (settings.useNodeVersion === undefined || settings.useNodeVersion === process.versions.node) &&
    Array.isArray(settings.packages) &&
    settings.packages.length > 0 &&
    settings.packages.every(
      (glob: unknown) =>
        typeof glob === "string" &&
        glob
          .replace(/^!/, "")
          .replace(/^\.\//, "")
          .split("/")
          .every((part) => part === "*" || part === "**" || /^[\w@-][\w.@-]*$/.test(part)),
    )
  );
}

type Importer = Partial<
  Record<
    "dependencies" | "devDependencies" | "optionalDependencies",
    Record<string, { version: string; specifier: string }>
  >
>;
interface Lockfile {
  lockfileVersion: string;
  importers: Record<string, Importer>;
  packages?: Record<string, { resolution?: Record<string, unknown> }>;
  snapshots?: Record<string, unknown>;
  patchedDependencies?: unknown;
}

const groups = ["dependencies", "devDependencies", "optionalDependencies"] as const;
function regularLockfile(lock: Lockfile, paths: string[]) {
  if (String(lock?.lockfileVersion) !== "9.0" || !lock.importers || lock.patchedDependencies) return false;
  for (const entry of Object.values(lock.packages ?? {})) {
    if (
      !entry.resolution ||
      typeof entry.resolution.integrity !== "string" ||
      Object.keys(entry.resolution).some((key) => key !== "integrity")
    )
      return false;
  }
  const included = new Set([".", ...paths]);
  for (const dir of included) {
    const importer = lock.importers[dir];
    if (!importer) return false;
    for (const group of groups) {
      for (const [name, edge] of Object.entries(importer[group] ?? {})) {
        if (!validPackageName(name)) return false;
        const version = edge.version;
        if (typeof version !== "string" || version.includes("\\")) return false;
        if (version.startsWith("link:")) {
          const target = version.slice(5);
          if (target.startsWith("/") || !included.has(posix.join(dir, target))) return false;
        } else if (version.includes(":")) return false;
      }
    }
  }
  return true;
}

async function installedLayout(root: string, env: NodeJS.ProcessEnv) {
  const layout = parse(await input(join(root, "node_modules", ".modules.yaml"), 2 * 1024 * 1024), {
    maxAliasCount: 0,
  }) as InstalledLayout;
  if (layout.layoutVersion !== 5 || layout.nodeLinker !== "isolated" || !/^pnpm@10\./.test(layout.packageManager ?? ""))
    throw new Error("unsupported_modules");
  return { layout, store: await virtualStore(root, layout, env) };
}

// Walk the entire selected closure before planning any writes. A valid local
// workspace link says nothing about registry dependencies or another importer.
async function inspectInstallation(
  base: string,
  check: WorktreeDependencyCheck,
  localLinks: readonly LocalPackageLink[],
  lock: Lockfile,
  lockText: string,
  declarations: ReadonlyMap<string, Record<string, Record<string, string>>>,
  env: NodeJS.ProcessEnv,
) {
  const store = join(base, "node_modules", ".pnpm");
  const importers = new Set(check.targets);
  const expected = new Map(
    localLinks.map(({ importer, name, target }) => [`${importer}/node_modules/${name}`, target]),
  );
  const links: DependencyLink[] = [];
  let installed: Lockfile | undefined;
  let installation: Awaited<ReturnType<typeof installedLayout>> | undefined;
  for (const dir of importers) {
    const importer = lock.importers[dir];
    if (!importer || dir === "." || !check.paths?.includes(dir)) return null;
    const modules = join(base, dir, "node_modules");
    if ((await exists(modules)) && !(await lstat(modules)).isDirectory()) return null;
    for (const group of ["dependencies", "devDependencies"] as const) {
      for (const [name, edge] of Object.entries(importer[group] ?? {})) {
        if (name.startsWith("@")) {
          const scope = join(modules, name.slice(0, name.indexOf("/")));
          if ((await exists(scope)) && !(await lstat(scope)).isDirectory()) return null;
        }
        const path = join(modules, name);
        const present = await linkExists(path);
        const local = edge.version.startsWith("link:");
        if (!present || !local) {
          if (!installed) {
            if (!(await lstat(store)).isDirectory()) return null;
            const actual = await input(join(store, "lock.yaml"), 8 * 1024 * 1024);
            installed = actual === lockText ? lock : (parse(actual, { maxAliasCount: 0 }) as Lockfile);
          }
          if (
            installed.lockfileVersion !== lock.lockfileVersion ||
            !isDeepStrictEqual(installed.importers[dir]?.[group]?.[name], edge)
          )
            return null;
        }
        if (!present) {
          // pnpm can also record auto-installed peers. Never synthesize an
          // undeclared link based on a lockfile entry alone.
          const declared = declarations.get(dir)?.[group];
          if (
            !declared ||
            !Object.hasOwn(declared, name) ||
            typeof declared[name] !== "string" ||
            declared[name] !== edge.specifier ||
            links.length >= 2048
          )
            return null;
          installation ??= await installedLayout(base, env);
        }
        let destination: string;
        const key = `${dir}/node_modules/${name}`;
        if (local) {
          const target = posix.join(dir, edge.version.slice(5));
          if (expected.get(key) !== target || !check.paths?.includes(target)) return null;
          expected.delete(key);
          destination = join(base, target);
          if (present && (await realpath(path)) !== destination) return null;
          importers.add(target);
        } else {
          const version = edge.version.split("(", 1)[0];
          if (!version) return null;
          const alias = version.lastIndexOf("@");
          const expectedName = alias > 0 ? version.slice(0, alias) : name;
          const expectedVersion = version.slice(alias + 1);
          if (!validPackageName(expectedName) || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(expectedVersion)) return null;
          const id = `${expectedName}@${expectedVersion}`;
          const snapshot = alias > 0 ? edge.version : `${name}@${edge.version}`;
          if (
            !installed ||
            !lock.packages?.[id] ||
            !isDeepStrictEqual(installed.packages?.[id], lock.packages[id]) ||
            ((!present || id !== snapshot) && !lock.snapshots?.[snapshot]) ||
            !isDeepStrictEqual(installed.snapshots?.[snapshot], lock.snapshots?.[snapshot])
          )
            return null;
          const existing = present ? await realpath(path) : null;
          if (id !== snapshot || (existing && !existing.startsWith(store + sep)))
            installation ??= await installedLayout(base, env);
          const candidate = await registryDestination(
            base,
            installation,
            expectedName,
            expectedVersion,
            snapshot,
            existing,
          );
          if (!candidate || (existing ?? (await realpath(candidate))) !== candidate) return null;
          destination = candidate;
          const manifest = JSON.parse(await input(join(destination, "package.json"), 1024 * 1024));
          if (manifest.name !== expectedName || manifest.version !== expectedVersion) return null;
        }
        if (!present) {
          links.push({ importer: dir, name, destination });
        }
      }
    }
  }
  if (expected.size || (!links.length && check.status === "missing_links")) return null;
  await verifyMissingLinks(base, links);
  return links;
}

export async function preparePolicy(
  root: string,
  check: WorktreeDependencyCheck,
  localLinks: readonly LocalPackageLink[] = [],
  env: NodeJS.ProcessEnv = process.env,
) {
  const paths = check.paths;
  if (
    check.status === "blocked" ||
    !paths?.length ||
    !check.targets.length ||
    !paths.every(literalFilter) ||
    !check.targets.every((dir) => paths.includes(dir))
  )
    return "unsupported";
  try {
    const checkout = await identifyCheckout(root);
    let existing = false;
    for (const dir of [".", ...paths]) {
      const npmrc = join(root, dir, ".npmrc");
      if (
        (await exists(npmrc)) &&
        !(await input(npmrc, 65536))
          .split(/\r?\n/)
          .every((line) => /^(?:[;#].*|engine-strict\s*=\s*(?:true|false))?$/.test(line.trim()))
      )
        return "custom_config";
      for (const name of [".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.cjs", ".corepack.env"]) {
        if (await exists(join(root, dir, name))) return "custom_config";
      }
      if (await exists(join(root, dir, "node_modules"))) existing = true;
    }
    const manifest = JSON.parse(await input(join(root, "package.json"), 1024 * 1024));
    if (
      (manifest.packageManager !== undefined &&
        !/^pnpm@10\.\d+\.\d+(\+sha\d+\.[\da-f]+)?$/.test(manifest.packageManager)) ||
      manifest.devEngines?.packageManager ||
      manifest.devEngines?.runtime ||
      Object.keys(manifest.pnpm ?? {}).some((key) => key !== "overrides")
    )
      return "custom_config";
    if (!regularWorkspace(await input(join(root, "pnpm-workspace.yaml"), 512 * 1024))) return "custom_config";
    const lockText = await input(join(root, "pnpm-lock.yaml"), 8 * 1024 * 1024);
    const lock = parse(lockText, { maxAliasCount: 0 }) as Lockfile;
    if (!regularLockfile(lock, paths)) return "lockfile";
    const declarations = new Map<string, Record<string, Record<string, string>>>();
    for (const dir of paths) {
      const pkg = JSON.parse(await input(join(root, dir, "package.json"), 1024 * 1024));
      if (pkg.devEngines?.runtime || pkg.devEngines?.packageManager || pkg.pnpm) return "custom_config";
      declarations.set(dir, pkg);
      const importer = lock.importers[dir];
      if (!importer) return "lockfile";
      for (const group of groups) {
        for (const [name, spec] of Object.entries(pkg[group] ?? {})) {
          if (importer[group]?.[name]?.specifier !== spec) return "lockfile";
        }
      }
    }
    const links = await inspectInstallation(checkout.path, check, localLinks, lock, lockText, declarations, env).catch(
      () => null,
    );
    if (links) return links.length ? { checkout, links } : "reused";
    // Never let pnpm purge an existing partial or developer-owned installation.
    if (existing) return "existing_modules";
    return "eligible";
  } catch {
    return "unsupported";
  }
}

// Use a fixed argument vector, never an operator shell or a command supplied
// by the caller. Do not forward Host credentials, NODE_OPTIONS or npm hooks.
export async function prepareFromStore(root: string, targets: string[], source: NodeJS.ProcessEnv) {
  if (!targets.length || !targets.every(literalFilter)) throw new Error("invalid_dependency_selection");
  const outside = (path: string) => {
    const rel = relative(root, path);
    return isAbsolute(path) && (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
  };
  const env: NodeJS.ProcessEnv = {
    PATH: (source.PATH ?? source.Path ?? "")
      .split(delimiter)
      .filter((dir) => outside(dir) && !dir.endsWith(join("node_modules", ".bin")))
      .join(delimiter),
    COREPACK_ENABLE_NETWORK: "0",
    COREPACK_ENV_FILE: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    COREPACK_ENABLE_AUTO_PIN: "0",
    npm_config_userconfig: devNull,
    npm_config_globalconfig: devNull,
    npm_config_manage_package_manager_versions: "false",
    npm_config_update_notifier: "false",
    npm_config_ignore_pnpmfile: "true",
    npm_config_ignore_scripts: "true",
    npm_config_offline: "true",
  };
  for (const key of [
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "LOCALAPPDATA",
    "PNPM_HOME",
    "COREPACK_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "TMP",
    "TEMP",
    "TMPDIR",
  ]) {
    if (source[key]) env[key] = source[key];
  }
  // No shell, working-directory lookup, or implicit execution of .cmd scripts.
  const binary = resolveExecutablesOnPath("pnpm", env).find(
    (file) => process.platform !== "win32" || file.toLowerCase().endsWith(".exe"),
  );
  if (!binary || !outside(await realpath(binary).catch(() => ""))) return "unavailable";
  // pnpm also loads a separate per-user rc, even with npm userconfig disabled.
  const config = await mkdtemp(join(tmpdir(), "ramulus-pnpm-"));
  env.XDG_CONFIG_HOME = config;
  const args = [
    ...targets.flatMap((path) => ["--filter", `{${path}}...`]),
    "--fail-if-no-match",
    "install",
    "--offline",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--ignore-pnpmfile",
    "--config.manage-package-manager-versions=false",
    "--reporter=append-only",
  ];
  return new Promise<"prepared" | "cache_miss" | "unavailable" | "install_failed" | "unknown">((resolve) => {
    const child = execFile(
      binary,
      args,
      { cwd: root, env, timeout: 120_000, maxBuffer: 2_000_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve("prepared");
        if (error.killed || error.signal) return resolve("unknown");
        if (error.code === "ENOENT" || error.code === "EACCES") return resolve("unavailable");
        // Output may contain private registry details. Only propagate a stable reason.
        resolve(
          /ERR_PNPM_(?:NO_OFFLINE_META|NO_OFFLINE_TARBALL|NO_OFFLINE_PACKAGE)/.test(stdout + stderr)
            ? "cache_miss"
            : "install_failed",
        );
      },
    );
    child.stdin?.end();
  }).finally(() => rm(config, { recursive: true, force: true }).catch(() => undefined));
}

export const worktreeDependencyPreparation: WorktreeDependencyPreparation = {
  async inspect(root, check, localLinks, env) {
    const policy = await preparePolicy(root, check, localLinks, env);
    if (typeof policy !== "object") return policy;
    return { links: policy.links, apply: () => addMissingLinks(root, policy) };
  },
  prepareFromStore,
};
