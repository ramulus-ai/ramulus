import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseGitConfigGitHub, type WorkspaceGitTopology } from "@ramulus/core";
import type { WorkspaceDetails, WorkspaceDirectory } from "../application/ports.ts";

export const resolveWorkspaceDirectory: WorkspaceDirectory = (path) => {
  if (!isAbsolute(path)) return { status: "relative" };
  try {
    const resolved = realpathSync(path);
    if (statSync(resolved).isDirectory()) return { status: "available", path: resolved };
  } catch {
    return { status: "unavailable" };
  }
  return { status: "unavailable" };
};

function repoKeyFromCommonDir(gitCommonDir: string): string {
  return createHash("sha256").update(gitCommonDir).digest("hex").slice(0, 16);
}

function resolveRefCommit(commonDir: string, refPath: string): string | null {
  try {
    const direct = join(commonDir, refPath);
    if (existsSync(direct)) {
      const sha = readFileSync(direct, "utf8").trim();
      if (/^[a-f0-9]{7,40}$/i.test(sha)) return sha;
    }
    const packed = join(commonDir, "packed-refs");
    if (existsSync(packed)) {
      for (const line of readFileSync(packed, "utf8").split("\n")) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refPath && sha) return sha;
      }
    }
  } catch {
    return null;
  }
  return null;
}

const noCheckout = { branch: null, primary: false, worktree: false, git: null };
const unavailable = { ...noCheckout, unavailable: "Directory does not exist or is inaccessible" };

type WorkspaceDetailsValue = ReturnType<WorkspaceDetails>;

interface WorkspaceDetailsProbe {
  details: WorkspaceDetailsValue;
  headPath: string | null;
  headSig: string | null;
  configPath: string | null;
  configSig: string | null;
}

function statSig(filePath: string): string | null {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return null;
  }
}

function readDirectGitAt(repoDir: string): {
  branch: string | null;
  primary: boolean;
  worktree: boolean;
  git: WorkspaceGitTopology | null;
  headPath: string | null;
  headSig: string | null;
  configPath: string | null;
  configSig: string | null;
} | null {
  const dotGit = join(repoDir, ".git");
  try {
    const entry = statSync(dotGit);
    const worktree = entry.isFile();
    const ref = worktree ? /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim() : null;
    if (worktree && !ref) return null;
    const resolvedGitTarget = ref ? resolve(repoDir, ref) : dotGit;
    let gitDirectory: string;
    try {
      gitDirectory = realpathSync(resolvedGitTarget);
    } catch {
      // Primary repo was moved or deleted, leaving an orphaned linked-worktree `.git` pointer file.
      // Preserve `worktree: true` so cleanup and 1-click worktree deletion still recognize and remove it.
      if (worktree && /[\\/]worktrees[\\/][^\\/]+$/.test(resolvedGitTarget)) {
        return {
          branch: null,
          primary: false,
          worktree: true,
          git: null,
          headPath: null,
          headSig: null,
          configPath: null,
          configSig: null,
        };
      }
      return null;
    }
    let gitCommonDir = gitDirectory;
    const commonFile = join(gitDirectory, "commondir");
    if (worktree && existsSync(commonFile)) {
      const relCommon = readFileSync(commonFile, "utf8").trim();
      if (relCommon) gitCommonDir = realpathSync(resolve(gitDirectory, relCommon));
    } else if (worktree && /[\\/]worktrees[\\/][^\\/]+$/.test(gitDirectory)) {
      gitCommonDir = realpathSync(resolve(gitDirectory, "..", ".."));
    }
    const headPath = join(gitDirectory, "HEAD");
    const headSig = statSig(headPath);
    const head = readFileSync(headPath, "utf8").trim();
    const refMatch = /^ref:\s*(refs\/heads\/(.+))$/.exec(head);
    const detached = !refMatch;
    const branch = refMatch?.[2] ?? head.slice(0, 7);
    const headCommit = refMatch?.[1]
      ? resolveRefCommit(gitCommonDir, refMatch[1])
      : /^[a-f0-9]{7,40}$/i.test(head)
        ? head
        : null;
    const configPath = join(gitCommonDir, "config");
    const configSig = statSig(configPath);
    let github = null;
    if (configSig !== null) {
      try {
        github = parseGitConfigGitHub(readFileSync(configPath, "utf8"));
      } catch {
        github = null;
      }
    }
    const primaryPath = dirname(gitCommonDir);
    return {
      branch,
      primary: entry.isDirectory(),
      worktree,
      git: {
        gitCommonDir,
        repoKey: repoKeyFromCommonDir(gitCommonDir),
        primaryPath,
        headCommit,
        detached,
        github,
      },
      headPath,
      headSig,
      configPath,
      configSig,
    };
  } catch {
    return null;
  }
}

