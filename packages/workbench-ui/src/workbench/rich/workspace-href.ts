// Shared workspace path & location resolver for Markdown links, images, inline code refs,
// tool call locations, and cross-worktree navigation:
// parses `file://`, editor deep-links (`vscode://file/...`, `grok://file/...`, `cursor://file/...`), workspace-relative,
// workspace-absolute, `../` sibling-worktree, and `~/` paths along with `:line[:col][-endLine]`,
// `#Lline[Ccol][-LendLine]`, `?line=`, and `#heading-anchor` targets.

import { workspaceIdScope } from "@ramulus/core";

export interface FileLocationRange {
  line?: number;
  col?: number;
  endLine?: number;
  anchor?: string;
}

export type ResolvedWorkspaceHref =
  | ({ kind: "relative"; path: string } & FileLocationRange)
  | ({ kind: "external-local"; path: string } & FileLocationRange)
  | { kind: "none" };

export interface WorkspacePathCandidate {
  id: string;
  path: string;
  hostId?: string | undefined;
  repoKey?: string | null | undefined;
  branch?: string | null | undefined;
  name?: string | undefined;
  archived?: boolean | undefined;
}

export type ResolvedFileTarget =
  | ({
      kind: "workspace";
      workspaceId: string;
      path: string;
      crossWorkspace: boolean;
      isSiblingWorktree: boolean;
    } & FileLocationRange)
  | ({
      kind: "external-local";
      absPath: string;
    } & FileLocationRange)
  | { kind: "none" };

const OS_ABSOLUTE_PREFIX_RE =
  /^\/(?:Users|home|tmp|var|private|opt|etc|Volumes|mnt|root|Applications|System|Library|usr|bin|sbin|proc|dev|run)\//;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//;
const EDITOR_FILE_SCHEME_RE = /^(?:vscode|vscode-insiders|grok|cursor|windsurf|vscodium|zed|idea):\/\/file\//i;
const FORBIDDEN_OR_NON_FILE_SCHEMES = new Set([
  "http",
  "https",
  "mailto",
  "tel",
  "sms",
  "data",
  "javascript",
  "vbscript",
  "blob",
  "about",
  "ftp",
  "ftps",
  "ssh",
  "git",
  "ramulus",
]);

function safeDecodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizeSlashes(input: string): string {
  return input.replace(/\\/g, "/");
}

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function compactLocation(loc: {
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  anchor?: string | undefined;
}): FileLocationRange {
  const out: FileLocationRange = {};
  if (loc.line !== undefined) out.line = loc.line;
  if (loc.col !== undefined) out.col = loc.col;
  if (loc.endLine !== undefined && (loc.line === undefined || loc.endLine >= loc.line)) {
    out.endLine = loc.endLine;
  }
  if (loc.anchor) out.anchor = loc.anchor;
  return out;
}

function parseHashLocation(hash: string): FileLocationRange {
  if (!hash || hash === "#") return {};
  const body = hash.slice(1);
  // GitHub / VS Code line fragments: `#L12`, `#L12-L20`, `#L12-20`, `#L12C4`, `#L12C4-L20C8`
  const lineFrag = /^L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(body);
  if (lineFrag?.[1]) {
    return compactLocation({
      line: positiveInt(lineFrag[1]),
      col: positiveInt(lineFrag[2]),
      endLine: positiveInt(lineFrag[3]),
    });
  }
  // `#line=12` or `#line=12-20`
  const eqFrag = /^line=(\d+)(?:-(\d+))?$/i.exec(body);
  if (eqFrag?.[1]) {
    return compactLocation({
      line: positiveInt(eqFrag[1]),
      endLine: positiveInt(eqFrag[2]),
    });
  }
  // Bare numeric fragment `#12`
  if (/^\d+$/.test(body)) {
    return compactLocation({ line: positiveInt(body) });
  }
  const decoded = safeDecodePath(body).trim();
  return decoded ? { anchor: decoded } : {};
}

