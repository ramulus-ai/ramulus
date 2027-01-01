import { z } from "zod";
import { PluginIdentity } from "./manifest.ts";
import { pluginSourceLimits } from "./source-files.ts";
import { decodePluginJson, PluginDigest, PluginPath } from "./values.ts";

export const pluginLockPath = "plugin.lock.json";
const name = z
  .string()
  .regex(/^(?:@[a-z0-9-]+\/)?[a-z][a-z0-9-]{0,47}$/)
  .max(96)
  .refine((n) => n !== "ramulus");
const identity = {
  name,
  version: PluginIdentity.shape.version,
  license: z.enum(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0"]),
};
export const PluginDependencySummary = z.strictObject({ ...identity, digest: PluginDigest });
export type PluginDependencySummary = z.infer<typeof PluginDependencySummary>;

const dependency = z.strictObject({
  ...identity,
  source: z.literal("bundle"),
  entry: PluginPath,
  files: z
    .array(z.strictObject({ path: PluginPath, sha256: PluginDigest }))
    .min(1)
    .max(pluginSourceLimits.files),
});
const lockSchema = z.strictObject({
  format: z.literal(1),
  sdkMajor: z.literal(1),
  compiler: z.literal("6.0.3"),
  target: z.literal("ES2022"),
  packages: z.array(dependency).max(pluginSourceLimits.files),
});

/** Check the complete vendored dependency tree against verified source hashes.
 * Package entries keep their compiler order. Summaries are stable across lock reordering. */
export function validatePluginLock(lock: string | undefined, blobs: ReadonlyMap<string, string>) {
  const entries: [string, string][] = [];
  const packages: (Omit<PluginDependencySummary, "digest"> & { descriptor: string })[] = [];
  const members = new Set<string>();
  if (lock !== undefined) {
    const manifest = decodePluginJson(lock, lockSchema, 65536);
    const names = new Set<string>();
    for (const pkg of manifest.packages) {
      const { name, version, license, entry, files } = pkg;
      if (names.has(name)) throw Error("dependency_unsupported");
      names.add(name);
      const prefix = `vendor/${name}/`;
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      for (const file of files) {
        const path = prefix + file.path;
        if (members.has(path) || !/\.(?:tsx?|js|json)$/.test(path)) throw Error("dependency_unsupported");
        if (blobs.get(path) !== file.sha256) throw Error("digest_mismatch");
        members.add(path);
      }
      if (!members.has(prefix + entry)) throw Error("dependency_unsupported");
      entries.push([name, prefix + entry]);
      const refs = files.map((file) => [file.path, file.sha256]);
      const descriptor = JSON.stringify([name, version, license, entry, refs]);
      packages.push({ name, version, license, descriptor });
    }
  }
  for (const path of blobs.keys())
    if (path.startsWith("vendor/") && !members.has(path)) throw Error("dependency_unsupported");
  packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, packages };
}

/** Use only after verifyPluginBundle. Every file's bytes already match
 * its blob ID, so only the small descriptors need hashing. */
export async function readPluginDependencies(
  files: readonly { path: string; blobId: string; source: string }[],
  hash: (text: string) => Promise<string>,
): Promise<PluginDependencySummary[]> {
  const lock = files.find((file) => file.path === pluginLockPath)?.source;
  const blobs = new Map(files.map(({ path, blobId }) => [path, blobId]));
  if (blobs.size !== files.length) throw Error("dependency_unsupported");
  const { packages } = validatePluginLock(lock, blobs);
  return Promise.all(packages.map(async ({ descriptor, ...pkg }) => ({ ...pkg, digest: await hash(descriptor) })));
}
