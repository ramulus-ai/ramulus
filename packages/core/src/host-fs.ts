/**
 * Virtual workspace IDs addressing a Host's own filesystem roots through the shared Workbench file endpoints
 * and UI (`FileView`, `file-sessions`). They let authorized owners open files that live outside every
 * registered Workspace without registering a Workspace first.
 *
 * - POSIX root `/` → `hostfs_root`
 * - Windows drive `C:\` → `hostfs_c`
 *
 * Uses an underscore (no colon) so `file:<ws>:<path>` tab keys split unambiguously and multi-Host
 * `<source>~<encoded>` scoping routes transparently.
 */
export const HOST_FS_WORKSPACE_PREFIX = "hostfs_";
const POSIX_ROOT_TAIL = "root";

export interface HostFsRoot {
  /** `<source>~` multi-Host scope prefix, or `""` for the primary Host. */
  scope: string;
  /** `posix` for `/`; otherwise the lower-case Windows drive letter. */
  root: string;
}

/** Returns the `<source>~` scope prefix of a (possibly scoped) ID, or `""` when unscoped. */
export function workspaceIdScope(id: string | null | undefined): string {
  if (!id) return "";
  const tilde = id.indexOf("~");
  return tilde > 0 ? id.slice(0, tilde + 1) : "";
}

export function parseHostFsWorkspaceId(workspaceId: string | null | undefined): HostFsRoot | null {
  if (!workspaceId) return null;
  const scope = workspaceIdScope(workspaceId);
  const tail = workspaceId.slice(scope.length);
  if (!tail.startsWith(HOST_FS_WORKSPACE_PREFIX)) return null;
  const rest = tail.slice(HOST_FS_WORKSPACE_PREFIX.length);
  if (rest === POSIX_ROOT_TAIL) return { scope, root: "posix" };
  if (/^[a-z]$/.test(rest)) return { scope, root: rest };
  return null;
}

export function isHostFsWorkspaceId(workspaceId: string | null | undefined): boolean {
  return parseHostFsWorkspaceId(workspaceId) !== null;
}

/** Absolute root directory of a Host filesystem workspace (`/` or `C:/`). */
export function hostFsRootPath(root: string): string {
  return root === "posix" ? "/" : `${root.toUpperCase()}:/`;
}

/**
 * Maps an absolute Host path to its Host filesystem workspace ID and root-relative POSIX path.
 * `scopeFrom` is any ID from the same Host (for example the active Workspace) whose scope is reused.
 */
export function hostFsLocation(
  absPath: string,
  scopeFrom?: string | null,
): { workspaceId: string; path: string; root: string } | null {
  const norm = absPath.trim().replace(/\\/g, "/");
  const scope = workspaceIdScope(scopeFrom);
  const drive = /^([A-Za-z]):\/(.*)$/.exec(norm);
  const root = drive ? (drive[1] as string).toLowerCase() : norm.startsWith("/") ? "posix" : null;
  const rest = drive ? (drive[2] as string) : norm;
  if (!root) return null;
  const segs: string[] = [];
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      segs.pop();
      continue;
    }
    segs.push(seg);
  }
  if (segs.length === 0) return null;
  const tail = root === "posix" ? POSIX_ROOT_TAIL : root;
  return { workspaceId: `${scope}${HOST_FS_WORKSPACE_PREFIX}${tail}`, path: segs.join("/"), root };
}

/** Absolute Host path for a root-relative path inside a Host filesystem workspace. */
export function hostFsAbsolutePath(workspaceId: string, relPath: string): string | null {
  const parsed = parseHostFsWorkspaceId(workspaceId);
  if (!parsed) return null;
  return `${hostFsRootPath(parsed.root)}${relPath.replace(/^\/+/, "")}`;
}
