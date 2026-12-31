import { pluginLockPath, validatePluginLock } from "@ramulus/core";
import { digestOf } from "../application/plugins/build.ts";

export const lockPath = pluginLockPath;

export function resolvePluginLock(files: ReadonlyMap<string, string>) {
  const blobs = new Map<string, string>();
  for (const [path, source] of files) if (path.startsWith("vendor/")) blobs.set(path, digestOf(source));
  const { entries, packages } = validatePluginLock(files.get(lockPath), blobs);
  return {
    entries,
    packages: packages.map(({ descriptor, ...pkg }) => ({ ...pkg, digest: digestOf(descriptor) })),
  };
}

export function resolveDependencies(files: ReadonlyMap<string, string>) {
  return resolvePluginLock(files).entries;
}