function parseQueryLocation(query: string): FileLocationRange {
  if (!query || query === "?") return {};
  try {
    const params = new URLSearchParams(query.slice(1));
    const line = positiveInt(params.get("line") ?? params.get("l") ?? undefined);
    const col = positiveInt(params.get("col") ?? params.get("column") ?? params.get("c") ?? undefined);
    const endLine = positiveInt(params.get("endLine") ?? params.get("end") ?? undefined);
    return compactLocation({ line, col, endLine });
  } catch {
    return {};
  }
}

/**
 * Splits trailing `:line`, `:line:col`, `:line-endLine`, or `:line:col-endLine:endCol`
 * from a file path while preserving Windows drive prefixes (`C:/...`).
 */
export function splitColonLocation(rawPath: string): { path: string; location: FileLocationRange } {
  const m = /:(\d+)(?::(\d+))?(?:-(\d+)(?::\d+)?)?$/.exec(rawPath);
  if (!m?.[1]) return { path: rawPath, location: {} };
  const base = rawPath.slice(0, m.index);
  // Reject empty prefix or bare Windows drive letter like `C:`.
  if (!base || /^[A-Za-z]$/.test(base) || base.endsWith("/")) {
    return { path: rawPath, location: {} };
  }
  return {
    path: base,
    location: compactLocation({
      line: positiveInt(m[1]),
      col: positiveInt(m[2]),
      endLine: positiveInt(m[3]),
    }),
  };
}

function stripLocationSuffixes(raw: string): { path: string; location: FileLocationRange } {
  const hashIdx = raw.indexOf("#");
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : "";
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const queryIdx = withoutHash.indexOf("?");
  const query = queryIdx >= 0 ? withoutHash.slice(queryIdx) : "";
  const withoutQuery = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;

  const hashLoc = parseHashLocation(hash);
  const queryLoc = parseQueryLocation(query);
  const { path: cleanPath, location: colonLoc } = splitColonLocation(withoutQuery);

  // Precedence: explicit colon location > hash line > query line; preserve non-line anchor when present.
  const merged = compactLocation({
    line: colonLoc.line ?? hashLoc.line ?? queryLoc.line,
    col: colonLoc.col ?? hashLoc.col ?? queryLoc.col,
    endLine: colonLoc.endLine ?? hashLoc.endLine ?? queryLoc.endLine,
    anchor: hashLoc.anchor,
  });
  return { path: cleanPath, location: merged };
}

/**
 * Returns true when `raw` looks like a non-file URI scheme (http:, mailto:, javascript:, etc.),
 * while explicitly allowing file paths with `:line` suffixes like `README.md:41` and Windows drives (`C:/...`).
 */
export function isNonFileUriScheme(raw: string): boolean {
  const norm = normalizeSlashes(raw.trim());
  if (!norm || WINDOWS_DRIVE_RE.test(norm)) return false;
  if (/^file:\/\//i.test(norm) || EDITOR_FILE_SCHEME_RE.test(norm)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(norm)) return true;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(norm);
  if (!schemeMatch?.[1]) return false;
  const scheme = schemeMatch[1].toLowerCase();
  const rest = schemeMatch[2] ?? "";
  if (FORBIDDEN_OR_NON_FILE_SCHEMES.has(scheme)) return true;
  // `README.md:41`, `index.ts:181:4`, `Makefile:10-20` -> file path with line suffix, NOT a URI scheme.
  if (/^\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:[?#].*)?$/.test(rest)) return false;
  return true;
}

/**
 * Checks whether a Markdown `<a href>` is a safe local file reference that DOMPurify would
 * otherwise strip (e.g. `file:///...`, `vscode://file/...`, or `README.md:41`).
 */
export function isSafeLocalFileHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return false;
  if (/^file:\/\//i.test(trimmed) || EDITOR_FILE_SCHEME_RE.test(trimmed)) return true;
  if (isNonFileUriScheme(trimmed)) return false;
  const norm = normalizeSlashes(trimmed);
  if (WINDOWS_DRIVE_RE.test(norm)) return true;
  // Relative/bare file path carrying a `:line` suffix (e.g. `README.md:41`, `packages/engine/src/index.ts:181`).
  return /^[^:\s]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:[?#].*)?$/.test(norm);
}

function collapseRelativeSegments(rawPath: string): string | null {
  const segs: string[] = [];
  for (const seg of rawPath.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (segs.length === 0) return null;
      segs.pop();
    } else {
      segs.push(seg);
    }
  }
  return segs.join("/");
}

function normalizeAbsolutePosix(absPath: string): string {
  const norm = normalizeSlashes(absPath);
  const winDrive = /^([A-Za-z]:)(\/.*)?$/.exec(norm);
  // The server/share pair is a single Windows root. ".." cannot cross it.
  const share = /^\/\/[^/]+\/[^/]+(?=\/|$)/.exec(norm)?.[0];
  const prefix = share ? `${share}/` : winDrive ? `${winDrive[1]}/` : norm.startsWith("/") ? "/" : "";
  const rest = norm.slice(prefix.length);
  const segs: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      segs.pop();
    } else {
      segs.push(seg);
    }
  }
  return `${prefix}${segs.join("/")}`;
}

function canonicalizeMacPrivatePrefix(p: string): string {
  return p.startsWith("/private/tmp/") || p.startsWith("/private/var/") ? p.slice("/private".length) : p;
}

export function isWindowsWorkspace(path?: string | null): boolean {
  return !!path && /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path);
}

