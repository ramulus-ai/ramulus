// Built-in Git snapshot store for global Knowledge directories and stripped-GIT_* helpers.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { KnowledgeHistoryEntry } from "@ramulus/core";

const knowledgeGitEnvStorage = new AsyncLocalStorage<NodeJS.ProcessEnv>();

/** Scopes a resolved runtime environment (including managed git on PATH) to nested Knowledge Git calls. */
export function withKnowledgeGitEnv<T>(env: NodeJS.ProcessEnv | undefined, fn: () => T): T {
  if (!env) return fn();
  return knowledgeGitEnvStorage.run(env, fn);
}

function cleanGitEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = baseEnv ?? knowledgeGitEnvStorage.getStore() ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function runGit(
  cwd: string,
  args: readonly string[],
  baseEnv?: NodeJS.ProcessEnv,
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      env: cleanGitEnv(baseEnv),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 12 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message ?? "") };
  }
}

export function findGitTopLevel(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const res = runGit(dir, ["rev-parse", "--show-toplevel"]);
  return res.ok ? resolve(res.stdout.trim()) : null;
}

/** Ensures `<dataDir>/knowledge` is initialized as a built-in local Git repo for automatic snapshots. */
export function ensureBuiltInGitRepo(knowledgeRoot: string): boolean {
  mkdirSync(knowledgeRoot, { recursive: true });
  const existing = findGitTopLevel(knowledgeRoot);
  if (!existing || resolve(existing) !== resolve(knowledgeRoot)) {
    const init = runGit(knowledgeRoot, ["init", "-q"]);
    if (!init.ok) return false;
    runGit(knowledgeRoot, ["config", "user.name", "Ramulus"]);
    runGit(knowledgeRoot, ["config", "user.email", "ramulus@local"]);
  }
  runGit(knowledgeRoot, ["config", "core.quotepath", "false"]);
  runGit(knowledgeRoot, ["config", "commit.gpgsign", "false"]);
  runGit(knowledgeRoot, ["config", "tag.gpgsign", "false"]);
  return true;
}

function pathspecFor(gitRoot: string, subDir: string): string {
  const rel = relative(gitRoot, subDir).replace(/\\/g, "/");
  return rel && rel !== "." && !rel.startsWith("..") ? rel : ".";
}

function hasChangesInPath(gitRoot: string, pathspec: string): boolean {
  const st = runGit(gitRoot, ["status", "--porcelain", "--", pathspec]);
  return st.ok && st.stdout.trim().length > 0;
}

/**
 * Two-commit safety boundary step 1: before an AI write runs, snapshot any uncommitted human edits
 * so rolling back an AI action never loses human-authored changes.
 */
export function commitHumanCheckpointIfDirty(gitRoot: string, subDir: string, sourceId: string): string | null {
  const spec = pathspecFor(gitRoot, subDir);
  if (!hasChangesInPath(gitRoot, spec)) return null;
  runGit(gitRoot, ["add", "-A", "--", spec]);
  const msg = `chore(knowledge): human checkpoint before AI update\n\nRamulus-Action: human.checkpoint\nRamulus-Source: ${sourceId}`;
  const committed = runGit(gitRoot, ["commit", "-q", "-m", msg, "--", spec]);
  if (!committed.ok) return null;
  const head = runGit(gitRoot, ["rev-parse", "HEAD"]);
  return head.ok ? head.stdout.trim() : null;
}

/**
 * Two-commit safety boundary step 2: record a structured local Git snapshot commit after an AI write.
 */
export function commitAiAction(
  gitRoot: string,
  subDir: string,
  meta: { action: string; sourceId: string; summary: string; agentId?: string | null },
): string | null {
  const spec = pathspecFor(gitRoot, subDir);
  if (!hasChangesInPath(gitRoot, spec)) return null;
  runGit(gitRoot, ["add", "-A", "--", spec]);
  const trailers = [
    `Ramulus-Action: ${meta.action}`,
    `Ramulus-Source: ${meta.sourceId}`,
    ...(meta.agentId ? [`Ramulus-Agent: ${meta.agentId}`] : []),
  ].join("\n");
  const msg = `${meta.summary}\n\n${trailers}`;
  const committed = runGit(gitRoot, ["commit", "-q", "-m", msg, "--", spec]);
  if (!committed.ok) return null;
  const head = runGit(gitRoot, ["rev-parse", "HEAD"]);
  return head.ok ? head.stdout.trim() : null;
}

const execGit = promisify(execFile);

