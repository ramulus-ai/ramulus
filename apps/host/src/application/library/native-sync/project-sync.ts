// Workspace / Project-level native materialization, automatic `.git/info/exclude` management,
// sibling Git Worktree following, read-only "Project's own" scanning, and portable export/apply.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  detectInstalledExecutor,
  NATIVE_SYNC_SPECS,
  type NativeMcpFormat,
  type NativeSyncTargetSpec,
  renderSubagentFile,
} from "@ramulus/agents";
import {
  type ExecutorId,
  type LibraryEntry,
  type LibraryHook,
  type LibraryInstruction,
  type LibraryMcp,
  type LibraryResource,
  type LibrarySkill,
  type LibrarySyncKind,
  libraryNativeHookEvent,
  type NativeSyncProblem,
  type ProjectExportBundle,
  type ProjectImportItemSpec,
  type ProjectImportResult,
  type ProjectNativeStatus,
  type ProjectOwnItem,
  resolveLibraryTarget,
  translateLibraryHookMatcher,
  type Workspace,
} from "@ramulus/core";
import { loadSkillDirectory, parseFrontmatter } from "@ramulus/profile";
import { newId } from "../../../util/ids.ts";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { resolveEntryResource, resolveInstructionText } from "../catalog.ts";
import { copySkillDirFiltered, type SkillStoreService } from "../skill-store.ts";
import { workspaceAssetPaths } from "./assets.ts";
import { formatConfigText, readJsonConfig, readJsonObject } from "./config-text.ts";
import { extractMarkerBlock, sha256Hex } from "./markers.ts";
import { parseMcpFromNativeFile } from "./mcp-import.ts";
import { currentInstructionRecord, type InstructionOwner, reconcileInstructionFile } from "./project-instructions.ts";
import { importNativeSubagent, preserveNativeFields } from "./subagent-import.ts";
import {
  listCodexMcpServers,
  removeCodexMcpSection,
  renderCodexMcpSection,
  renderGrokMcpSection,
  upsertCodexMcpSection,
} from "./toml-edit.ts";

const EXCLUDE_START = "# >>> ramulus-library";
const EXCLUDE_END = "# <<< ramulus-library";

function projectExecKey(workspaceId: string, executor: string): string {
  return `ws:${workspaceId}:${executor}`;
}

type ProjectSyncOptions = {
  withdrawn?: Set<string>;
  problems?: NativeSyncProblem[];
  installations?: Map<string, boolean>;
  forceOverwriteIds?: ReadonlySet<string>;
  backup?: (path: string) => boolean;
};

// One synchronous reconciliation owns its snapshot. Mirror executors share
// their owner's ledger. The persistent store remains authoritative for writes.
function indexProjectRecords(records: readonly NativeAppliedRecord[]) {
  const byWorkspace = new Map<string, NativeAppliedRecord[]>();
  for (const record of records) {
    if (!record.executor.startsWith("ws:")) continue;
    const mirror = record.meta?.mirrorFile ? record.executor.lastIndexOf(":mirror:") : -1;
    const end = record.executor.lastIndexOf(":", mirror < 0 ? record.executor.length : mirror - 1);
    if (end <= 3) continue;
    const id = record.executor.slice(3, end);
    const rows = byWorkspace.get(id) ?? [];
    rows.push(record);
    byWorkspace.set(id, rows);
  }
  return byWorkspace;
}

class ProjectLedger {
  private readonly byId = new Map<string, NativeAppliedRecord>();
  private readonly byExecutor = new Map<string, Map<string, NativeAppliedRecord>>();
  private readonly repo: CommandStore;
  constructor(repo: CommandStore, rows: readonly NativeAppliedRecord[]) {
    this.repo = repo;
    for (const row of rows) this.index(row);
  }

  private index(row: NativeAppliedRecord) {
    const entries = this.byExecutor.get(row.executor) ?? new Map<string, NativeAppliedRecord>();
    this.byExecutor.set(row.executor, entries);
    entries.set(row.id, row);
    this.byId.set(row.id, row);
  }

  nativeApplied(executor?: string) {
    return executor ? Array.from(this.byExecutor.get(executor)?.values() ?? []) : Array.from(this.byId.values());
  }

  saveNativeApplied(row: NativeAppliedRecord) {
    this.repo.saveNativeApplied(row);
    this.index(row);
  }

  deleteNativeApplied(id: string) {
    this.repo.deleteNativeApplied(id);
    const prior = this.byId.get(id);
    if (prior) this.byExecutor.get(prior.executor)?.delete(id);
    this.byId.delete(id);
  }

  write<T>(operation: () => T) {
    // A failed instruction transaction aborts this workspace. Its ledger is
    // discarded with the stack frame and cannot affect the next workspace.
    return this.repo.write(operation);
  }
}

function projectBatch(repo: CommandStore) {
  const workspaces = repo.workspaces();
  const settings = repo.librarySettings();
  const records = repo.nativeApplied();
  const assets = new Map<string, NativeAppliedRecord[]>();
  for (const row of records) {
    const id = row.meta?.workspaceId;
    if (!id || row.executor !== `asset:${id}`) continue;
    const entries = assets.get(id) ?? [];
    entries.push(row);
    assets.set(id, entries);
  }
  const local = new Map<string, Set<string>>();
  for (const item of settings.nativeSync.localInstructionFiles ?? []) {
    const files = local.get(item.workspaceId) ?? new Set<string>();
    files.add(item.file);
    local.set(item.workspaceId, files);
  }
  return {
    workspaces,
    settings,
    entries: repo.library(),
    local,
    follows: new Set(settings.nativeSync.followWorktrees),
    wsByPath: new Map(workspaces.map((w) => [resolve(w.path), w])),
    assets,
    applied: indexProjectRecords(records),
  };
}

type ProjectBatch = ReturnType<typeof projectBatch>;
type ExcludeGroup = { statuses: ProjectNativeStatus[]; patterns: Set<string> };

// Only owned paths can contribute. A withdrawal can leave a nonempty user config behind.
// For skipped or failed workspaces the last persisted deliveries survive across restarts.
function addWorkspaceExclusions(
  batch: ProjectBatch,
  ws: Workspace,
  patterns: Set<string>,
  delivered?: ReadonlySet<string>,
) {
  for (const file of workspaceAssetPaths(batch.assets.get(ws.id) ?? [], ws.id, ws.path)) patterns.add(file);
  for (const record of batch.applied.get(ws.id) ?? []) {
    const file = record.meta?.mirrorFile ?? relative(ws.path, record.path).split(sep).join("/");
    if (!file || isAbsolute(file) || file.startsWith("..") || /[\r\n]/.test(file)) continue;
    if (record.kind === "instruction" && batch.local.get(ws.id)?.has(file)) continue;
    const pattern = record.kind === "skill" ? `${file}/` : file;
    if (delivered ? delivered.has(pattern) : existsSync(record.path)) patterns.add(pattern);
  }
}

function projectRecordId(workspaceId: string, executor: string, kind: LibrarySyncKind, entryKey: string): string {
  return `ws:${workspaceId}:${executor}:${kind}:${entryKey}`;
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      writeFileSync(filePath, content, "utf8");
      return;
    }
    throw err;
  }
}