function stripWorkspacePrefix(absPath: string, workspacePath: string): string | null {
  const normWs = canonicalizeMacPrivatePrefix(normalizeSlashes(workspacePath).replace(/\/+$/, ""));
  if (!normWs) return null;
  const normAbs = canonicalizeMacPrivatePrefix(normalizeAbsolutePosix(absPath));
  const windows = isWindowsWorkspace(workspacePath);
  const wsLower = windows ? normWs.toLowerCase() : normWs;
  const absLower = windows ? normAbs.toLowerCase() : normAbs;
  if (absLower.startsWith(`${wsLower}/`)) {
    return normAbs.slice(normWs.length + 1);
  }
  return null;
}

function inferHomePrefix(workspacePath?: string | null): string | null {
  if (!workspacePath) return null;
  const norm = normalizeSlashes(workspacePath);
  const m = /^(\/(?:Users|home)\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?:\/|$)/.exec(norm);
  return m?.[1] ?? null;
}

function extractFileSchemePath(raw: string, workspacePath?: string | null): string | null {
  if (/^file:\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const windows = isWindowsWorkspace(workspacePath);
      if (/%2f/i.test(url.pathname) || (windows && /%5c/i.test(url.pathname))) return null;
      const path = decodeURIComponent(url.pathname);
      if (path.includes("\0")) return null;
      if (url.hostname) return windows ? `//${url.hostname}${path}` : null;
      if ((windows || !workspacePath) && /^\/[A-Za-z]:\//.test(path)) {
        return path.replace(/^\/(?:[a-z]:\/(?=[a-z]:\/))?/i, "");
      }
      return windows && !path.startsWith("//") ? null : path;
    } catch {
      return null;
    }
  }
  if (EDITOR_FILE_SCHEME_RE.test(raw)) {
    let filePath = raw.replace(EDITOR_FILE_SCHEME_RE, "/");
    filePath = safeDecodePath(filePath);
    if (/^\/[A-Za-z]:\//.test(filePath)) filePath = filePath.slice(1);
    return normalizeSlashes(filePath);
  }
  return null;
}

function resolveAgainstBaseFile(rawRel: string, baseFilePath?: string | null): string {
  if (!baseFilePath) return rawRel;
  const normBase = normalizeSlashes(baseFilePath).replace(/^\/+/, "");
  const slash = normBase.lastIndexOf("/");
  const baseDir = slash >= 0 ? normBase.slice(0, slash) : "";
  return baseDir ? `${baseDir}/${rawRel}` : rawRel;
}

