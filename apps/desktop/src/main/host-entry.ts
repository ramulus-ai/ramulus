// Resolves the local Host runtime entrypoint for both unpackaged dev checkouts and packaged Desktop bundles.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export interface LocalHostEntryOptions {
  isPackaged: boolean;
  appPath: string;
  resourcesPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  exists?: ((path: string) => boolean) | undefined;
}

export function resolveLocalHostEntry({
  isPackaged,
  appPath,
  resourcesPath,
  env = process.env,
  exists = existsSync,
}: LocalHostEntryOptions): string {
  const override = env.RAMULUS_HOST_ENTRY?.trim();
  if (override) return resolve(override);

  const candidates = isPackaged
    ? [
        ...(resourcesPath ? [join(resourcesPath, "host", "main.mjs")] : []),
        resolve(appPath, "../host/main.mjs"),
        resolve(appPath, "../host/src/main.ts"),
      ]
    : [
        resolve(appPath, "../host/src/main.ts"),
        resolve(appPath, "../host/main.mjs"),
        ...(resourcesPath ? [join(resourcesPath, "host", "main.mjs")] : []),
      ];

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return candidates[0] ?? resolve(appPath, "../host/src/main.ts");
}

export interface BundledRuntimesDirOptions {
  isPackaged: boolean;
  resourcesPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  exists?: ((path: string) => boolean) | undefined;
}

/**
 * Resolves the bundled managed runtimes directory (`Resources/runtimes/bin`) passed to the local Host.
 * Honors an explicit `RAMULUS_BUNDLED_RUNTIMES_DIR` override first; in packaged builds resolves to
 * `join(resourcesPath, "runtimes", "bin")`; in unpackaged dev runs uses it only when locally staged.
 */
export function resolveBundledRuntimesDir({
  isPackaged,
  resourcesPath,
  env = process.env,
  exists = existsSync,
}: BundledRuntimesDirOptions): string | null {
  const override = env.RAMULUS_BUNDLED_RUNTIMES_DIR?.trim();
  if (override) return resolve(override);
  if (isPackaged && resourcesPath) {
    return join(resourcesPath, "runtimes", "bin");
  }
  if (resourcesPath) {
    const staged = join(resourcesPath, "runtimes", "bin");
    if (exists(staged)) return staged;
  }
  return null;
}

/**
 * Resolves the bundled unified `builtins/` catalog directory (`Resources/builtins`) passed to the local Host.
 * Honors `RAMULUS_BUILTINS_DIR` first; in packaged builds resolves to `join(resourcesPath, "builtins")`;
 * in unpackaged dev runs uses it only when locally staged with a `skills/` subdirectory.
 */
export function resolveBundledBuiltinsDir({
  isPackaged,
  resourcesPath,
  env = process.env,
  exists = existsSync,
}: BundledRuntimesDirOptions): string | null {
  const override = env.RAMULUS_BUILTINS_DIR?.trim();
  if (override) return resolve(override);
  if (isPackaged && resourcesPath) {
    return join(resourcesPath, "builtins");
  }
  if (resourcesPath) {
    const staged = join(resourcesPath, "builtins");
    if (exists(join(staged, "skills"))) return staged;
  }
  return null;
}