export function resolveGitInfo(
  workspacePath: string,
  withWorktrees = true,
): {
  isGitRepo: boolean;
  gitCommonDir: string | null;
  excludePath: string | null;
  worktrees: Array<{ path: string; branch: string | null }>;
} {
  const dotGit = join(workspacePath, ".git");
  if (!existsSync(dotGit)) {
    return { isGitRepo: false, gitCommonDir: null, excludePath: null, worktrees: [] };
  }
  try {
    let gitCommonDir: string;
    const st = lstatSync(dotGit);
    if (st.isDirectory()) {
      gitCommonDir = dotGit;
    } else {
      const content = readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (!match?.[1]) return { isGitRepo: false, gitCommonDir: null, excludePath: null, worktrees: [] };
      const gitDir = resolve(workspacePath, match[1].trim());
      const commonDirFile = join(gitDir, "commondir");
      if (existsSync(commonDirFile)) {
        gitCommonDir = resolve(gitDir, readFileSync(commonDirFile, "utf8").trim());
      } else {
        gitCommonDir = gitDir;
      }
    }

    gitCommonDir = realpathSync(gitCommonDir);
    const excludePath = join(gitCommonDir, "info", "exclude");
    const worktrees: Array<{ path: string; branch: string | null }> = [];
    if (!withWorktrees) return { isGitRepo: true, gitCommonDir, excludePath, worktrees };
    // Pure-FS linked worktree discovery (zero subprocess overhead):
    // Main worktree is dirname(gitCommonDir) when gitCommonDir ends with `.git`.
    if (gitCommonDir.endsWith(`${sep}.git`)) {
      const mainRoot = dirname(gitCommonDir);
      const headRaw = existsSync(join(gitCommonDir, "HEAD"))
        ? readFileSync(join(gitCommonDir, "HEAD"), "utf8").trim()
        : "";
      const mainBranch = headRaw.startsWith("ref: refs/heads/") ? headRaw.slice("ref: refs/heads/".length) : null;
      worktrees.push({ path: resolve(mainRoot), branch: mainBranch });
    }
    const wtMetaRoot = join(gitCommonDir, "worktrees");
    if (existsSync(wtMetaRoot)) {
      try {
        for (const entry of readdirSync(wtMetaRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const metaDir = join(wtMetaRoot, entry.name);
          const gitdirFile = join(metaDir, "gitdir");
          if (!existsSync(gitdirFile)) continue;
          const wtDotGit = resolve(metaDir, readFileSync(gitdirFile, "utf8").trim());
          const wtRoot = dirname(wtDotGit);
          const headFile = join(metaDir, "HEAD");
          const headRaw = existsSync(headFile) ? readFileSync(headFile, "utf8").trim() : "";
          const branch = headRaw.startsWith("ref: refs/heads/") ? headRaw.slice("ref: refs/heads/".length) : null;
          worktrees.push({ path: resolve(wtRoot), branch });
        }
      } catch {
        // ignore unreadable worktrees metadata
      }
    }

    return { isGitRepo: true, gitCommonDir, excludePath, worktrees };
  } catch {
    return { isGitRepo: false, gitCommonDir: null, excludePath: null, worktrees: [] };
  }
}

/** Keep the block in place. A later user negation must keep its precedence. */
function updateGitInfoExclude(excludePath: string, patterns: ReadonlySet<string>): number {
  const unique = [...patterns].sort();
  const stat = lstatSync(excludePath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Expected a regular Git exclude file");
  const existing = stat
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(excludePath))
    : "";
  const bom = existing.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = existing.slice(bom.length).split(/(?<=\n)/);
  const markers = lines.map((line) => line.trim());
  const start = markers.indexOf(EXCLUDE_START);
  const end = markers.indexOf(EXCLUDE_END);
  if (
    start !== markers.lastIndexOf(EXCLUDE_START) ||
    end !== markers.lastIndexOf(EXCLUDE_END) ||
    start < 0 !== end < 0 ||
    end < start
  )
    throw new Error("Ambiguous Ramulus markers in the Git exclude file");
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const block = unique.length ? [EXCLUDE_START, ...unique, EXCLUDE_END, ""].join(eol) : "";
  if (start >= 0) lines.splice(start, end - start + 1, block);
  else if (block) lines.push(existing.length > bom.length && !existing.endsWith("\n") ? `${eol}${block}` : block);
  const next = bom + lines.join("");
  if (next === existing) return unique.length;

  // Respect competing writers and check for edits made while preparing the replacement.
  mkdirSync(dirname(excludePath), { recursive: true });
  const lock = `${excludePath}.lock`;
  const fd = openSync(lock, "wx", stat ? stat.mode & 0o777 : 0o600);
  try {
    try {
      writeFileSync(fd, next);
    } finally {
      closeSync(fd);
    }
    const current = lstatSync(excludePath, { throwIfNoEntry: false });
    if (stat ? !current?.isFile() || readFileSync(excludePath, "utf8") !== existing : current !== undefined)
      throw new Error("Git exclude file changed during sync");
    renameSync(lock, excludePath);
  } catch (error) {
    rmSync(lock, { force: true });
    throw error;
  }
  return unique.length;
}

function resolveEffectiveProjectMcp(server: LibraryMcp): LibraryMcp {
  if (server.transport === "stdio") {
    if (!server.localOverride) return server;
    return {
      ...server,
      command: server.localOverride.command,
      args: server.localOverride.args,
      env: server.localOverride.env ?? server.env,
    };
  }
  const activeAcct = server.activeHeaderAccountId
    ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
    : undefined;
  if (!activeAcct) return server;
  return {
    ...server,
    headers: activeAcct.headers.length > 0 ? activeAcct.headers : server.headers,
    bearerTokenEnv: activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv,
    bearerCredentialId:
      activeAcct.bearerCredentialId !== undefined ? activeAcct.bearerCredentialId : server.bearerCredentialId,
  };
}

export function formatProjectMcpJson(
  format: NonNullable<NativeSyncTargetSpec["mcp"]>["format"],
  rawServer: LibraryMcp,
  options: { executor?: string; supportsDisabledTools?: boolean; supportsStartupTimeout?: boolean } = {},
): Record<string, unknown> {
  const server = resolveEffectiveProjectMcp(rawServer);
  const isPi = options.executor === "pi";
  const supportsDisabledTools = options.supportsDisabledTools ?? format === "gemini";
  const supportsStartupTimeout = options.supportsStartupTimeout ?? false;
  const piToolExposure =
    isPi && supportsDisabledTools && server.disabledTools?.length
      ? Object.fromEntries(server.disabledTools.map((tool) => [tool, "hidden"]))
      : undefined;
  const piTimeout = isPi && supportsStartupTimeout && server.startupTimeoutSec ? server.startupTimeoutSec : undefined;
  if (server.transport === "stdio") {
    const envObj: Record<string, string> = {};
    for (const e of server.env) {
      envObj[e.name] = format === "opencode" ? `{env:${e.variable}}` : `\${${e.variable}}`;
    }
    if (format === "opencode") {
      return {
        type: "local",
        command: [server.command, ...server.args],
        ...(Object.keys(envObj).length ? { environment: envObj } : {}),
        enabled: true,
      };
    }
    return {
      ...(format === "claude" ? { type: "stdio" } : {}),
      command: server.command,
      args: server.args,
      ...(Object.keys(envObj).length ? { env: envObj } : {}),
      ...(format === "gemini" && server.disabledTools?.length ? { excludeTools: server.disabledTools } : {}),
      ...(piToolExposure
        ? { toolExposure: piToolExposure }
        : format === "standard" && supportsDisabledTools && server.disabledTools?.length
          ? { disabledTools: server.disabledTools }
          : {}),
      ...(piTimeout ? { timeout: piTimeout } : {}),
    };
  }
  const headers: Record<string, string> = {};
  for (const h of server.headers ?? []) {
    if (h.credentialId) continue;
    headers[h.name] = format === "opencode" ? h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "{env:$1}") : h.value;
  }
  if (server.bearerTokenEnv && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
    headers.Authorization =
      format === "opencode" ? `Bearer {env:${server.bearerTokenEnv}}` : `Bearer \${${server.bearerTokenEnv}}`;
  }
  if (format === "opencode") {
    return { type: "remote", url: server.url, ...(Object.keys(headers).length ? { headers } : {}), enabled: true };
  }
  if (format === "gemini") {
    return {
      ...(server.transport === "sse" ? { url: server.url } : { httpUrl: server.url }),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(server.disabledTools?.length ? { excludeTools: server.disabledTools } : {}),
    };
  }
  return {
    type: server.transport,
    url: server.url,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(piToolExposure
      ? { toolExposure: piToolExposure }
      : format === "standard" && supportsDisabledTools && server.disabledTools?.length
        ? { disabledTools: server.disabledTools }
        : {}),
    ...(piTimeout ? { timeout: piTimeout } : {}),
  };
}

function isGitTracked(_workspacePath: string, _relPath: string): boolean {
  // Ramulus project files (CLAUDE.local.md, AGENTS.override.md, .claude/settings.local.json,
  // Ramulus-owned skill/subagent entries) are always local overlays; adding them to `.git/info/exclude`
  // is a no-op for tracked files in Git anyway and keeps untracked overlays invisible to `git status`.
  return false;
}

export class ProjectSyncService {
  readonly #repo: CommandStore;
  readonly #skillStore: SkillStoreService;
  readonly #now: () => number;
  readonly #lastSyncedByWs = new Map<string, number>();