export function resolveWorkspaceHref(
  rawHref: string,
  workspacePath?: string | null,
  baseFilePath?: string | null,
): ResolvedWorkspaceHref {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return { kind: "none" };

  // Handle `file://` and editor `vscode://file/...` URLs explicitly.
  if (/^file:\//i.test(trimmed) || EDITOR_FILE_SCHEME_RE.test(trimmed)) {
    const { path: stripped, location } = stripLocationSuffixes(trimmed);
    const filePath = extractFileSchemePath(stripped, workspacePath);
    if (!filePath) return { kind: "none" };
    if (workspacePath) {
      const rel = stripWorkspacePrefix(filePath, workspacePath);
      if (rel !== null) {
        const clean = collapseRelativeSegments(rel);
        if (clean) return { kind: "relative", path: clean, ...location };
      }
    }
    return { kind: "external-local", path: filePath, ...location };
  }

  // Ignore non-file URI schemes (`http:`, `https:`, `data:`, `mailto:`, `javascript:`, etc.),
  // while keeping Windows drive paths (`C:\...`) and bare `README.md:41` line references.
  if (isNonFileUriScheme(trimmed)) {
    return { kind: "none" };
  }

  const normSlashes = normalizeSlashes(trimmed);
  const { path: rawPath, location } = stripLocationSuffixes(normSlashes);
  // Trim the link syntax before decoding so an encoded space stays part of the filename.
  const decodedPath = safeDecodePath(rawPath.trim());
  const decoded = isWindowsWorkspace(workspacePath) ? decodedPath.replace(/^\/(?=[a-z]:\/)/i, "") : decodedPath;
  if (!decoded) return { kind: "none" };

  // Expand `~/...` when workspacePath reveals the user's home directory on this Host.
  if (decoded.startsWith("~/")) {
    const home = inferHomePrefix(workspacePath);
    if (home) {
      const expanded = normalizeAbsolutePosix(`${home}/${decoded.slice(2)}`);
      if (workspacePath) {
        const rel = stripWorkspacePrefix(expanded, workspacePath);
        if (rel !== null) {
          const clean = collapseRelativeSegments(rel);
          if (clean) return { kind: "relative", path: clean, ...location };
        }
      }
      return { kind: "external-local", path: expanded, ...location };
    }
    return { kind: "external-local", path: decoded, ...location };
  }

  // Absolute path: first check whether it lies inside the active workspace.
  if (decoded.startsWith("/") || WINDOWS_DRIVE_RE.test(decoded)) {
    if (workspacePath) {
      const rel = stripWorkspacePrefix(decoded, workspacePath);
      if (rel !== null) {
        const clean = collapseRelativeSegments(rel);
        if (clean) return { kind: "relative", path: clean, ...location };
      }
    }
    // If it matches an OS filesystem root (e.g. `/tmp/...`, `/Users/...`, `C:/...`), treat as outside-workspace local path.
    if (WINDOWS_DRIVE_RE.test(decoded) || OS_ABSOLUTE_PREFIX_RE.test(decoded)) {
      return { kind: "external-local", path: normalizeAbsolutePosix(decoded), ...location };
    }
    // Otherwise treat root-relative Markdown paths like `/assets/diagram.png` as workspace-root-relative.
    const clean = collapseRelativeSegments(decoded.slice(1));
    if (!clean) return { kind: "none" };
    return { kind: "relative", path: clean, ...location };
  }

  // Relative path inside workspace (optionally resolved relative to `baseFilePath`).
  const combined = resolveAgainstBaseFile(decoded, baseFilePath);
  const clean = collapseRelativeSegments(combined);
  if (!clean) return { kind: "external-local", path: decoded, ...location };
  return { kind: "relative", path: clean, ...location };
}

/**
 * Resolves a file href across the active workspace AND same-Host sibling worktrees / registered workspaces.
 * Never crosses Host boundaries (`ws.hostId !== activeHostId`).
 */
