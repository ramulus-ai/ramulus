// Universal per-turn workspace file checkpoints and 1-click undo (works on both Git and non-Git workspaces).
// Blobs are content-addressed under <dataDir>/checkpoints/<sha256[0..2]>/<sha256> (max 20 MB per file).
// Metadata lives in SQLite `turn_checkpoints`.
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type CheckpointFileChange,
  type CheckpointRevertConflict,
  type CheckpointRevertResult,
  normalizeRelativePath,
  type TurnCheckpoint,
} from "@ramulus/core";
import type { Db } from "../storage/db.ts";
import { newId } from "../util/ids.ts";

const MAX_CHECKPOINT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB

export class CheckpointError extends Error {
  readonly status: 400 | 403 | 404 | 409;
  readonly code: string;
  constructor(status: 400 | 403 | 404 | 409, code: string, message: string) {
    super(message);
    this.name = "CheckpointError";
    this.status = status;
    this.code = code;
  }
}

interface CheckpointRow {
  id: string;
  agent_id: string;
  workspace_id: string;
  turn_id: string;
  files_json: string;
  created_at: number;
  reverted_at: number | null;
}

interface TrackedFileEntry {
  relPosix: string;
  absPath: string;
  existedBefore: boolean;
  beforeSha256: string | null;
  beforeSize: number | null;
}

export interface BeginTurnCheckpointParams {
  agentId: string;
  workspaceId: string;
  workspacePath: string;
  turnId: string;
}

export interface TurnCheckpointRecorder {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly realWorkspacePath: string;
  readonly turnId: string;
  captureBefore(absPath: string): Promise<void>;
  finalize(): Promise<TurnCheckpoint | null>;
}

function isInside(realRoot: string, target: string): boolean {
  const rel = relative(realRoot, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isGitMetadataPath(relPosix: string): boolean {
  return relPosix === ".git" || relPosix.startsWith(".git/");
}

function canonicalizePathSync(candidate: string): string | null {
  if (candidate.includes("\0")) return null;
  const normalized = resolve(candidate);
  const tail: string[] = [];
  let cur = normalized;

  while (true) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        // Resolve the symlink target so escape through a symlinked file or directory is detected.
        const real = realpathSync(cur);
        return tail.length > 0 ? join(real, ...tail.reverse()) : real;
      }
      const real = realpathSync(cur);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return null;
      const seg = cur.slice(parent.length).replace(/^[/\\]+/, "");
      if (seg) tail.push(seg);
      cur = parent;
    }
  }
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function hashFileAsync(
  absPath: string,
  expected?: Stats,
  copyTo?: FileHandle,
): Promise<{ sha256: string; size: number }> {
  const fh = await open(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const start = await fh.stat();
    if (!start.isFile() || (expected && !sameFile(start, expected))) throw new Error("Checkpoint file changed");
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let size = 0;
    while (size < start.size) {
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, start.size - size), null);
      if (!bytesRead) throw new Error("Checkpoint file changed");
      const data = chunk.subarray(0, bytesRead);
      hash.update(data);
      if (copyTo) await copyTo.writeFile(data);
      size += bytesRead;
    }
    if (!sameFile(start, await fh.stat()) || !sameFile(start, await lstat(absPath)))
      throw new Error("Checkpoint file changed");
    return { sha256: hash.digest("hex"), size };
  } finally {
    await fh.close();
  }
}

/**
 * Resolves a workspace-relative POSIX path for revert, enforcing canonical containment inside `realRoot`,
 * rejecting `.git` paths and any ancestor/target symlink escaping `realRoot`.
 */
async function resolveRevertTarget(realRoot: string, relPath: string): Promise<{ abs: string; rel: string } | null> {
  if (relPath.includes("\0")) return null;
  const norm = normalizeRelativePath(relPath);
  if (!norm || isGitMetadataPath(norm)) return null;
  const segments = norm.split("/");
  if (segments.some((s) => !s || s === "." || s === ".." || s.includes("\0"))) return null;

  let cur = realRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!seg) return null;
    cur = join(cur, seg);
    const st = await lstat(cur).catch(() => null);
    if (!st) break;
    if (st.isSymbolicLink()) {
      const target = await realpath(cur).catch(() => null);
      if (!target || !isInside(realRoot, target)) return null;
    } else if (!st.isDirectory()) {
      return null;
    }
  }

  const abs = join(realRoot, ...segments);
  if (!isInside(realRoot, abs) || abs === realRoot) return null;

  const targetStat = await lstat(abs).catch(() => null);
  if (targetStat?.isSymbolicLink()) {
    const targetReal = await realpath(abs).catch(() => null);
    if (!targetReal || !isInside(realRoot, targetReal)) return null;
  }

  return { abs, rel: norm };
}

