import { lstat, mkdir, readlink, realpath, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { literalFilter } from "./worktree-dependencies.ts";

export interface DependencyLink {
  importer: string;
  name: string;
  destination: string;
}

export async function identifyCheckout(root: string) {
  const path = await realpath(root);
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error("dependency_path_changed");
  return { path, dev: stat.dev, ino: stat.ino };
}

interface LinkRepair {
  checkout: Awaited<ReturnType<typeof identifyCheckout>>;
  links: readonly DependencyLink[];
}

export interface InstalledLayout {
  nodeLinker?: string;
  layoutVersion?: number;
  packageManager?: string;
  virtualStoreDir?: string;
  storeDir?: string;
  hoistedDependencies?: Record<string, Record<string, string>>;
}

// Accept the Host's own pnpm data directory or pnpm's per-volume store. Never
// search arbitrary stores or use a path from .modules.yaml as authority.
async function knownStore(root: string, store: string, env: NodeJS.ProcessEnv) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const pnpmHome =
    env.PNPM_HOME ||
    (process.platform === "darwin"
      ? join(home, "Library", "pnpm")
      : process.platform === "win32"
        ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "pnpm")
        : join(env.XDG_DATA_HOME || join(home, ".local", "share"), "pnpm"));
  if (isAbsolute(pnpmHome) && store === join(pnpmHome, "store", "v10")) return true;
  const volume = dirname(dirname(store));
  if (store !== join(volume, ".pnpm-store", "v10") || !root.startsWith(volume.endsWith(sep) ? volume : volume + sep))
    return false;
  const device = (await lstat(root)).dev;
  return (
    (await lstat(volume)).dev === device &&
    (dirname(volume) === volume || (await lstat(dirname(volume))).dev !== device)
  );
}

export async function virtualStore(root: string, layout: InstalledLayout, env: NodeJS.ProcessEnv) {
  const modules = join(root, "node_modules");
  if (layout.virtualStoreDir && resolve(modules, layout.virtualStoreDir) === join(modules, ".pnpm"))
    return join(modules, ".pnpm");
  const store = layout.storeDir;
  if (
    store &&
    isAbsolute(store) &&
    layout.virtualStoreDir &&
    resolve(modules, layout.virtualStoreDir) === join(store, "links") &&
    (await knownStore(root, store, env))
  )
    return join(store, "links");
  throw new Error("unsupported_store");
}

function matchesStoreEntry(store: string, dest: string, name: string, version: string) {
  const prefix = join(store, name.startsWith("@") ? name : join("@", name), version);
  const hash = relative(prefix, dest).split(sep)[0];
  return !!hash && /^[a-f0-9]{64}$/.test(hash) && dest === join(prefix, hash, "node_modules", name);
}

/** A package name and version do not uniquely identify a peer variant.
 * Only follow a pnpm hoist recorded for this exact lockfile snapshot. */
export async function registryDestination(
  root: string,
  installation: { layout: InstalledLayout; store: string } | undefined,
  name: string,
  version: string,
  snapshot: string,
  existing: string | null,
) {
  const local = join(root, "node_modules", ".pnpm");
  const store = installation?.store ?? local;
  const plain = snapshot === `${name}@${version}`;
  const entry = `${name.replace("/", "+")}@${version}`;
  if (plain && store === local) {
    return join(local, entry, "node_modules", name);
  }
  if (plain && existing && matchesStoreEntry(store, existing, name, version)) return existing;
  // A peer variant must match pnpm's exact hoist, even for a link already
  // present. The directory name alone may contain a shortened graph hash.
  if (installation?.layout.hoistedDependencies?.[snapshot]?.[name] !== "private") return null;
  const hoist = join(local, "node_modules", name);
  if ((await realpath(dirname(hoist))) !== dirname(hoist)) return null;
  const dest = resolve(dirname(hoist), await readlink(hoist));
  if (store === local) {
    const folder = relative(local, dest).split(sep)[0];
    if (!folder?.startsWith(`${entry}_`) || dest !== join(local, folder, "node_modules", name)) return null;
  } else if (!matchesStoreEntry(store, dest, name, version)) return null;
  return (await realpath(hoist)) === dest ? dest : null;
}

/** A missing link is different from a dangling link. Never replace either
 * an existing entry or a directory created by another writer during repair. */
export async function linkExists(path: string) {
  try {
    if (!(await lstat(path)).isSymbolicLink()) throw new Error("unexpected_dependency_entry");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function validPackageName(name: string) {
  return (
    name.length <= 214 &&
    /^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/.test(name) &&
    !name
      .split("/")
      .some((part) => part.endsWith(".") || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|node_modules)(?:\.|$)/i.test(part))
  );
}

async function linkPath(root: string, link: DependencyLink, create: boolean) {
  if (
    !literalFilter(link.importer) ||
    !validPackageName(link.name) ||
    link.importer.split("/").some((part) => part.toLowerCase() === "node_modules")
  )
    throw new Error("invalid_dependency_path");
  const project = join(root, link.importer);
  if (
    (await realpath(project)) !== project ||
    (await realpath(link.destination)) !== link.destination ||
    !(await lstat(join(link.destination, "package.json"))).isFile()
  )
    throw new Error("dependency_path_changed");
  let parent = project;
  for (const segment of ["node_modules", ...link.name.split("/").slice(0, -1)]) {
    parent = join(parent, segment);
    try {
      if (!(await lstat(parent)).isDirectory()) throw new Error("unsafe_dependency_directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (create) {
        if ((await realpath(dirname(parent))) !== dirname(parent)) throw new Error("unsafe_dependency_directory");
        await mkdir(parent);
      }
    }
  }
  if (create && (await realpath(parent)) !== parent) throw new Error("unsafe_dependency_directory");
  return join(project, "node_modules", link.name);
}

export async function verifyMissingLinks(base: string, links: readonly DependencyLink[]) {
  const planned = new Set<string>();
  for (const link of links) {
    const path = await linkPath(base, link, false);
    const key = path.toLowerCase();
    if (planned.has(key) || (await linkExists(path))) throw new Error("dependency_entry_changed");
    planned.add(key);
  }
}

// Only consume the Host's verified plan. A later race can leave a subset in
// place. Re-inspection is safe, deleting another writer's replacement is not.
export async function addMissingLinks(root: string, { checkout, links }: LinkRepair) {
  for (const link of links) {
    const current = await identifyCheckout(root);
    if (current.path !== checkout.path || current.ino !== checkout.ino || current.dev !== checkout.dev)
      throw new Error("dependency_path_changed");
    const path = await linkPath(checkout.path, link, true);
    if (process.platform === "win32") await symlink(link.destination, path, "junction");
    else await symlink(relative(dirname(path), link.destination), path, "dir");
  }
}