export function resolveFileTarget(options: {
  href: string;
  activeWorkspaceId?: string | null | undefined;
  activeWorkspacePath?: string | null | undefined;
  baseFilePath?: string | null | undefined;
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
}): ResolvedFileTarget {
  const { href, activeWorkspaceId, baseFilePath, workspaces } = options;
  const activeWs = activeWorkspaceId && workspaces ? workspaces.find((w) => w.id === activeWorkspaceId) : undefined;
  const activeWorkspacePath = options.activeWorkspacePath ?? activeWs?.path ?? null;

  const base = resolveWorkspaceHref(href, activeWorkspacePath, baseFilePath);
  if (base.kind === "none") return { kind: "none" };

  const loc = compactLocation(base);

  if (base.kind === "relative") {
    if (!activeWorkspaceId) return { kind: "none" };
    return {
      kind: "workspace",
      workspaceId: activeWorkspaceId,
      path: base.path,
      crossWorkspace: false,
      isSiblingWorktree: false,
      ...loc,
    };
  }

  // External-local path: resolve `../` escapes against `activeWorkspacePath` when available.
  let absPath = base.path;
  if (!absPath.startsWith("/") && !WINDOWS_DRIVE_RE.test(absPath) && !absPath.startsWith("~/") && activeWorkspacePath) {
    const anchored = resolveAgainstBaseFile(absPath, baseFilePath);
    absPath = normalizeAbsolutePosix(`${activeWorkspacePath.replace(/\/+$/, "")}/${anchored}`);
  } else if (absPath.startsWith("~/")) {
    const home =
      inferHomePrefix(activeWorkspacePath) ??
      workspaces?.map((w) => inferHomePrefix(w.path)).find((h): h is string => Boolean(h)) ??
      null;
    if (home) absPath = normalizeAbsolutePosix(`${home}/${absPath.slice(2)}`);
  }

  return resolveAbsoluteFileTarget(absPath, activeWorkspaceId, workspaces, loc);
}

/** Match decoded absolute filenames directly, without interpreting URL or Markdown delimiters. */
export function resolveAbsoluteFileTarget(
  absPath: string,
  activeWorkspaceId?: string | null,
  workspaces?: readonly WorkspacePathCandidate[] | null,
  loc: FileLocationRange = {},
): ResolvedFileTarget {
  const activeWs = workspaces?.find((w) => w.id === activeWorkspaceId);
  // Match against same-Host registered workspaces (longest path prefix wins; non-archived and sibling worktrees preferred).
  if (workspaces?.length && (absPath.startsWith("/") || WINDOWS_DRIVE_RE.test(absPath))) {
    const activeHostId = activeWs?.hostId;
    const activeRepoKey = activeWs?.repoKey ?? null;
    const activeSourcePrefix = workspaceIdScope(activeWorkspaceId);

    let best: { ws: WorkspacePathCandidate; rel: string; score: number } | null = null;
    for (const candidate of workspaces) {
      if (!candidate.path) continue;
      // Enforce same-Host boundary: never resolve a path on Host A to a workspace on Host B.
      if (activeHostId && candidate.hostId && candidate.hostId !== activeHostId) continue;
      if (workspaceIdScope(candidate.id) !== activeSourcePrefix) continue;

      const rel = stripWorkspacePrefix(absPath, candidate.path);
      if (rel === null) continue;
      const clean = collapseRelativeSegments(rel);
      if (!clean) continue;

      const isSibling = Boolean(activeRepoKey && candidate.repoKey && candidate.repoKey === activeRepoKey);
      const score =
        candidate.path.length * 10 +
        (candidate.archived ? 0 : 4) +
        (candidate.id === activeWorkspaceId ? 3 : 0) +
        (isSibling ? 2 : 0);
      if (!best || score > best.score) {
        best = { ws: candidate, rel: clean, score };
      }
    }

    if (best) {
      const isSiblingWorktree = Boolean(
        best.ws.id !== activeWorkspaceId && activeRepoKey && best.ws.repoKey && best.ws.repoKey === activeRepoKey,
      );
      return {
        kind: "workspace",
        workspaceId: best.ws.id,
        path: best.rel,
        crossWorkspace: best.ws.id !== activeWorkspaceId,
        isSiblingWorktree,
        ...loc,
      };
    }
  }

  // Host filesystem IDs represent local roots and drive letters only.
  if (absPath.startsWith("//")) return { kind: "none" };
  return { kind: "external-local", absPath, ...loc };
}

/**
 * Parses a loose `path:line[:col][-endLine]` or `path#Lline` string (e.g. from report findings
 * or stale tab keys) without rejecting valid workspace paths.
 */
export function parsePathWithLocation(raw: string): { path: string; location: FileLocationRange } {
  const trimmed = raw.trim();
  if (!trimmed) return { path: "", location: {} };
  const { path, location } = stripLocationSuffixes(normalizeSlashes(trimmed));
  return { path: safeDecodePath(path).trim(), location };
}
