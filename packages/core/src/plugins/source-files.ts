import { PluginPath } from "./values.ts";

export const pluginSourceLimits = { files: 32, bytes: 2 * 1024 * 1024, fileBytes: 256 * 1024 } as const;

const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const sensitive =
  /(?:^|[. _-])(?:env|secrets?|credentials?|passwords?|tokens?|id_rsa|id_ed25519|kubeconfig|keychain|private[-_]?key|service[-_]?account|auth|netrc|npmrc)(?:[. _-]|$)/i;
const forbidden = /^(?:node_modules|package\.json|tsconfig\.json|.*\.d\.ts)$/i;

export function pluginSourceTitle(slug: string) {
  if (slug.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug) || reserved.test(slug) || sensitive.test(slug))
    return null;
  return slug
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function pluginFileTitle(path: string) {
  const match = /^([^/]+)\.tsx?$/.exec(path);
  return match?.[1] ? pluginSourceTitle(match[1]) : null;
}

export const PluginSourcePath = PluginPath.refine(
  (path) =>
    /\.(?:tsx?|js|json)$/.test(path) &&
    !/[\p{Cc}\p{Cf}\p{Cs}<>"|?*]/u.test(path) &&
    path
      .split("/")
      .every((part) => !part.startsWith(".") && !reserved.test(part) && !sensitive.test(part) && !forbidden.test(part)),
);

/** Apply to the final tree, including unmodified files. Reserve each parent
 * directory so case-only collisions and file/directory aliases fail everywhere. */
export function validPluginPaths(paths: readonly string[]) {
  if (paths.length > pluginSourceLimits.files) return false;
  const names = new Map<string, string>();
  for (const path of paths) {
    if (!PluginSourcePath.safeParse(path).success) return false;
    const key = path.toLowerCase().normalize("NFC");
    if (names.has(key)) return false;
    names.set(key, path);
  }
  const dirs = new Map<string, string>();
  for (const path of paths) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const dir = path.slice(0, i);
      const key = dir.toLowerCase().normalize("NFC");
      if (names.has(key) || (dirs.has(key) && dirs.get(key) !== dir)) return false;
      dirs.set(key, dir);
    }
  }
  return true;
}

/** Single files retain their name. Only the root plugin.ts(x) can be the
 * entry of a directory, even when it has no supporting modules. */
export function pluginSourceEntry(paths: readonly string[], directory = false) {
  if (!validPluginPaths(paths)) return undefined;
  if (!directory && paths.length === 1 && paths[0] && pluginFileTitle(paths[0])) return paths[0];
  const roots = paths.filter((path) => path === "plugin.ts" || path === "plugin.tsx");
  return roots.length === 1 ? roots[0] : undefined;
}

export type PluginSourceRef = { path: string; blobId: string };

/** Diff exact paths. An entry rename and all accompanying module/lock changes
 * belong to the same checkpoint, including at the file-count limit. */
export function pluginSourceChanges(before: readonly PluginSourceRef[], after: readonly PluginSourceRef[]) {
  const current = new Map(before.map((f) => [f.path, f.blobId]));
  const incoming = new Set(after.map((f) => f.path));
  return {
    files: after.filter((f) => current.get(f.path) !== f.blobId).map(({ path, blobId }) => ({ path, blobId })),
    deletes: before.filter((f) => !incoming.has(f.path)).map((f) => f.path),
  };
}
