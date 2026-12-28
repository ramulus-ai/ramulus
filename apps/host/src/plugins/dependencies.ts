import { decodePluginJson, PluginDigest, PluginIdentity, PluginPath, pluginSourceLimits } from "@ramulus/core";
import { z } from "zod";
import { digestOf } from "../application/plugins/build.ts";

export const lockPath = "plugin.lock.json";
const name = z
  .string()
  .regex(/^(?:@[a-z0-9-]+\/)?[a-z][a-z0-9-]{0,47}$/)
  .max(96)
  .refine((n) => n !== "ramulus");
const dependency = z.strictObject({
  name,
  version: PluginIdentity.shape.version,
  license: z.enum(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0"]),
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

/** Locked, vendored, ESM-only packages. No package manager, install lifecycle,
 * implicit Node resolution or network. Verify the whole closure before the compiler starts. */
export function resolveDependencies(files: ReadonlyMap<string, string>) {
  const lock = files.get(lockPath);
  const entries: Array<[string, string]> = [];
  const members = new Set<string>();
  if (lock !== undefined) {
    const manifest = decodePluginJson(lock, lockSchema, 65536);
    const names = new Set<string>();
    for (const pkg of manifest.packages) {
      if (names.has(pkg.name)) throw Error("dependency_unsupported");
      names.add(pkg.name);
      const prefix = `vendor/${pkg.name}/`;
      for (const file of pkg.files) {
        const path = prefix + file.path;
        if (members.has(path) || !/\.(?:tsx?|js|json)$/.test(path)) throw Error("dependency_unsupported");
        const text = files.get(path);
        if (text === undefined || digestOf(text) !== file.sha256) throw Error("digest_mismatch");
        members.add(path);
      }
      if (!members.has(prefix + pkg.entry)) throw Error("dependency_unsupported");
      entries.push([pkg.name, prefix + pkg.entry]);
    }
  }
  for (const path of files.keys())
    if (path.startsWith("vendor/") && !members.has(path)) throw Error("dependency_unsupported");
  return entries;
}
