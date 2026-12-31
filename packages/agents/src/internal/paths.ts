// Normalize file paths emitted by external Agents relative to the session workspace root.
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export interface NormalizedPath {
  path: string;
  external?: boolean;
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/");
}

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value);
}

/** Decode only explicit file URLs. A raw path may itself contain literal %, # or ? characters. */
export function agentFilePath(value: string, cwd = ""): string {
  let raw = value.trim();
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(raw) && !/^file:/i.test(raw)) return "";
  const windows = isWindowsPath(cwd) || (!cwd && /^file:\/{1,3}[a-z]:\//i.test(raw));
  if (/^file:(?:\/|[a-z]:[\\/])/i.test(raw)) {
    try {
      raw = fileURLToPath(raw, { windows });
    } catch {
      // Invalid escapes or a non-local authority must not become workspace-relative filenames.
      return "";
    }
  }
  if (raw.includes("\0")) return "";
  // Some ACP agents report a Windows file URL's pathname alone. Without this step
  // win32.resolve("C:/", "/D:/repo") produces the invalid double drive C:/D:/repo.
  return windows ? raw.replace(/^(?:[a-z]:)?[\\/](?=[a-z]:[\\/])/i, "") : raw;
}

export function resolveAgentPath(cwd: string, path: string): string {
  const api = isWindowsPath(cwd) ? win32 : posix;
  if (!api.isAbsolute(cwd) && !api.isAbsolute(path)) return posix.join(toPosix(cwd), toPosix(path));
  return api.resolve(cwd, path);
}

/**
 * Convert an Agent-reported path (absolute or relative) to a clean workspace-relative POSIX path
 * when it lies inside `cwd`. Paths outside `cwd` keep a normalized form and are marked `external: true`.
 */
export function normalizeWorkspacePath(rawPath: string, cwd: string): NormalizedPath {
  const reported = agentFilePath(rawPath, cwd);
  if (!reported) return { path: "" };
  if (!cwd) return { path: toPosix(reported) };

  const pathApi = isWindowsPath(cwd) ? win32 : posix;
  const root = pathApi.resolve(cwd);
  const abs = pathApi.resolve(root, reported);
  const rel = pathApi.relative(root, abs);
  if (!rel) return { path: "." };

  const posixRel = toPosix(rel);
  if (posixRel === ".." || posixRel.startsWith("../") || pathApi.isAbsolute(rel)) {
    return { path: toPosix(abs), external: true };
  }
  return { path: posixRel };
}