  readonly #backup: (path: string) => boolean;
  readonly #installed: (spec: NativeSyncTargetSpec) => boolean;
  readonly #workspaceProblems = new Map<string, NativeSyncProblem[]>();
  get problems() {
    return [...this.#workspaceProblems.values()].flat();
  }
  instructionTarget(path: string) {
    const file = NATIVE_SYNC_SPECS.map((spec) => spec.project?.instructionsFile).find(
      (f) => f && resolve(path).endsWith(sep + f.split("/").join(sep)),
    );
    if (!file) return null;
    const workspaces = this.#repo.workspaces().filter((ws) => !ws.archived && existsSync(ws.path));
    for (const ws of workspaces)
      if (resolve(ws.path, file) === resolve(path)) return { workspaceId: ws.id, root: ws.path, file };
    for (const ws of workspaces) {
      const git = resolveGitInfo(ws.path);
      const sibling = git.worktrees.find((wt) => resolve(wt.path, file) === resolve(path));
      if (sibling && git.gitCommonDir && resolveGitInfo(sibling.path, false).gitCommonDir === git.gitCommonDir)
        return { workspaceId: ws.id, root: sibling.path, file };
    }
    return null;
  }
  dismissFile(workspaceId: string, file: string) {
    const problems = this.#workspaceProblems.get(workspaceId);
    if (problems)
      this.#workspaceProblems.set(
        workspaceId,
        problems.filter((p) => p.name !== file),
      );
  }
  constructor(options: {
    repo: CommandStore;
    skillStore: SkillStoreService;
    now?: () => number;
    backup: (path: string) => boolean;
    installed: (spec: NativeSyncTargetSpec) => boolean;
  }) {
    this.#backup = options.backup;
    this.#installed = options.installed;
    this.#repo = options.repo;
    this.#skillStore = options.skillStore;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Follow unregistered sibling worktrees only for opted-in workspaces. */
  syncAllWorkspaces(options: ProjectSyncOptions = {}): ProjectNativeStatus[] {
    this.#workspaceProblems.clear();
    return this.#syncProjects({ ...options, installations: new Map() });
  }

  syncWorkspace(workspaceId: string, options: ProjectSyncOptions = {}): ProjectNativeStatus {
    const [status] = this.#syncProjects(options, workspaceId);
    if (!status) throw new Error(`Workspace not found: ${workspaceId}`);
    return status;
  }

  #syncProjects(options: ProjectSyncOptions, workspaceId?: string): ProjectNativeStatus[] {
    const batch = projectBatch(this.#repo);
    const statuses = new Map<string, ProjectNativeStatus>();
    const groups = new Map<string, ExcludeGroup>();
    const failed = (ws: Pick<Workspace, "id" | "path" | "name">, error: unknown) => {
      if (workspaceId !== undefined) throw error;
      const problem: NativeSyncProblem = {
        id: `workspace:${ws.id}`,
        workspaceId: ws.id,
        executor: "shared-agents",
        kind: "instruction",
        entryId: null,
        path: ws.path,
        name: ws.name,
        code: "io_error",
        message: error instanceof Error ? error.message : String(error),
        detectedAt: this.#now(),
      };
      this.#workspaceProblems.set(ws.id, [...(this.#workspaceProblems.get(ws.id) ?? []), problem]);
      options.problems?.push(problem);
      statuses.delete(ws.id);
    };
    for (const ws of batch.workspaces) {
      if (workspaceId === undefined ? ws.archived || !existsSync(ws.path) : ws.id !== workspaceId) continue;
      try {
        const { status, excludePatterns } = this.#syncWorkspace(ws.id, options, batch);
        statuses.set(ws.id, status);
        if (!status.excludePath) continue;
        const group: ExcludeGroup = groups.get(status.excludePath) ?? { statuses: [], patterns: new Set() };
        addWorkspaceExclusions(batch, ws, group.patterns, excludePatterns);
        group.statuses.push(status);
        groups.set(status.excludePath, group);
      } catch (error) {
        failed(ws, error);
      }
    }
    if (groups.size && statuses.size < batch.workspaces.length) {
      for (const ws of batch.workspaces) {
        if (ws.archived || statuses.has(ws.id) || (!batch.applied.has(ws.id) && !batch.assets.has(ws.id))) continue;
        if (ws.git && !groups.has(join(ws.git.gitCommonDir, "info", "exclude"))) continue;
        const { excludePath } = resolveGitInfo(ws.path, false);
        const group = excludePath && groups.get(excludePath);
        if (group) addWorkspaceExclusions(batch, ws, group.patterns);
      }
    }
    for (const [path, group] of groups) {
      try {
        const count = updateGitInfoExclude(path, group.patterns);
        for (const status of group.statuses) status.excludedCount = count;
      } catch (error) {
        for (const status of group.statuses) failed({ id: status.workspaceId, name: status.name, path }, error);
      }
    }
    for (const status of statuses.values()) {
      if (status.lastSyncedAt !== null) this.#lastSyncedByWs.set(status.workspaceId, status.lastSyncedAt);
    }
    return [...statuses.values()];
  }

  /** Lists current project sync status + read-only "Project's own" native assets without mutating files. */
  listStatuses(verified?: readonly NativeAppliedRecord[]): ProjectNativeStatus[] {
    const allWorkspaces = this.#repo.workspaces();
    const workspaces = allWorkspaces.filter((ws) => !ws.archived && existsSync(ws.path));
    const allApplied =
      verified ??
      this.#repo
        .nativeApplied()
        .filter((r) => r.kind !== "instruction" || (!r.meta?.mirrorFile && currentInstructionRecord(r)));
    const wsByPath = new Map(allWorkspaces.map((w) => [resolve(w.path), w.id]));
    const byWorkspace = indexProjectRecords(allApplied);
    const excludeCounts = new Map<string, number>();
    return workspaces.map((ws) => {
      const git = resolveGitInfo(ws.path);
      const wsApplied = byWorkspace.get(ws.id) ?? [];
      const last =
        this.#lastSyncedByWs.get(ws.id) ??
        wsApplied.reduce<number | null>((acc, r) => (acc === null || r.syncedAt > acc ? r.syncedAt : acc), null);
      if (git.excludePath && !excludeCounts.has(git.excludePath)) {
        excludeCounts.set(git.excludePath, this.#countExcludedLines(git.excludePath));
      }
      const siblings = git.worktrees
        .filter((wt) => resolve(wt.path) !== resolve(ws.path))
        .map((wt) => ({ workspaceId: wsByPath.get(resolve(wt.path)) ?? null, path: wt.path, branch: wt.branch }));
      const ownItems = this.scanProjectOwnItems(ws.path, wsApplied);
      return {
        workspaceId: ws.id,
        projectId: ws.projectId,
        name: ws.name,
        path: ws.path,
        isGitRepo: git.isGitRepo,
        excludePath: git.excludePath,
        excludedCount: git.excludePath ? (excludeCounts.get(git.excludePath) ?? 0) : 0,
        worktreeSiblings: siblings,
        appliedCount: wsApplied.length,
        lastSyncedAt: last,
        ownItems,
      };
    });
  }

  #countExcludedLines(excludePath: string): number {
    try {
      const lines = readFileSync(excludePath, "utf8").split(/\r?\n/);
      const s = lines.findIndex((l) => l.trim() === EXCLUDE_START);
      const e = s >= 0 ? lines.findIndex((l, i) => i > s && l.trim() === EXCLUDE_END) : -1;
      if (s < 0 || e < 0) return 0;
      return lines.slice(s + 1, e).filter((l) => l.trim().length > 0).length;
    } catch {
      return 0;
    }
  }

  #syncWorkspace(
    workspaceId: string,
    options: ProjectSyncOptions,
    batch: ProjectBatch,
  ): { status: ProjectNativeStatus; excludePatterns: Set<string> } {
    const ws = this.#repo.workspace(workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);
    const now = this.#now();
    const problems: NativeSyncProblem[] = [];
    this.#workspaceProblems.set(ws.id, problems);
    const { settings, entries, wsByPath } = batch;
    const ledger = new ProjectLedger(this.#repo, batch.applied.get(ws.id) ?? []);
    const active =
      settings.nativeSync.enabled && settings.nativeSync.projectSync && !ws.archived && existsSync(ws.path);
    const git = resolveGitInfo(ws.path);
    const excludePatterns = new Set<string>();

    // Only follow unregistered siblings on explicit opt-in. Retire previously
    // managed instruction blocks only while a sibling still belongs to this repo.
    const primary = resolve(ws.path);
    const previous = ledger.nativeApplied().filter((r) => r.kind === "instruction");
    const follow = active && batch.follows.has(ws.id);
    const siblingsToConsider =
      follow || previous.some((r) => r.meta?.mirrorFile)
        ? git.worktrees
            .filter(
              (wt) =>
                resolve(wt.path) !== primary &&
                !wsByPath.has(resolve(wt.path)) &&
                existsSync(wt.path) &&
                resolveGitInfo(wt.path, false).gitCommonDir === git.gitCommonDir,
            )
            .map((wt) => resolve(wt.path))
        : [];
    const mirrorRoots = [primary, ...(follow ? siblingsToConsider : [])];
    const plans = new Map<string, InstructionOwner[]>();
    const local = batch.local.get(ws.id);
    const sharedSkillTargets: Array<{ entryId: string; skill: LibrarySkill }> = [];
    const seenSharedSkills = new Set<string>();

    for (const spec of NATIVE_SYNC_SPECS) {
      const proj = spec.project;
      if (!proj) continue;
      const execKey = projectExecKey(ws.id, spec.executor);
      const prevRecords = ledger.nativeApplied(execKey);

      // Collect workspace-explicit enables and workspace-explicit disables (global-off overrides)
      const wsEnabledEntries: Array<{ entry: LibraryEntry; resource: LibraryResource }> = [];
      const wsDisabledMcps: string[] = [];

      const cfg = settings.nativeSync.executors[spec.executor];
      let enabled = cfg?.enabled ?? options.installations?.get(spec.executor);
      if (active && enabled === undefined) {
        enabled = this.#installed(spec);
        options.installations?.set(spec.executor, enabled);
      }
      if (active && enabled) {
        for (const entry of entries) {
          if (
            entry.resource.kind === "suite" ||
            !spec.supportedKinds.includes(entry.resource.kind) ||
            (cfg && !cfg.kinds.includes(entry.resource.kind))
          )
            continue;
          if (entry.disabled || entry.offHere) continue;
          const explicit = entry.targets.find((t) => t.workspaceId === ws.id && t.executor === spec.executor);
          if (!explicit) continue;
          if (explicit.mode === "disable") {
            if (entry.resource.kind === "mcp") wsDisabledMcps.push(entry.resource.name);
            continue;
          }
          const res = resolveLibraryTarget(entry, ws.id, spec.executor);
          if (!res.enabled) continue;
          const { resource } = resolveEntryResource(this.#repo, entry, res);
          wsEnabledEntries.push({ entry, resource });
        }
      }

      if (proj.instructionsFile) {
        const file = proj.instructionsFile;
        const pending = plans.get(file) ?? [];
        const body = wsEnabledEntries
          .map((i) => i.resource)
          .filter(
            (i): i is LibraryInstruction =>
              i.kind === "instruction" && (i.setId ?? "default") === settings.activeInstructionSetId,
          )
          .sort((a, b) => a.order - b.order)
          .map((i) => {
            const base = resolveInstructionText(i).trim();
            const extra = i.executorAddenda?.[spec.executor]?.trim();
            return (extra ? `${base}\n\n${extra}` : base).replaceAll("\r\n", "\n").trim();
          })
          .filter(Boolean)
          .join("\n\n");
        if (body) pending.push({ executor: spec.executor, body, header: proj.instructionsNewFileHeader });
        plans.set(file, pending);
      }
      if (wsEnabledEntries.length === 0 && wsDisabledMcps.length === 0 && prevRecords.length === 0) continue;

      // 2. Project Skills (deduplicate `.agents/skills` across shared-project-skills executors)
      const skillItems = wsEnabledEntries.filter(
        (x): x is { entry: LibraryEntry; resource: LibrarySkill } => x.resource.kind === "skill",
      );
      if (proj.readsSharedProjectSkills) {
        for (const s of skillItems) {
          if (!seenSharedSkills.has(s.resource.name)) {
            seenSharedSkills.add(s.resource.name);
            sharedSkillTargets.push({ entryId: s.entry.id, skill: s.resource });
          }
        }
      } else if (proj.skillsDir) {
        this.#syncProjectSkillDir(
          ledger,
          ws.id,
          ws.path,
          mirrorRoots,
          spec.executor,
          proj.skillsDir,
          skillItems.map((s) => ({ entryId: s.entry.id, skill: s.resource })),
          settings.nativeSync.skillDelivery,
          excludePatterns,
          now,
        );
      }

      // 3. Project MCP + Global-Off Overrides
      if (proj.mcp) {
        const mcpItems = wsEnabledEntries.filter(
          (x): x is { entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "mcp" }> } =>
            x.resource.kind === "mcp",
        );
        this.#syncProjectMcp(ledger, ws.id, ws.path, mirrorRoots, spec, mcpItems, wsDisabledMcps, excludePatterns, now);
      }

      // 4. Project Hooks
      if (proj.hooks) {
        const hookItems = wsEnabledEntries.filter(
          (x): x is { entry: LibraryEntry; resource: LibraryHook } => x.resource.kind === "hook",
        );
        this.#syncProjectHooks(ledger, ws.id, ws.path, mirrorRoots, spec, hookItems, excludePatterns, now);
      }

      // 5. Project Subagents
      if (proj.subagents) {
        const profileItems = wsEnabledEntries.filter(
          (x): x is { entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "profile" }> } =>
            x.resource.kind === "profile" && x.resource.nativeSubagentEligible !== false,
        );
        this.#syncProjectSubagents(ledger, ws.id, ws.path, mirrorRoots, spec, profileItems, excludePatterns, now, {
          ...options,
          problems,
          backup: options.backup ?? this.#backup,
        });
      }
    }

    const managed = new Set<string>();
    for (const [file, owners] of plans) {
      if (local?.has(file)) continue;
      for (const root of [primary, ...siblingsToConsider]) {
        const path = join(root, file);
        const records = previous.filter((r) => resolve(r.path) === path);
        const desired = root === primary || follow ? owners : [];
        if (!records.length && !desired.length) continue;
        managed.add(path);
        const applied = reconcileInstructionFile({
          repo: ledger,
          workspaceId: ws.id,
          root,
          mirror: root !== primary,
          file,
          owners: desired,
          previous: records,
          setId: settings.activeInstructionSetId,
          now,
          backup: options.backup ?? this.#backup,
          force: options.forceOverwriteIds,
          withdrawn: options.withdrawn,
          problems,
        });
        if (applied && !isGitTracked(root, file)) excludePatterns.add(file);
      }
    }
    for (const old of previous) if (!managed.has(resolve(old.path))) ledger.deleteNativeApplied(old.id);
    options.problems?.push(...problems);

    // Shared `<workspace>/.agents/skills` for all executors that read `.agents/skills`
    this.#syncProjectSkillDir(
      ledger,
      ws.id,
      ws.path,
      mirrorRoots,
      "shared-agents",
      ".agents/skills",
      sharedSkillTargets,
      settings.nativeSync.skillDelivery,
      excludePatterns,
      now,
    );

    const applied = ledger.nativeApplied();
    batch.applied.set(ws.id, applied);
    const wsApplied = applied.filter(
      (r) => r.kind !== "instruction" || (!r.meta?.mirrorFile && currentInstructionRecord(r)),
    );
    const siblings = git.worktrees
      .filter((wt) => resolve(wt.path) !== resolve(ws.path))
      .map((wt) => ({
        workspaceId: wsByPath.get(resolve(wt.path))?.id ?? null,
        path: wt.path,
        branch: wt.branch,
      }));

    const status = {
      workspaceId: ws.id,
      projectId: ws.projectId,
      name: ws.name,
      path: ws.path,
      isGitRepo: git.isGitRepo,
      excludePath: git.excludePath,
      excludedCount: 0,
      worktreeSiblings: siblings,
      appliedCount: wsApplied.length,
      lastSyncedAt: now,
      ownItems: this.scanProjectOwnItems(ws.path, wsApplied),
    };
    return { status, excludePatterns };
  }

  #syncProjectSkillDir(
    ledger: ProjectLedger,
    workspaceId: string,
    primaryRoot: string,
    mirrorRoots: readonly string[],
    executor: string,
    relSkillsDir: string,
    items: ReadonlyArray<{ entryId: string; skill: LibrarySkill }>,
    delivery: "link" | "copy",
    excludePatterns: Set<string>,
    now: number,
  ): void {
    const execKey = projectExecKey(workspaceId, executor);
    const prevRecords = ledger.nativeApplied(execKey).filter((r) => r.kind === "skill");
    const wantedNames = new Set(items.map((i) => i.skill.name));

    for (const prev of prevRecords) {
      if (wantedNames.has(prev.entryKey)) continue;
      for (const rootDir of mirrorRoots) {
        const dest = join(rootDir, relSkillsDir, prev.entryKey);
        try {
          const st = lstatSync(dest);
          if (st.isSymbolicLink() && readlinkSync(dest).startsWith(this.#skillStore.rootDir)) {
            unlinkSync(dest);
          } else if (st.isDirectory()) {
            rmSync(dest, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }
      ledger.deleteNativeApplied(prev.id);
    }

    for (const { entryId, skill } of items) {
      const srcDir = this.#skillStore.ensureMaterialized(skill);
      const relPath = `${relSkillsDir}/${skill.name}`;
      if (!isGitTracked(primaryRoot, relPath)) excludePatterns.add(`${relPath}/`);

      for (const rootDir of mirrorRoots) {
        const dest = join(rootDir, relSkillsDir, skill.name);
        mkdirSync(dirname(dest), { recursive: true });
        let isOurLink = false;
        let destExists = false;
        try {
          const st = lstatSync(dest);
          destExists = true;
          if (st.isSymbolicLink() && resolve(dirname(dest), readlinkSync(dest)) === resolve(srcDir)) {
            isOurLink = true;
          }
        } catch {
          destExists = false;
        }
        // Never overwrite a real user-authored skill in the repo!
        const prev = prevRecords.find((r) => r.entryKey === skill.name);
        if (destExists && !isOurLink && !prev) continue;

        if (delivery === "link") {
          if (!isOurLink) {
            if (destExists) rmSync(dest, { recursive: true, force: true });
            try {
              symlinkSync(srcDir, dest, process.platform === "win32" ? "junction" : "dir");
            } catch {
              copySkillDirFiltered(srcDir, dest);
            }
          }
        } else {
          if (destExists) rmSync(dest, { recursive: true, force: true });
          copySkillDirFiltered(srcDir, dest);
        }
      }

      ledger.saveNativeApplied({
        id: projectRecordId(workspaceId, executor, "skill", skill.name),
        executor: execKey,
        kind: "skill",
        entryKey: skill.name,
        entryId,
        path: join(primaryRoot, relSkillsDir, skill.name),
        hash: sha256Hex(`${srcDir}:${skill.digest ?? skill.text}`),
        syncedAt: now,
      });
    }
  }

  #syncProjectMcp(
    ledger: ProjectLedger,
    workspaceId: string,
    primaryRoot: string,
    mirrorRoots: readonly string[],
    spec: NativeSyncTargetSpec,
    items: ReadonlyArray<{ entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "mcp" }> }>,
    disabledGlobalNames: readonly string[],
    excludePatterns: Set<string>,
    now: number,
  ): void {
    const mcpSpec = spec.project?.mcp;
    if (!mcpSpec) return;
    const execKey = projectExecKey(workspaceId, spec.executor);
    const prevRecords = ledger.nativeApplied(execKey).filter((r) => r.kind === "mcp");
    const prevServerRecs = prevRecords.filter(
      (r) => !r.entryKey.startsWith("disable:") && !r.entryKey.startsWith("tool-deny:"),
    );
    const prevDisableRecs = prevRecords.filter((r) => r.entryKey.startsWith("disable:"));
    const prevToolDenyRecs = prevRecords.filter((r) => r.entryKey.startsWith("tool-deny:"));

    const wantedNames = new Set(items.map((i) => i.resource.name));
    const wantedDisabled = new Set(disabledGlobalNames);

    // 1. Codex / Grok Build project TOML
    if (mcpSpec.format === "codex-toml" || mcpSpec.format === "grok-toml") {
      const effectiveDisabled = mcpSpec.supportsInlineDisable ? disabledGlobalNames : [];
      if (items.length === 0 && effectiveDisabled.length === 0 && prevRecords.length === 0) return;
      const renderToml = mcpSpec.format === "grok-toml" ? renderGrokMcpSection : renderCodexMcpSection;
      for (const rootDir of mirrorRoots) {
        const filePath = join(rootDir, mcpSpec.path);
        const original = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
        let content = original;
        for (const prev of prevServerRecs) {
          if (!wantedNames.has(prev.entryKey)) content = removeCodexMcpSection(content, prev.entryKey);
        }
        for (const prev of prevDisableRecs) {
          const srvName = prev.entryKey.slice("disable:".length);
          if (!mcpSpec.supportsInlineDisable || !wantedDisabled.has(srvName)) {
            content = removeCodexMcpSection(content, srvName);
          }
        }
        for (const { resource } of items) {
          const section = renderToml(resource.name, resolveEffectiveProjectMcp(resource.server));
          content = upsertCodexMcpSection(content, resource.name, section);
        }
        for (const disabledName of effectiveDisabled) {
          if (wantedNames.has(disabledName)) continue;
          const section = `[mcp_servers.${/^[A-Za-z0-9_-]+$/.test(disabledName) ? disabledName : JSON.stringify(disabledName)}]\nenabled = false`;
          content = upsertCodexMcpSection(content, disabledName, section);
        }
        if (content.trim()) {
          const next = formatConfigText(original, `${content.trimEnd()}\n`);
          if (next !== original) writeAtomic(filePath, next);
          if (rootDir === primaryRoot && !isGitTracked(primaryRoot, mcpSpec.path)) {
            excludePatterns.add(mcpSpec.path);
          }
        } else if (existsSync(filePath) && prevRecords.length > 0) {
          rmSync(filePath, { force: true });
        }
      }
      for (const prev of prevServerRecs) {
        if (!wantedNames.has(prev.entryKey)) ledger.deleteNativeApplied(prev.id);
      }
      for (const prev of prevDisableRecs) {
        if (!wantedDisabled.has(prev.entryKey.slice("disable:".length))) ledger.deleteNativeApplied(prev.id);
      }
      for (const { entry, resource } of items) {
        ledger.saveNativeApplied({
          id: projectRecordId(workspaceId, spec.executor, "mcp", resource.name),
          executor: execKey,
          kind: "mcp",
          entryKey: resource.name,
          entryId: entry.id,
          path: join(primaryRoot, mcpSpec.path),
          hash: sha256Hex(JSON.stringify(resource.server)),
          syncedAt: now,
        });
      }
      for (const disabledName of effectiveDisabled) {
        ledger.saveNativeApplied({
          id: projectRecordId(workspaceId, spec.executor, "mcp", `disable:${disabledName}`),
          executor: execKey,
          kind: "mcp",
          entryKey: `disable:${disabledName}`,
          entryId: null,
          path: join(primaryRoot, mcpSpec.path),
          hash: sha256Hex(`disable:${disabledName}`),
          syncedAt: now,
        });
      }
      return;
    }

    // 2. JSON project MCP files (`.mcp.json`, `opencode.json`, `.gemini/settings.json`, `.pi/mcp.json`, etc.)
    const containerKey = mcpSpec.format === "opencode" ? "mcp" : "mcpServers";
    const supportsDisabledTools = spec.mcp?.supportsDisabledTools === true;
    const supportsStartupTimeout = spec.mcp?.supportsStartupTimeout === true;
    const openCodeDesiredDeny = new Map<string, string>();
    if (mcpSpec.format === "opencode") {
      for (const { entry, resource } of items) {
        for (const tool of resource.server.disabledTools ?? []) {
          openCodeDesiredDeny.set(`${resource.name}_${tool}`, entry.id);
        }
      }
    }
    if (
      items.length > 0 ||
      prevServerRecs.length > 0 ||
      (mcpSpec.format === "opencode" && (openCodeDesiredDeny.size > 0 || prevToolDenyRecs.length > 0))
    ) {
      for (const rootDir of mirrorRoots) {
        const filePath = join(rootDir, mcpSpec.path);
        const config = readJsonConfig(filePath);
        if (!config) continue;
        const { root } = config;
        const container =
          root[containerKey] && typeof root[containerKey] === "object" && !Array.isArray(root[containerKey])
            ? { ...(root[containerKey] as Record<string, unknown>) }
            : {};
        for (const prev of prevServerRecs) {
          if (!wantedNames.has(prev.entryKey)) delete container[prev.entryKey];
        }
        for (const { resource } of items) {
          const prev = prevServerRecs.find((r) => r.entryKey === resource.name);
          if (Object.hasOwn(container, resource.name) && !prev) continue; // never overwrite repo's own server
          container[resource.name] = formatProjectMcpJson(mcpSpec.format, resource.server, {
            executor: spec.executor,
            supportsDisabledTools,
            supportsStartupTimeout,
          });
        }
        if (Object.keys(container).length > 0) {
          root[containerKey] = container;
        } else {
          delete root[containerKey];
        }

        // OpenCode project disabledTools: top-level `tools["<server>_<tool>"] = false` in opencode.json
        if (mcpSpec.format === "opencode") {
          const existingTools = root.tools;
          const toolsObj: Record<string, unknown> =
            existingTools && typeof existingTools === "object" && !Array.isArray(existingTools)
              ? { ...(existingTools as Record<string, unknown>) }
              : {};
          for (const prev of prevToolDenyRecs) {
            const toolKey = prev.entryKey.slice("tool-deny:".length);
            if (!openCodeDesiredDeny.has(toolKey) && toolsObj[toolKey] === false) {
              delete toolsObj[toolKey];
            }
          }
          for (const toolKey of openCodeDesiredDeny.keys()) {
            toolsObj[toolKey] = false;
          }
          if (Object.keys(toolsObj).length > 0) root.tools = toolsObj;
          else delete root.tools;
        }

        if (Object.keys(root).length > 0) {
          writeAtomic(filePath, config.serialize());
          if (rootDir === primaryRoot && !isGitTracked(primaryRoot, mcpSpec.path)) {
            excludePatterns.add(mcpSpec.path);
          }
        } else if (existsSync(filePath)) {
          rmSync(filePath, { force: true });
        }
      }
      for (const prev of prevServerRecs) {
        if (!wantedNames.has(prev.entryKey)) ledger.deleteNativeApplied(prev.id);
      }
      for (const { entry, resource } of items) {
        ledger.saveNativeApplied({
          id: projectRecordId(workspaceId, spec.executor, "mcp", resource.name),
          executor: execKey,
          kind: "mcp",
          entryKey: resource.name,
          entryId: entry.id,
          path: join(primaryRoot, mcpSpec.path),
          hash: sha256Hex(JSON.stringify(resource.server)),
          syncedAt: now,
        });
      }
      if (mcpSpec.format === "opencode") {
        for (const prev of prevToolDenyRecs) {
          const toolKey = prev.entryKey.slice("tool-deny:".length);
          if (!openCodeDesiredDeny.has(toolKey)) ledger.deleteNativeApplied(prev.id);
        }
        for (const [toolKey, entryId] of openCodeDesiredDeny) {
          const entryKey = `tool-deny:${toolKey}`;
          ledger.saveNativeApplied({
            id: projectRecordId(workspaceId, spec.executor, "mcp", entryKey),
            executor: execKey,
            kind: "mcp",
            entryKey,
            entryId,
            path: join(primaryRoot, mcpSpec.path),
            hash: sha256Hex("false"),
            syncedAt: now,
          });
        }
      }
    }

    // 3. Claude Code project global-off overrides (`disabledMcpServers`) & `disabledTools` (`permissions.deny`) via `.claude/settings.local.json`
    const claudeDesiredDeny = new Map<string, string>();
    if (mcpSpec.format === "claude") {
      for (const { entry, resource } of items) {
        for (const tool of resource.server.disabledTools ?? []) {
          claudeDesiredDeny.set(`mcp__${resource.name}__${tool}`, entry.id);
        }
      }
    }
    if (
      mcpSpec.localDisableFile &&
      (disabledGlobalNames.length > 0 ||
        prevDisableRecs.length > 0 ||
        claudeDesiredDeny.size > 0 ||
        prevToolDenyRecs.length > 0)
    ) {
      for (const rootDir of mirrorRoots) {
        const filePath = join(rootDir, mcpSpec.localDisableFile);
        const config = readJsonConfig(filePath);
        if (!config) continue;
        const { root } = config;
        if (disabledGlobalNames.length > 0 || prevDisableRecs.length > 0) {
          const current = Array.isArray(root.disabledMcpServers)
            ? root.disabledMcpServers.filter((x): x is string => typeof x === "string")
            : [];
          const prevNames = new Set(prevDisableRecs.map((r) => r.entryKey.slice("disable:".length)));
          const next = current.filter((n) => !prevNames.has(n));
          for (const name of disabledGlobalNames) {
            if (!next.includes(name)) next.push(name);
          }
          if (next.length > 0) root.disabledMcpServers = next;
          else delete root.disabledMcpServers;
        }
        if (mcpSpec.format === "claude" && (claudeDesiredDeny.size > 0 || prevToolDenyRecs.length > 0)) {
          const perms =
            root.permissions && typeof root.permissions === "object" && !Array.isArray(root.permissions)
              ? { ...(root.permissions as Record<string, unknown>) }
              : {};
          const denyList: string[] = Array.isArray(perms.deny)
            ? (perms.deny as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
          const prevDenySet = new Set(prevToolDenyRecs.map((r) => r.entryKey.slice("tool-deny:".length)));
          const nextDeny = denyList.filter((rule) => !prevDenySet.has(rule));
          for (const rule of claudeDesiredDeny.keys()) {
            if (!nextDeny.includes(rule)) nextDeny.push(rule);
          }
          if (nextDeny.length > 0) perms.deny = nextDeny;
          else delete perms.deny;
          if (Object.keys(perms).length > 0) root.permissions = perms;
          else delete root.permissions;
        }
        if (Object.keys(root).length > 0) {
          writeAtomic(filePath, config.serialize());
          if (rootDir === primaryRoot && !isGitTracked(primaryRoot, mcpSpec.localDisableFile)) {
            excludePatterns.add(mcpSpec.localDisableFile);
          }
        } else if (existsSync(filePath)) {
          rmSync(filePath, { force: true });
        }
      }
      for (const prev of prevDisableRecs) {
        if (!wantedDisabled.has(prev.entryKey.slice("disable:".length))) ledger.deleteNativeApplied(prev.id);
      }
      for (const name of disabledGlobalNames) {
        ledger.saveNativeApplied({
          id: projectRecordId(workspaceId, spec.executor, "mcp", `disable:${name}`),
          executor: execKey,
          kind: "mcp",
          entryKey: `disable:${name}`,
          entryId: null,
          path: join(primaryRoot, mcpSpec.localDisableFile),
          hash: sha256Hex(`disable:${name}`),
          syncedAt: now,
        });
      }
      if (mcpSpec.format === "claude") {
        for (const prev of prevToolDenyRecs) {
          const rule = prev.entryKey.slice("tool-deny:".length);
          if (!claudeDesiredDeny.has(rule)) ledger.deleteNativeApplied(prev.id);
        }
        for (const [rule, entryId] of claudeDesiredDeny) {
          const entryKey = `tool-deny:${rule}`;
          ledger.saveNativeApplied({
            id: projectRecordId(workspaceId, spec.executor, "mcp", entryKey),
            executor: execKey,
            kind: "mcp",
            entryKey,
            entryId,
            path: join(primaryRoot, mcpSpec.localDisableFile),
            hash: sha256Hex(rule),
            syncedAt: now,
          });
        }
      }
    }
  }

  #syncProjectHooks(
    ledger: ProjectLedger,
    workspaceId: string,
    primaryRoot: string,
    mirrorRoots: readonly string[],
    spec: NativeSyncTargetSpec,
    items: ReadonlyArray<{ entry: LibraryEntry; resource: LibraryHook }>,
    excludePatterns: Set<string>,
    now: number,
  ): void {
    const hookSpec = spec.project?.hooks;
    if (!hookSpec) return;
    const execKey = projectExecKey(workspaceId, spec.executor);
    const prevRecords = ledger.nativeApplied(execKey).filter((r) => r.kind === "hook");
    if (items.length === 0 && prevRecords.length === 0) return;

    const prevHashes = new Set(prevRecords.map((r) => r.hash));
    const timeoutMult = hookSpec.format === "gemini" ? 1000 : 1;

    for (const rootDir of mirrorRoots) {
      const filePath = join(rootDir, hookSpec.path);
      const config = readJsonConfig(filePath);
      if (!config) continue;
      const { root } = config;
      const hooksObj =
        root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
          ? { ...(root.hooks as Record<string, unknown[]>) }
          : {};
      for (const [ev, list] of Object.entries(hooksObj)) {
        if (!Array.isArray(list)) continue;
        const filtered = list.filter((item) => !prevHashes.has(sha256Hex(JSON.stringify(item))));
        if (filtered.length > 0) hooksObj[ev] = filtered;
        else delete hooksObj[ev];
      }
      for (const { resource: hook } of items) {
        const nativeEvent = libraryNativeHookEvent(spec.executor, hook.event);
        if (!nativeEvent) continue;
        const matcher = translateLibraryHookMatcher(spec.executor, hook.event, hook.matcher);
        const item = {
          matcher,
          hooks: [{ type: "command", command: hook.command, timeout: hook.timeout * timeoutMult }],
        };
        const hash = sha256Hex(JSON.stringify(item));
        const existingList = hooksObj[nativeEvent];
        const list = Array.isArray(existingList) ? [...existingList] : [];
        if (!list.some((x) => sha256Hex(JSON.stringify(x)) === hash)) list.push(item);
        hooksObj[nativeEvent] = list;
      }
      if (Object.keys(hooksObj).length > 0) {
        root.hooks = hooksObj;
        writeAtomic(filePath, config.serialize());
        if (rootDir === primaryRoot && !isGitTracked(primaryRoot, hookSpec.path)) {
          excludePatterns.add(hookSpec.path);
        }
      } else {
        delete root.hooks;
        if (Object.keys(root).length === 0) rmSync(filePath, { force: true });
        else writeAtomic(filePath, config.serialize());
      }
    }

    for (const prev of prevRecords) ledger.deleteNativeApplied(prev.id);
    for (const { entry, resource: hook } of items) {
      const nativeEvent = libraryNativeHookEvent(spec.executor, hook.event);
      if (!nativeEvent) continue;
      const matcher = translateLibraryHookMatcher(spec.executor, hook.event, hook.matcher);
      const item = {
        matcher,
        hooks: [{ type: "command", command: hook.command, timeout: hook.timeout * timeoutMult }],
      };
      ledger.saveNativeApplied({
        id: projectRecordId(workspaceId, spec.executor, "hook", entry.id),
        executor: execKey,
        kind: "hook",
        entryKey: entry.id,
        entryId: entry.id,
        path: join(primaryRoot, hookSpec.path),
        hash: sha256Hex(JSON.stringify(item)),
        syncedAt: now,
      });
    }
  }

  #syncProjectSubagents(
    ledger: ProjectLedger,
    workspaceId: string,
    primaryRoot: string,
    mirrorRoots: readonly string[],
    spec: NativeSyncTargetSpec,
    items: ReadonlyArray<{ entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "profile" }> }>,
    excludePatterns: Set<string>,
    now: number,
    options: ProjectSyncOptions,
  ): void {
    const subSpec = spec.project?.subagents;
    if (!subSpec) return;
    const execKey = projectExecKey(workspaceId, spec.executor);
    const prevRecords = ledger.nativeApplied(execKey).filter((r) => r.kind === "profile");
    const wantedNames = new Set(items.map((i) => i.resource.name));

    for (const prev of prevRecords) {
      if (wantedNames.has(prev.entryKey)) continue;
      for (const rootDir of mirrorRoots) {
        const dest = join(rootDir, subSpec.dir, `${prev.entryKey}${subSpec.ext}`);
        try {
          if (existsSync(dest) && sha256Hex(readFileSync(dest, "utf8")) === prev.hash) {
            rmSync(dest, { force: true });
          }
        } catch {
          // ignore
        }
      }
      ledger.deleteNativeApplied(prev.id);
    }

    for (const { entry, resource: prof } of items) {
      const rendered = renderSubagentFile(subSpec.format, {
        name: prof.name,
        description: prof.description,
        text: prof.text,
        ...(prof.model !== undefined ? { model: prof.model } : {}),
        ...(prof.effort !== undefined ? { effort: prof.effort } : {}),
        ...(prof.bundledSkills?.length || prof.optionalLibrarySkills?.length
          ? {
              skills: [...(prof.bundledSkills?.map((s) => s.name) ?? []), ...(prof.optionalLibrarySkills ?? [])],
            }
          : {}),
        ...(prof.bundledMcp?.length || prof.optionalLibraryMcp?.length
          ? {
              mcpServers: [...(prof.bundledMcp?.map((m) => m.name) ?? []), ...(prof.optionalLibraryMcp ?? [])],
            }
          : {}),
      });
      const relPath = `${subSpec.dir}/${prof.name}${subSpec.ext}`;
      const prev = prevRecords.find((r) => r.entryKey === prof.name);
      const id = projectRecordId(workspaceId, spec.executor, "profile", prof.name);
      let hash: string | undefined;
      for (const rootDir of mirrorRoots) {
        const dest = join(rootDir, relPath);
        const stat = lstatSync(dest, { throwIfNoEntry: false });
        const primary = rootDir === primaryRoot;
        if (stat && (!stat.isFile() || stat.size > 1024 * 1024)) continue;
        const current = stat ? readFileSync(dest, "utf8") : undefined;
        const modified = current !== undefined && (!prev || sha256Hex(current) !== prev.hash);
        if (modified && (!primary || !options.forceOverwriteIds?.has(id))) {
          if (primary)
            options.problems?.push({
              id,
              workspaceId,
              executor: spec.executor,
              kind: "profile",
              entryId: entry.id,
              name: prof.name,
              path: dest,
              code: prev ? "user_modified" : "user_owned_clash",
              message: "Existing project role preserved.",
              detectedAt: now,
            });
          continue;
        }
        const next = current ? preserveNativeFields(current, rendered, subSpec.ext === ".toml") : rendered;
        if (current !== next) {
          if (current !== undefined && options.backup && !options.backup(dest)) continue;
          writeAtomic(dest, next);
        }
        if (primary) hash = sha256Hex(next);
      }
      if (!hash) continue;
      if (!isGitTracked(primaryRoot, relPath)) excludePatterns.add(relPath);
      ledger.saveNativeApplied({
        id,
        executor: execKey,
        kind: "profile",
        entryKey: prof.name,
        entryId: entry.id,
        path: join(primaryRoot, relPath),
        hash,
        syncedAt: now,
      });
    }
  }

  /** Scans a Workspace's own native assets (CLAUDE.md, AGENTS.md, .mcp.json, .claude/skills, .agents/skills, etc.) read-only. */
  scanProjectOwnItems(workspacePath: string, appliedRecords: readonly NativeAppliedRecord[]): ProjectOwnItem[] {
    const ownedPaths = new Set(appliedRecords.map((r) => resolve(r.path)));
    const ownedMcpKeys = new Set(
      appliedRecords
        .filter((r) => r.kind === "mcp" && !r.entryKey.startsWith("disable:") && !r.entryKey.startsWith("tool-deny:"))
        .map((r) => r.entryKey),
    );
    const items: ProjectOwnItem[] = [];
    const seen = new Set<string>();

    const pushUnique = (item: ProjectOwnItem) => {
      const k = `${item.kind}:${item.path}:${item.name}`;
      if (seen.has(k)) return;
      seen.add(k);
      items.push(item);
    };

    for (const spec of NATIVE_SYNC_SPECS) {
      const own = spec.project?.ownFiles;
      if (!own) continue;

      for (const rel of own.instructions ?? []) {
        const full = join(workspacePath, rel);
        if (!existsSync(full) || ownedPaths.has(resolve(full))) continue;
        try {
          const st = statSync(full);
          if (!st.isFile() || st.size === 0) continue;
          const firstLine = readFileSync(full, "utf8").trim().split(/\r?\n/)[0]?.slice(0, 120) ?? rel;
          pushUnique({ kind: "instruction", executor: spec.executor, name: rel, path: rel, summary: firstLine });
        } catch {
          // ignore
        }
      }

      for (const rel of own.skillsDirs ?? []) {
        const dir = join(workspacePath, rel);
        if (!existsSync(dir)) continue;
        try {
          for (const d of readdirSync(dir, { withFileTypes: true })) {
            if (d.name.startsWith(".")) continue;
            const full = join(dir, d.name);
            if (ownedPaths.has(resolve(full))) continue;
            const md = join(full, "SKILL.md");
            if (!existsSync(md)) continue;
            const { data } = parseFrontmatter(readFileSync(md, "utf8"));
            const desc = typeof data.description === "string" ? data.description : d.name;
            pushUnique({
              kind: "skill",
              executor: rel === ".agents/skills" ? "shared-agents" : spec.executor,
              name: d.name,
              path: relative(workspacePath, full).split(sep).join("/"),
              summary: desc,
            });
          }
        } catch {
          // ignore
        }
      }

      for (const rel of own.mcp ?? []) {
        const full = join(workspacePath, rel);
        if (!existsSync(full)) continue;
        try {
          if (rel.endsWith(".toml")) {
            const raw = readFileSync(full, "utf8");
            for (const srv of listCodexMcpServers(raw)) {
              if (ownedMcpKeys.has(srv.name)) continue;
              pushUnique({ kind: "mcp", executor: spec.executor, name: srv.name, path: rel, summary: srv.summary });
            }
          } else {
            const obj = readJsonObject(full);
            const container = (obj?.mcpServers ?? obj?.mcp) as Record<string, unknown> | undefined;
            if (container && typeof container === "object") {
              for (const [name, def] of Object.entries(container)) {
                if (ownedMcpKeys.has(name) || !def || typeof def !== "object") continue;
                const d = def as Record<string, unknown>;
                const summary =
                  typeof d.url === "string"
                    ? d.url
                    : typeof d.command === "string"
                      ? d.command
                      : Array.isArray(d.command)
                        ? d.command.join(" ")
                        : "mcp";
                pushUnique({ kind: "mcp", executor: spec.executor, name, path: rel, summary });
              }
            }
          }
        } catch {
          // ignore
        }
      }

      for (const rel of own.subagentsDirs ?? []) {
        const dir = join(workspacePath, rel);
        if (!existsSync(dir)) continue;
        try {
          for (const f of readdirSync(dir, { withFileTypes: true })) {
            if (!f.isFile() || f.name.startsWith(".")) continue;
            const full = join(dir, f.name);
            if (ownedPaths.has(resolve(full))) continue;
            pushUnique({
              kind: "profile",
              executor: spec.executor,
              name: f.name.replace(/\.(agent\.md|md|toml)$/, ""),
              path: relative(workspacePath, full).split(sep).join("/"),
              summary: f.name,
            });
          }
        } catch {
          // ignore
        }
      }
    }

    return items;
  }

  /** Exports all Workspace-scoped Library targets & global-off overrides as a portable JSON bundle. */
  exportProject(workspaceId: string): ProjectExportBundle {
    const ws = this.#repo.workspace(workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);
    const entries = this.#repo.library();
    const outEntries: ProjectExportBundle["entries"] = [];
    const globalDisableOverrides: ProjectExportBundle["globalDisableOverrides"] = [];

    for (const entry of entries) {
      if (entry.localOnly) continue;
      const wsTargets = entry.targets.filter(
        (t) => t.workspaceId === workspaceId && !t.executor.startsWith("@profile/"),
      );
      if (wsTargets.length === 0) continue;
      const enabledExecs = wsTargets.filter((t) => (t.mode ?? "enable") !== "disable").map((t) => t.executor);
      const disabledExecs = wsTargets.filter((t) => t.mode === "disable").map((t) => t.executor);
      if (enabledExecs.length > 0) {
        outEntries.push({
          kind: entry.resource.kind,
          name: entry.resource.name,
          ...(entry.note ? { note: entry.note } : {}),
          ...(entry.group ? { group: entry.group } : {}),
          resource: entry.resource as unknown as Record<string, unknown>,
          executors: enabledExecs,
          disabledExecutors: disabledExecs,
        });
      } else if (disabledExecs.length > 0) {
        globalDisableOverrides.push({
          kind: entry.resource.kind,
          name: entry.resource.name,
          executors: disabledExecs,
        });
      }
    }

    return {
      formatVersion: 1,
      exportedAt: this.#now(),
      workspaceName: ws.name,
      entries: outEntries,
      globalDisableOverrides,
    };
  }

  /** Applies a portable `ProjectExportBundle` onto a Workspace and triggers immediate project sync. */
  applyProject(
    workspaceId: string,
    bundle: ProjectExportBundle,
  ): { applied: number; created: number; status: ProjectNativeStatus } {
    const ws = this.#repo.workspace(workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);
    const now = this.#now();
    let created = 0;
    let applied = 0;

    this.#repo.write(() => {
      for (const item of bundle.entries) {
        if (item.kind === "hook") continue; // hooks require explicit operator approval
        let entry = this.#repo.library().find((e) => e.resource.kind === item.kind && e.resource.name === item.name);
        if (!entry) {
          const entryId = newId("lib");
          entry = {
            id: entryId,
            revision: 1,
            createdAt: now,
            updatedAt: now,
            ...(item.note ? { note: item.note } : {}),
            ...(item.group ? { group: item.group } : {}),
            resource: item.resource as unknown as LibraryResource,
            targets: [],
          };
          this.#repo.saveLibraryEntry(entry);
          created++;
        }
        const nextTargets = entry.targets.filter(
          (t) => t.workspaceId !== workspaceId || t.executor.startsWith("@profile/"),
        );
        for (const exec of item.executors) {
          if (exec.startsWith("@profile/")) continue;
          nextTargets.push({ workspaceId, executor: exec as ExecutorId });
        }
        for (const exec of item.disabledExecutors ?? []) {
          if (exec.startsWith("@profile/")) continue;
          nextTargets.push({ workspaceId, executor: exec as ExecutorId, mode: "disable" });
        }
        this.#repo.saveLibraryEntry({ ...entry, targets: nextTargets, updatedAt: now });
        applied++;
      }

      for (const ov of bundle.globalDisableOverrides ?? []) {
        const entry = this.#repo.library().find((e) => e.resource.kind === ov.kind && e.resource.name === ov.name);
        if (!entry) continue;
        const nextTargets = entry.targets.filter(
          (t) => t.executor.startsWith("@profile/") || !(t.workspaceId === workspaceId && t.mode === "disable"),
        );
        for (const exec of ov.executors) {
          if (exec.startsWith("@profile/")) continue;
          nextTargets.push({ workspaceId, executor: exec as ExecutorId, mode: "disable" });
        }
        this.#repo.saveLibraryEntry({ ...entry, targets: nextTargets, updatedAt: now });
        applied++;
      }
    });

    // Materialize newly created skills into disk store
    for (const entry of this.#repo.library()) {
      if (entry.resource.kind === "skill") this.#skillStore.ensureMaterialized(entry.resource);
    }

    const status = this.syncWorkspace(workspaceId);
    return { applied, created, status };
  }

  /**
   * Imports one or more discovered project-own native assets (CLAUDE.md, AGENTS.md, .mcp.json,
   * .claude/skills/*, .agents/skills/*, .claude/agents/*, etc.) safely into Ramulus Library
   * without mutating the repository's tracked files.
   */
  importOwnItems(
    workspaceId: string,
    options: { items: readonly ProjectImportItemSpec[]; scope: "workspace" | "global" },
  ): ProjectImportResult {
    const ws = this.#repo.workspace(workspaceId);
    if (!ws || ws.archived || !existsSync(ws.path)) {
      throw new Error(`Available workspace not found: ${workspaceId}`);
    }
    const wsRoot = resolve(ws.path);
    const wsRealRoot = (() => {
      try {
        return realpathSync(wsRoot);
      } catch {
        return wsRoot;
      }
    })();
    const now = this.#now();
    const activeSetId = this.#repo.librarySettings().activeInstructionSetId;
    const imported: ProjectImportResult["imported"] = [];
    const skipped: ProjectImportResult["skipped"] = [];

    const slugify = (raw: string) =>
      raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64) || "item";

    const resolveTargetExecutors = (item: ProjectImportItemSpec): ExecutorId[] => {
      if (item.kind === "hook") return [];
      const set = new Set<ExecutorId>(item.targetExecutors ?? []);
      if (item.executor !== "shared-agents") {
        set.add(item.executor);
      } else {
        for (const spec of NATIVE_SYNC_SPECS) {
          if ((spec.project?.readsSharedProjectSkills || spec.readsSharedSkillsDir) && detectInstalledExecutor(spec)) {
            set.add(spec.executor);
          }
        }
        if (set.size === 0) {
          set.add("codex");
          set.add("claude");
        }
      }
      return [...set];
    };

    for (const item of options.items) {
      try {
        const full = resolve(wsRoot, item.path);
        const rel = relative(wsRoot, full);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error("Path escapes workspace root");
        }
        if (!existsSync(full)) {
          throw new Error(`File or folder not found: ${item.path}`);
        }
        try {
          const realTarget = realpathSync(full);
          const realRel = relative(wsRealRoot, realTarget);
          if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
            throw new Error("Resolved path escapes workspace root");
          }
        } catch (err) {
          if (err instanceof Error && err.message === "Resolved path escapes workspace root") throw err;
          throw new Error(`Unable to verify path containment: ${item.path}`);
        }

        let resource: LibraryResource;
        if (item.kind === "instruction") {
          const raw = readFileSync(full, "utf8");
          const parsed = extractMarkerBlock(raw);
          const text = (parsed.outsideText.trim() || parsed.blockBody || "").trim();
          if (!text) throw new Error("Instruction file is empty");
          const displayName = `${ws.name} · ${item.path}`.slice(0, 100);
          resource = {
            kind: "instruction",
            name: displayName,
            order: 20,
            text,
            setId: activeSetId,
          };
        } else if (item.kind === "skill") {
          const { pkg, issues } = loadSkillDirectory(full, "library");
          if (pkg) {
            resource = {
              kind: "skill",
              name: pkg.name,
              description: pkg.description,
              text: pkg.entryMarkdown,
              ...(pkg.nativeTools?.length ? { nativeTools: pkg.nativeTools } : {}),
              ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
              version: pkg.version,
              digest: pkg.digest,
              source: "library",
            };
          } else {
            const skillMd = join(full, "SKILL.md");
            if (!existsSync(skillMd)) {
              throw new Error(issues.map((i) => i.message).join("; ") || "Skill directory missing SKILL.md");
            }
            const raw = readFileSync(skillMd, "utf8");
            const { data, body } = parseFrontmatter(raw);
            resource = {
              kind: "skill",
              name: slugify(typeof data.name === "string" ? data.name : item.name),
              description: (typeof data.description === "string" && data.description.trim()) || item.name,
              text: body.trim() || raw.trim(),
              source: "library",
            };
          }
          const stored = this.#skillStore.installDirectory(resource.name, full, { link: false });
          resource = {
            ...resource,
            ...(stored.hasCode ? { hasCode: true } : {}),
            ...(stored.assetFiles.length ? { assetFiles: stored.assetFiles } : {}),
          };
        } else if (item.kind === "mcp") {
          const format: NativeMcpFormat = item.path.endsWith(".toml")
            ? "codex-toml"
            : item.executor === "opencode" || item.path.endsWith("opencode.json")
              ? "opencode"
              : item.executor === "gemini"
                ? "gemini"
                : "claude";
          const server = parseMcpFromNativeFile(full, format, item.name);
          if (!server) throw new Error(`Could not import MCP server "${item.name}" from ${item.path}`);
          resource = {
            kind: "mcp",
            name: slugify(item.name),
            server,
          };
        } else if (item.kind === "profile") {
          const raw = readFileSync(full, "utf8");
          resource = importNativeSubagent(raw, slugify(item.name), item.path.endsWith(".toml"));
        } else {
          throw new Error(`Importing project ${item.kind} is not supported directly`);
        }

        const entryId = newId("lib");
        const targetWorkspaceId = options.scope === "workspace" ? workspaceId : null;
        const targetExecutors = resolveTargetExecutors(item);
        const targets = targetExecutors.map((executor) => ({ workspaceId: targetWorkspaceId, executor }));

        this.#repo.write(() => {
          const clash = this.#repo
            .library()
            .some(
              (e) => e.resource.kind === resource.kind && e.resource.name.toLowerCase() === resource.name.toLowerCase(),
            );
          if (clash) throw new Error(`A Library entry with this name already exists: ${resource.name}`);
          this.#repo.saveLibraryEntry({
            id: entryId,
            revision: 1,
            createdAt: now,
            updatedAt: now,
            origin: {
              kind: "local_dir",
              path: full,
              fetchedAt: now,
            },
            resource,
            targets,
          });
        });

        imported.push({ entryId, kind: item.kind, name: resource.name });
      } catch (err) {
        skipped.push({
          kind: item.kind,
          name: item.name,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const status =
      options.scope === "workspace" && imported.length > 0
        ? this.syncWorkspace(workspaceId)
        : (this.listStatuses().find((s) => s.workspaceId === workspaceId) ?? this.syncWorkspace(workspaceId));

    return { imported, skipped, status };
  }
}
