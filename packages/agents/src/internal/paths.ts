// Normalize file paths emitted by external Agents relative to the session workspace root.
import { isAbsolute, relative, resolve } from "node:path";

export interface NormalizedPath {
  path: string;
  external?: boolean;
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/");
}

/**
 * Convert an Agent-reported path (absolute or relative) to a clean workspace-relative POSIX path
 * when it lies inside `cwd`. Paths outside `cwd` keep a normalized form and are marked `external: true`.
 */
export function normalizeWorkspacePath(rawPath: string, cwd: string): NormalizedPath {
  const trimmed = rawPath.trim();
  if (!trimmed) return { path: "" };
  if (!cwd) return { path: toPosix(trimmed) };

  const root = resolve(cwd);
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const rel = relative(root, abs);
  if (!rel) return { path: "." };

  const posixRel = toPosix(rel);
  if (posixRel === ".." || posixRel.startsWith("../") || isAbsolute(rel)) {
    return { path: toPosix(abs), external: true };
  }
  return { path: posixRel };
}