export async function listKnowledgeGitHistory(
  sourceRoot: string,
  managedRoot: string | null,
  limit = 30,
  signal?: AbortSignal,
): Promise<KnowledgeHistoryEntry[]> {
  const spec = managedRoot ? relative(managedRoot, sourceRoot) : "";
  if (isAbsolute(spec) || spec === ".." || spec.startsWith(`..${sep}`)) return [];
  let output: string;
  try {
    ({ stdout: output } = await execGit(
      "git",
      [
        "--literal-pathspecs",
        // A missing managed repository must not search parent directories.
        ...(managedRoot ? ["--git-dir=.git", "--work-tree=."] : []),
        "log",
        `-${Math.max(1, Math.min(100, limit))}`,
        "--format=%x00/commit%x00%H%x00%h%x00%s%x00%ct%x00%an%x00%B",
        "--name-only",
        "-z",
        "--root",
        "--diff-merges=dense-combined",
        "--no-show-signature",
        "--no-ext-diff",
        "--no-textconv",
        "--",
        spec.split(sep).join("/") || ".",
      ],
      {
        cwd: managedRoot ?? sourceRoot,
        env: cleanGitEnv(),
        signal,
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 12 * 1024 * 1024,
      },
    ));
  } catch (err) {
    if (signal?.aborted) throw err;
    return [];
  }
  const entries: KnowledgeHistoryEntry[] = [];
  // Git writes relative paths, so the slash-prefixed field can only be a commit marker.
  for (const record of output.split("\0/commit\0").slice(1)) {
    const [commit, shortCommit, subject, ctStr, author, body, ...paths] = record.split("\0");
    if (!commit || !shortCommit) continue;
    const action = /^Ramulus-Action:\s*(.+)$/m.exec(body ?? "")?.[1]?.trim() ?? null;
    const agentId = /^Ramulus-Agent:\s*(.+)$/m.exec(body ?? "")?.[1]?.trim() ?? null;
    // A regular diff prefixes its first path with one LF. A combined diff uses a NUL separator.
    if (paths[0]?.startsWith("\n")) paths[0] = paths[0].slice(1);
    entries.push({
      commit,
      shortCommit,
      subject: subject ?? "",
      timestamp: (Number.parseInt(ctStr ?? "0", 10) || 0) * 1000,
      author: author ?? "Ramulus",
      action,
      agentId,
      files: paths.filter(Boolean),
    });
  }
  return entries;
}

/**
 * Restores a Knowledge source subdirectory to a prior commit snapshot safely:
 * checkpoints any current dirty edits first, restores files from `<commit>`, then commits the rollback.
 */
export function rollbackKnowledgeToCommit(
  gitRoot: string,
  subDir: string,
  sourceId: string,
  commit: string,
): { ok: boolean; newCommit: string | null; error?: string } {
  const verify = runGit(gitRoot, ["rev-parse", "--verify", `${commit}^{commit}`]);
  if (!verify.ok) return { ok: false, newCommit: null, error: `Unknown commit: ${commit}` };
  const resolvedCommit = verify.stdout.trim();
  const spec = pathspecFor(gitRoot, subDir);

  commitHumanCheckpointIfDirty(gitRoot, subDir, sourceId);

  // Restore exact snapshot of pathspec from resolvedCommit (including deleting files added after it).
  const restore = runGit(gitRoot, ["checkout", resolvedCommit, "--", spec]);
  if (!restore.ok) {
    return { ok: false, newCommit: null, error: restore.stderr.trim() || "git checkout failed" };
  }
  // Remove files created after target commit inside pathspec.
  const currentList = runGit(gitRoot, ["ls-files", "--", spec]);
  const targetList = runGit(gitRoot, ["ls-tree", "-r", "--name-only", resolvedCommit, "--", spec]);
  if (currentList.ok && targetList.ok) {
    const keep = new Set(targetList.stdout.split(/\r?\n/).filter(Boolean));
    const toRemove = currentList.stdout.split(/\r?\n/).filter((f) => f && !keep.has(f));
    if (toRemove.length > 0) {
      runGit(gitRoot, ["rm", "-qf", "--", ...toRemove]);
    }
  }

  const newCommit = commitAiAction(gitRoot, subDir, {
    action: "knowledge.rollback",
    sourceId,
    summary: `revert(knowledge): rollback ${sourceId} to ${resolvedCommit.slice(0, 7)}`,
  });
  return { ok: true, newCommit };
}

// ── Target repository Git inspection helpers ──────────────────────────────────

export function getWorkspaceHeadCommit(workspaceRoot: string): string | null {
  const res = runGit(workspaceRoot, ["rev-parse", "--short=12", "HEAD"]);
  return res.ok ? res.stdout.trim() || null : null;
}
