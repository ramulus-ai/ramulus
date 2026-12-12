// Resolves the unified root `builtins/` directory across unpackaged source trees,
// bundled Desktop/CLI artifacts (`Contents/Resources/builtins`), and `RAMULUS_BUILTINS_DIR` overrides.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BUILTIN_SUBDIRS = ["skills", "profiles", "suites", "topics"] as const;

export interface ResolveBuiltinsDirOptions {
  fromUrl?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
}

export function resolveBuiltinsDir(options: ResolveBuiltinsDirOptions = {}): string {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const override = env.RAMULUS_BUILTINS_DIR?.trim();
  if (override) return resolve(override);

  const startDir = dirname(fileURLToPath(options.fromUrl ?? import.meta.url));
  let cursor = startDir;
  for (let depth = 0; depth <= 5; depth++) {
    const candidate = join(cursor, "builtins");
    if (BUILTIN_SUBDIRS.some((sub) => exists(join(candidate, sub)))) {
      return candidate;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  return resolve(startDir, "../../..", "builtins");
}