function parseFiles(raw: string): CheckpointFileChange[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CheckpointFileChange[]) : [];
  } catch {
    return [];
  }
}

function toCheckpoint(row: CheckpointRow): TurnCheckpoint {
  return {
    id: row.id,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    turnId: row.turn_id,
    createdAt: row.created_at,
    revertedAt: row.reverted_at,
    files: parseFiles(row.files_json),
  };
}

export class CheckpointService {
  private readonly db: Db;
  private readonly root: string;
  private readonly now: () => number;

  constructor(db: Db, dataDir: string, now: () => number = Date.now) {
    this.db = db;
    this.root = join(dataDir, "checkpoints");
    this.now = now;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private blobPath(sha256: string): string {
    return join(this.root, sha256.slice(0, 2), sha256);
  }

  private readonly settling = new Map<string, Set<Promise<TurnCheckpoint | null>>>();

  async waitForSettled(agentId?: string): Promise<void> {
    const pending = agentId
      ? [...(this.settling.get(agentId) ?? [])]
      : [...this.settling.values()].flatMap((set) => [...set]);
    await Promise.allSettled(pending);
  }

  private async captureBlob(path: string, expected: Stats): Promise<string> {
    const tmp = join(this.root, newId("tmp"));
    const out = await open(tmp, "wx", 0o600);
    try {
      let sha256: string;
      try {
        ({ sha256 } = await hashFileAsync(path, expected, out));
      } finally {
        await out.close();
      }
      const target = this.blobPath(sha256);
      if (!existsSync(target)) {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await rename(tmp, target);
      }
      return sha256;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  beginTurn(params: BeginTurnCheckpointParams): TurnCheckpointRecorder {
    const realWorkspacePath = realpathSync(params.workspacePath);
    const entries = new Map<string, TrackedFileEntry>();
    const captures = new Map<string, Promise<void>>();
    let finalizing: Promise<TurnCheckpoint | null> | undefined;

    const captureBefore = async (rawPath: string): Promise<void> => {
      if (finalizing) return;
      const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realWorkspacePath, rawPath);
      const canonical = canonicalizePathSync(candidate);
      if (!canonical || canonical === realWorkspacePath || !isInside(realWorkspacePath, canonical)) {
        return;
      }
      const relPosix = relative(realWorkspacePath, canonical).split(sep).join("/");
      if (!relPosix || relPosix === "." || relPosix === ".." || relPosix.startsWith("../") || isAbsolute(relPosix)) {
        return;
      }
      if (isGitMetadataPath(relPosix)) return;

      // Idempotent per-turn capture: preserve the original pre-turn state from the first mutation.
      if (entries.has(relPosix)) return;

      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(canonical);
      } catch {
        st = null;
      }

      if (!st) {
        entries.set(relPosix, {
          relPosix,
          absPath: canonical,
          existedBefore: false,
          beforeSha256: null,
          beforeSize: null,
        });
        return;
      }

      if (!st.isFile()) return;
      if (st.size > MAX_CHECKPOINT_FILE_BYTES) return;

      const pending = captures.get(relPosix);
      if (pending) return pending;
      const size = st.size;
      const task = this.captureBlob(canonical, st)
        .then((sha256) => {
          entries.set(relPosix, {
            relPosix,
            absPath: canonical,
            existedBefore: true,
            beforeSha256: sha256,
            beforeSize: size,
          });
        })
        .finally(() => captures.delete(relPosix));
      captures.set(relPosix, task);
      return task;
    };

    const settle = async (): Promise<TurnCheckpoint | null> => {
      if (captures.size) await Promise.all(captures.values());

      const changes: CheckpointFileChange[] = [];
      const files: { entry: TrackedFileEntry; path: string; stat: Stats }[] = [];
      for (const entry of entries.values()) {
        // Re-verify canonical containment before inspecting post-turn disk state.
        const currentCanonical = canonicalizePathSync(join(realWorkspacePath, ...entry.relPosix.split("/")));
        if (!currentCanonical || !isInside(realWorkspacePath, currentCanonical)) continue;

        let st: ReturnType<typeof lstatSync> | null = null;
        try {
          st = lstatSync(currentCanonical);
        } catch {
          st = null;
        }

        if (!st) {
          if (!entry.existedBefore) continue; // Created and removed during the same turn -> net unchanged.
          changes.push({
            path: entry.relPosix,
            kind: "deleted",
            beforeSha256: entry.beforeSha256,
            afterSha256: null,
            beforeSize: entry.beforeSize,
            afterSize: null,
          });
          continue;
        }

        if (!st.isFile()) continue;
        files.push({ entry, path: currentCanonical, stat: st });
      }
      // Capture metadata for all files before yielding. A concurrent edit cannot become
      // the trusted after-image for a later undo. A null hash always requires a forced revert.
      for (const { entry, path, stat } of files) {
        const after = await hashFileAsync(path, stat).catch(() => ({ sha256: null, size: stat.size }));
        if (!entry.existedBefore) {
          changes.push({
            path: entry.relPosix,
            kind: "created",
            beforeSha256: null,
            afterSha256: after.sha256,
            beforeSize: null,
            afterSize: after.size,
          });
        } else if (after.sha256 !== entry.beforeSha256) {
          changes.push({
            path: entry.relPosix,
            kind: "modified",
            beforeSha256: entry.beforeSha256,
            afterSha256: after.sha256,
            beforeSize: entry.beforeSize,
            afterSize: after.size,
          });
        }
      }

      if (changes.length === 0) {
        return null;
      }

      changes.sort((a, b) => a.path.localeCompare(b.path));
      const checkpoint: TurnCheckpoint = {
        id: newId("cp"),
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        turnId: params.turnId,
        createdAt: this.now(),
        revertedAt: null,
        files: changes,
      };
      this.db
        .stmt<[string, string, string, string, string, number]>(
          `INSERT INTO turn_checkpoints (id, agent_id, workspace_id, turn_id, files_json, created_at, reverted_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          checkpoint.id,
          checkpoint.agentId,
          checkpoint.workspaceId,
          checkpoint.turnId,
          JSON.stringify(checkpoint.files),
          checkpoint.createdAt,
        );
      return checkpoint;
    };

    return {
      agentId: params.agentId,
      workspaceId: params.workspaceId,
      workspacePath: params.workspacePath,
      realWorkspacePath,
      turnId: params.turnId,
      captureBefore,
      finalize: () => {
        if (!finalizing) {
          const pending = this.settling.get(params.agentId) ?? new Set<Promise<TurnCheckpoint | null>>();
          this.settling.set(params.agentId, pending);
          const task = settle().finally(() => {
            pending.delete(task);
            if (!pending.size) this.settling.delete(params.agentId);
          });
          pending.add(task);
          finalizing = task;
        }
        return finalizing;
      },
    };
  }

  get(checkpointId: string): TurnCheckpoint | null {
    const row = this.db.stmt<[string], CheckpointRow>("SELECT * FROM turn_checkpoints WHERE id = ?").get(checkpointId);
    return row ? toCheckpoint(row) : null;
  }

  listForAgent(agentId: string, range?: { fromTurn: number; toTurn: number }): TurnCheckpoint[] {
    const rows = range
      ? this.db
          .stmt<[string, number, number, string], CheckpointRow>(
            `SELECT cp.* FROM turns AS t CROSS JOIN turn_checkpoints AS cp ON cp.turn_id = t.id
             WHERE t.agent_id = ? AND t.idx BETWEEN ? AND ? AND cp.agent_id = ?
             ORDER BY cp.created_at DESC, cp.rowid DESC`,
          )
          .all(agentId, range.fromTurn, range.toTurn, agentId)
      : this.db
          .stmt<[string], CheckpointRow>(
            "SELECT * FROM turn_checkpoints WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC",
          )
          .all(agentId);
    return rows.map(toCheckpoint);
  }

  async revert(
    checkpointId: string,
    workspacePath: string,
    options?: { force?: boolean },
  ): Promise<CheckpointRevertResult> {
    const checkpoint = this.get(checkpointId);
    if (!checkpoint) {
      throw new CheckpointError(404, "not_found", "Turn checkpoint not found");
    }
    const realRoot = await realpath(workspacePath).catch(() => {
      throw new CheckpointError(404, "workspace_unavailable", "Workspace directory not found");
    });

    const force = options?.force === true;
    const conflicts: CheckpointRevertConflict[] = [];
    const plan: Array<{ file: CheckpointFileChange; abs: string }> = [];

    // Phase 1: Validate containment, blob integrity, and human-edit conflicts before touching disk.
    for (const file of checkpoint.files) {
      const target = await resolveRevertTarget(realRoot, file.path);
      if (!target) {
        conflicts.push({ path: file.path, reason: "path_outside_workspace" });
        continue;
      }

      if (file.kind === "modified" || file.kind === "deleted") {
        if (
          !file.beforeSha256 ||
          !/^[a-f0-9]{64}$/.test(file.beforeSha256) ||
          !existsSync(this.blobPath(file.beforeSha256))
        ) {
          conflicts.push({ path: file.path, reason: "missing_blob" });
          continue;
        }
      }

      if (!force) {
        const currentStat = await lstat(target.abs).catch(() => null);
        if (file.kind === "deleted") {
          // Post-turn state was deleted; if anything exists now, a human recreated it.
          if (currentStat !== null) {
            conflicts.push({ path: file.path, reason: "modified_by_user" });
            continue;
          }
        } else {
          // Post-turn state was created or modified with afterSha256; verify current disk matches exactly.
          if (!currentStat?.isFile()) {
            conflicts.push({ path: file.path, reason: "modified_by_user" });
            continue;
          }
          const current = await hashFileAsync(target.abs).catch(() => null);
          if (!current || current.sha256 !== file.afterSha256) {
            conflicts.push({ path: file.path, reason: "modified_by_user" });
            continue;
          }
        }
      }

      plan.push({ file, abs: target.abs });
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        checkpointId: checkpoint.id,
        restoredPaths: [],
        deletedPaths: [],
        conflicts,
        revertedAt: checkpoint.revertedAt,
      };
    }

    // Phase 2: Apply restore/unlink mutations atomically.
    const restoredPaths: string[] = [];
    const deletedPaths: string[] = [];

    for (const { file, abs } of plan) {
      if (file.kind === "modified" || file.kind === "deleted") {
        const parentDir = dirname(abs);
        if (!isInside(realRoot, parentDir)) {
          throw new CheckpointError(403, "path_outside_workspace", `Path escapes workspace boundary: ${file.path}`);
        }
        await mkdir(parentDir, { recursive: true });
        const realParent = await realpath(parentDir);
        if (!isInside(realRoot, realParent)) {
          throw new CheckpointError(403, "path_outside_workspace", `Path escapes workspace boundary: ${file.path}`);
        }

        const existingStat = await lstat(abs).catch(() => null);
        const mode = existingStat?.isFile() ? existingStat.mode & 0o777 : 0o644;
        if (!file.beforeSha256) {
          throw new CheckpointError(409, "missing_blob", `Missing original file snapshot: ${file.path}`);
        }
        const blobBytes = await readFile(this.blobPath(file.beforeSha256));
        const tempPath = join(realParent, `.ramulus-cp-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
        let wroteTemp = false;
        try {
          const fh = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
          try {
            await fh.writeFile(blobBytes);
            await fh.sync().catch(() => {});
          } finally {
            await fh.close();
          }
          wroteTemp = true;
          await rename(tempPath, abs);
          wroteTemp = false;
        } finally {
          if (wroteTemp) await unlink(tempPath).catch(() => {});
        }
        restoredPaths.push(file.path);
      } else if (file.kind === "created") {
        const existingStat = await lstat(abs).catch(() => null);
        if (existingStat && !existingStat.isDirectory()) {
          await unlink(abs).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT") throw err;
          });
        }
        deletedPaths.push(file.path);
      }
    }

    const revertedAt = this.now();
    this.db
      .stmt<[number, string]>("UPDATE turn_checkpoints SET reverted_at = ? WHERE id = ?")
      .run(revertedAt, checkpoint.id);

    return {
      ok: true,
      checkpointId: checkpoint.id,
      restoredPaths,
      deletedPaths,
      conflicts: [],
      revertedAt,
    };
  }
}