function readWorkspaceDetailsProbe(path: string): WorkspaceDetailsProbe {
  try {
    accessSync(path, constants.R_OK | constants.X_OK);
    if (!statSync(path).isDirectory()) {
      return { details: unavailable, headPath: null, headSig: null, configPath: null, configSig: null };
    }
  } catch {
    return { details: unavailable, headPath: null, headSig: null, configPath: null, configSig: null };
  }

  const direct = readDirectGitAt(path);
  if (direct) {
    return {
      details: {
        branch: direct.branch,
        primary: direct.primary,
        worktree: direct.worktree,
        git: direct.git,
        unavailable: null,
      },
      headPath: direct.headPath,
      headSig: direct.headSig,
      configPath: direct.configPath,
      configSig: direct.configSig,
    };
  }

  // Bounded upward statSync walk (<= 8 levels, zero subprocesses) for monorepo subpackages.
  let cur = dirname(path);
  for (let depth = 0; depth < 8; depth++) {
    if (!cur || cur === path) break;
    const enclosing = readDirectGitAt(cur);
    if (enclosing?.git) {
      const rel = relative(cur, path).replaceAll("\\", "/");
      return {
        details: {
          branch: enclosing.branch,
          primary: false,
          worktree: false,
          git: {
            ...enclosing.git,
            enclosingRepoRoot: cur,
            repoSubpath: rel || null,
          },
          unavailable: null,
        },
        headPath: enclosing.headPath,
        headSig: enclosing.headSig,
        configPath: enclosing.configPath,
        configSig: enclosing.configSig,
      };
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return {
    details: { ...noCheckout, unavailable: null },
    headPath: null,
    headSig: null,
    configPath: null,
    configSig: null,
  };
}

/** Availability and checkout details reflect the current Host filesystem on each read. */
export const readWorkspaceDetails: WorkspaceDetails = (path) => readWorkspaceDetailsProbe(path).details;

export interface WorkspaceMetadataCache {
  read: WorkspaceDetails;
  invalidate(path?: string): void;
  invalidateAll(): void;
}

const MAX_METADATA_CACHE_ENTRIES = 512;

/**
 * Caches Workspace Git/availability metadata per path, validated via a zero-syscall `hotHitMs`
 * window (when configured), fast `.git/HEAD` stat checks within `ttlMs`, and explicit invalidation
 * on worktree/git mutations.
 */
export function createWorkspaceMetadataCache(
  ttlMs = 2_000,
  now: () => number = Date.now,
  hotHitMs = 0,
): WorkspaceMetadataCache {
  const entries = new Map<string, WorkspaceDetailsProbe & { at: number }>();

  const read: WorkspaceDetails = (path) => {
    const ts = now();
    const cached = entries.get(path);
    if (cached) {
      const age = ts - cached.at;
      if (hotHitMs > 0 && age >= 0 && age < hotHitMs) {
        entries.delete(path);
        entries.set(path, cached);
        return cached.details;
      }
      if (age < ttlMs) {
        const valid =
          cached.headPath !== null
            ? statSig(cached.headPath) === cached.headSig &&
              (cached.configPath === null || statSig(cached.configPath) === cached.configSig)
            : cached.details.unavailable !== null
              ? statSig(path) === null
              : statSig(join(path, ".git")) === null;
        if (valid) {
          entries.delete(path);
          entries.set(path, cached);
          return cached.details;
        }
      }
    }
    const fresh = readWorkspaceDetailsProbe(path);
    entries.delete(path);
    entries.set(path, { ...fresh, at: ts });
    while (entries.size > MAX_METADATA_CACHE_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    return fresh.details;
  };

  return {
    read,
    invalidate(path?: string) {
      if (!path) {
        entries.clear();
        return;
      }
      const existing = entries.get(path);
      const commonDir = existing?.details.git?.gitCommonDir ?? null;
      entries.delete(path);
      if (commonDir) {
        for (const [k, v] of [...entries.entries()]) {
          if (v.details.git?.gitCommonDir === commonDir) entries.delete(k);
        }
      }
    },
    invalidateAll() {
      entries.clear();
    },
  };
}
