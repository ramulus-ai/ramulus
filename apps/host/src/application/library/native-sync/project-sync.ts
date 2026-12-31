// Workspace / Project-level native materialization, automatic `.git/info/exclude` management,
// sibling Git Worktree following, read-only "Project's own" scanning, and portable export/apply.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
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
import type { ProjectApplyRequest, ProjectApplyResult } from "@ramulus/core";
import {
  type ExecutorId,
  instructionSetOrder,
  type LibraryEntry,
  type LibraryHook,
  type LibraryInstruction,
  type LibraryMcp,
  type LibraryResource,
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
} from "@ramulus/core";
import { loadSkillDirectory, parseFrontmatter } from "@ramulus/profile";
import { newId } from "../../../util/ids.ts";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { resolveEntryResource, resolveInstructionText } from "../catalog.ts";
import { resourceDigest } from "../plugin-files.ts";
import type { SkillStoreService } from "../skill-store.ts";
import { workspaceAssetPaths } from "./assets.ts";
import { configText, formatConfigText, readJsonObject } from "./config-text.ts";
import { extractMarkerBlock, sha256Hex } from "./markers.ts";
import { parseMcpFromNativeFile } from "./mcp-import.ts";
import type { NativePluginSkills } from "./plugin-skills.ts";
import { exportBundle, reviewBundle } from "./project-bundle.ts";
import { type ProjectSetting, syncProjectSettings, verifiedProjectConfig } from "./project-config.ts";
import { currentInstructionRecord, type InstructionOwner, reconcileInstructionFile } from "./project-instructions.ts";
import { comparisonReaders, type ProjectDelivery } from "./project-ownership.ts";
import { compareProjectSkill, type ProjectSkill, syncProjectSkills, verifiedProjectSkill } from "./project-skills.ts";
import { importNativeSubagent, preserveNativeFields } from "./subagent-import.ts";
import { listCodexMcpServers, renderCodexMcpSection, renderGrokMcpSection } from "./toml-edit.ts";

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

/** Updates only Ramulus's marker block inside `<gitCommonDir>/info/exclude` (never touches `.gitignore`). */
function updateGitInfoExclude(excludePath: string, patterns: readonly string[]): number {
  const unique = [
    ...new Set(patterns.map((p) => p.replaceAll("\\", "/").replace(/^\/+/, "").trim()).filter(Boolean)),
  ].sort();
  const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  const lines = existing ? configText(existing).split("\n") : [];
  const startIdx = lines.findIndex((l) => l.trim() === EXCLUDE_START);
  const endIdx = startIdx >= 0 ? lines.findIndex((l, i) => i > startIdx && l.trim() === EXCLUDE_END) : -1;

  let outsideLines: string[];
  if (startIdx >= 0 && endIdx >= 0) {
    outsideLines = [...lines.slice(0, startIdx), ...lines.slice(endIdx + 1)];
  } else {
    outsideLines = lines;
  }
  // Trim trailing blank lines cleanly
  while (outsideLines.length > 0 && outsideLines[outsideLines.length - 1] === "") {
    outsideLines.pop();
  }

  if (unique.length === 0) {
    if (startIdx < 0) return 0; // nothing to clean
    const next = formatConfigText(existing, outsideLines.length > 0 ? `${outsideLines.join("\n")}\n` : "");
    if (next !== existing) writeAtomic(excludePath, next);
    return 0;
  }

  const block = [EXCLUDE_START, ...unique, EXCLUDE_END];
  const nextLines = outsideLines.length > 0 ? [...outsideLines, "", ...block] : block;
  const nextContent = formatConfigText(existing, `${nextLines.join("\n")}\n`);
  if (nextContent !== existing) {
    writeAtomic(excludePath, nextContent);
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

export function verifiedProjectRecord(record: NativeAppliedRecord): boolean {
  if (!record.executor.startsWith("ws:")) return true;
  if (record.meta?.mirrorFile) return false;
  if (record.kind === "skill") return !!verifiedProjectSkill(record);
  if (record.kind === "mcp" || record.kind === "hook") return verifiedProjectConfig(record);
  return true;
}

export class ProjectSyncService {
  readonly #repo: CommandStore;
  readonly #skillStore: SkillStoreService;
  readonly #pluginSkills: NativePluginSkills;
  readonly #now: () => number;
  readonly #lastSyncedByWs = new Map<string, number>();

  readonly #backupFiles: (paths: string[]) => boolean;
  readonly #backup: (path: string) => boolean;
  readonly #installed: (spec: NativeSyncTargetSpec) => boolean;
  readonly #workspaceProblems = new Map<string, NativeSyncProblem[]>();
  get problems() {
    return [...this.#workspaceProblems.values()].flat();
  }
  #sharedPinId(workspaceId: string, entry: LibraryEntry, executors: string[]) {
    const ws = this.#repo.workspace(workspaceId);
    const config = this.#repo.librarySettings().nativeSync;
    return (
      "pin:" +
      resourceDigest([
        workspaceId,
        ws?.path,
        ws?.archived,
        entry.id,
        entry.createdAt,
        entry.revision,
        entry.disabled,
        entry.offHere,
        entry.targets,
        executors,
        config,
      ])
    );
  }

  /** The operator accepted the displayed revision for these exact assignments.
   * Ignore stale decisions. A retry returns the current status without repinning. */
  pinSharedRevision(problem: NativeSyncProblem) {
    const { workspaceId, entryId, affectedExecutors: executors, sharedRevision: revision } = problem;
    if (
      !workspaceId ||
      !entryId ||
      !revision ||
      !executors ||
      executors.length < 2 ||
      problem.skillIssue !== "shared_revision" ||
      problem.executor !== "shared-agents"
    )
      return;
    this.#repo.write(() => {
      const entry = this.#repo.libraryEntry(entryId);
      const ws = this.#repo.workspace(workspaceId);
      if (
        !entry?.pluginBundle ||
        entry.disabled ||
        entry.offHere ||
        entry.resource.kind !== "skill" ||
        !ws ||
        ws.archived ||
        !existsSync(ws.path) ||
        entry.revision !== revision ||
        this.#sharedPinId(workspaceId, entry, executors) !== problem.id ||
        !this.#repo.plugins.skillProjection(entry.id, revision)
      )
        return;
      const selected = new Set(executors);
      const targets = entry.targets.map((t) => {
        if (t.workspaceId !== workspaceId || t.mode === "disable" || !selected.delete(t.executor)) return t;
        return { ...t, pinnedRevision: revision };
      });
      if (selected.size) return;
      this.#repo.saveLibraryEntry({ ...entry, targets, updatedAt: this.#now() });
    });
  }

  compareProjectSkill(problemId: string) {
    const problem = this.problems.find((p) => p.id === problemId);
    if (!problem?.workspaceId || !problem.entryId) return null;
    const ws = this.#repo.workspace(problem.workspaceId);
    const entry = this.#repo.libraryEntry(problem.entryId);
    if (!ws || ws.archived || !entry || entry.disabled || entry.offHere) return null;
    const target = resolveLibraryTarget(entry, ws.id, problem.executor);
    if (!target.enabled || (target.pinnedRevision || entry.revision) !== problem.projectReview?.revision) return null;
    try {
      return comparisonReaders.get(problem)?.() ?? null;
    } catch {
      return null;
    }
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
    pluginSkills: NativePluginSkills;
    now?: () => number;
    backup: (path: string) => boolean;
    backupFiles: (paths: string[]) => boolean;
    installed: (spec: NativeSyncTargetSpec) => boolean;
  }) {
    this.#backup = options.backup;
    this.#backupFiles = options.backupFiles;
    this.#installed = options.installed;
    this.#repo = options.repo;
    this.#skillStore = options.skillStore;
    this.#pluginSkills = options.pluginSkills;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Follow unregistered sibling worktrees only for opted-in workspaces. */
  syncAllWorkspaces(options: ProjectSyncOptions = {}): ProjectNativeStatus[] {
    const workspaces = this.#repo.workspaces().filter((ws) => !ws.archived && existsSync(ws.path));
    const statuses: ProjectNativeStatus[] = [];
    this.#workspaceProblems.clear();
    const installations = new Map<string, boolean>();
    for (const ws of workspaces) {
      try {
        statuses.push(this.syncWorkspace(ws.id, { ...options, installations }));
      } catch (error) {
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
      }
    }
    return statuses;
  }

  /** Lists current project sync status + read-only "Project's own" native assets without mutating files. */
  listStatuses(verified?: readonly NativeAppliedRecord[]): ProjectNativeStatus[] {
    const workspaces = this.#repo.workspaces().filter((ws) => !ws.archived && existsSync(ws.path));
    const allWorkspaces = this.#repo.workspaces();
    const allApplied =
      verified ??
      this.#repo
        .nativeApplied()
        .filter((r) => verifiedProjectRecord(r) && (r.kind !== "instruction" || currentInstructionRecord(r)));
    return workspaces.map((ws) => {
      const git = resolveGitInfo(ws.path);
      const wsPrefix = `ws:${ws.id}:`;
      const wsApplied = allApplied.filter((r) => r.executor.startsWith(wsPrefix));
      const last =
        this.#lastSyncedByWs.get(ws.id) ??
        wsApplied.reduce<number | null>((acc, r) => (acc === null || r.syncedAt > acc ? r.syncedAt : acc), null);
      const excludeCount =
        git.excludePath && existsSync(git.excludePath) ? this.#countExcludedLines(git.excludePath) : 0;
      const wsByPath = new Map(allWorkspaces.map((w) => [resolve(w.path), w.id]));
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
        excludedCount: excludeCount,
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

  syncWorkspace(workspaceId: string, options: ProjectSyncOptions = {}): ProjectNativeStatus {
    const ws = this.#repo.workspace(workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);
    const now = this.#now();
    const problems: NativeSyncProblem[] = [];
    this.#workspaceProblems.set(ws.id, problems);
    const settings = this.#repo.librarySettings();
    const active =
      settings.nativeSync.enabled && settings.nativeSync.projectSync && !ws.archived && existsSync(ws.path);
    const entries = this.#repo.library();
    const git = resolveGitInfo(ws.path);
    const excludePatterns = new Set(workspaceAssetPaths(this.#repo, ws.id, ws.path));

    // Only follow unregistered siblings on explicit opt-in. Retire previously
    // managed instruction blocks only while a sibling still belongs to this repo.
    const allWorkspaces = this.#repo.workspaces();
    const wsByPath = new Map(allWorkspaces.map((w) => [resolve(w.path), w]));
    const primary = resolve(ws.path);
    const prior = this.#repo.nativeApplied().filter((r) => r.executor.startsWith(`ws:${ws.id}:`));
    const previous = prior.filter((r) => r.kind === "instruction");
    const follow = active && settings.nativeSync.followWorktrees?.includes(ws.id);
    const siblingsToConsider =
      follow || prior.some((r) => r.meta?.mirrorFile)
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
    const local = new Set(
      settings.nativeSync.localInstructionFiles?.filter((item) => item.workspaceId === ws.id).map((item) => item.file),
    );
    const sharedSkills = new Map<string, ProjectSkill[]>();
    const delivery: ProjectDelivery = {
      repo: this.#repo,
      workspaceId: ws.id,
      primary,
      roots: [primary, ...siblingsToConsider],
      activeRoots: new Set(mirrorRoots),
      exclude: excludePatterns,
      problems,
      now,
      backup: options.backup ?? this.#backup,
      backupFiles: this.#backupFiles,
      force: options.forceOverwriteIds ?? new Set(),
    };

    for (const spec of NATIVE_SYNC_SPECS) {
      const proj = spec.project;
      if (!proj) continue;
      const execKey = projectExecKey(ws.id, spec.executor);
      const prevRecords = this.#repo.nativeApplied(execKey);

      // Collect workspace-explicit enables and workspace-explicit disables (global-off overrides)
      const wsEnabledEntries: Array<{ entry: LibraryEntry; resource: LibraryResource }> = [];
      const wsDisabledMcps: LibraryEntry[] = [];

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
            if (entry.resource.kind === "mcp") wsDisabledMcps.push(entry);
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
        const order = instructionSetOrder(settings, spec.executor);
        const body = wsEnabledEntries
          .map((i) => i.resource)
          .filter((i): i is LibraryInstruction => i.kind === "instruction" && order.includes(i))
          .sort(order.compare)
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

      const skillItems = wsEnabledEntries.flatMap(({ entry, resource }): ProjectSkill[] => {
        if (resource.kind !== "skill") return [];
        const res = resolveLibraryTarget(entry, ws.id, spec.executor);
        return [
          {
            entryId: entry.id,
            skill: resource,
            revision: res.pinnedRevision || entry.revision,
            pinned: !!res.pinnedRevision,
            executor: spec.executor,
          },
        ];
      });
      if (proj.readsSharedProjectSkills) {
        for (const skill of skillItems) {
          const group = sharedSkills.get(skill.skill.name) ?? [];
          group.push(skill);
          sharedSkills.set(skill.skill.name, group);
        }
      } else if (proj.skillsDir)
        syncProjectSkills(
          delivery,
          this.#skillStore,
          this.#pluginSkills,
          spec.executor,
          proj.skillsDir,
          skillItems,
          settings.nativeSync.skillDelivery,
        );

      // 3. Project MCP + Global-Off Overrides
      if (proj.mcp) {
        const mcpItems = wsEnabledEntries.filter(
          (x): x is { entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "mcp" }> } =>
            x.resource.kind === "mcp",
        );
        this.#syncProjectMcp(delivery, spec, mcpItems, wsDisabledMcps);
      }

      // 4. Project Hooks
      if (proj.hooks) {
        const hookItems = wsEnabledEntries.filter(
          (x): x is { entry: LibraryEntry; resource: LibraryHook } => x.resource.kind === "hook",
        );
        this.#syncProjectHooks(delivery, spec, hookItems);
      }

      // 5. Project Subagents
      if (proj.subagents) {
        const profileItems = wsEnabledEntries.filter(
          (x): x is { entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "profile" }> } =>
            x.resource.kind === "profile" && x.resource.nativeSubagentEligible !== false,
        );
        this.#syncProjectSubagents(ws.id, ws.path, mirrorRoots, spec, profileItems, excludePatterns, now, {
          ...options,
          problems,
          backup: options.backup ?? this.#backup,
        });
      }
    }

    const managed = new Set<string>();
    for (const [file, owners] of plans) {
      if (local.has(file)) continue;
      for (const root of [primary, ...siblingsToConsider]) {
        const path = join(root, file);
        const records = previous.filter((r) => resolve(r.path) === path);
        const desired = root === primary || follow ? owners : [];
        if (!records.length && !desired.length) continue;
        managed.add(path);
        const applied = reconcileInstructionFile({
          repo: this.#repo,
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
    for (const old of previous) if (!managed.has(resolve(old.path))) this.#repo.deleteNativeApplied(old.id);
    // A single workspace path cannot honor two independent pins. Do not
    // install whichever revision happens to be visited first.
    const sharedSkillTargets: ProjectSkill[] = [];
    for (const [name, choices] of sharedSkills) {
      const first = choices[0];
      if (!first) continue;
      const mismatch = choices.some((s) => s.entryId !== first.entryId || s.revision !== first.revision);
      const plugin = mismatch ? choices.find((s) => this.#repo.libraryEntry(s.entryId)?.pluginBundle) : undefined;
      if (!plugin) {
        sharedSkillTargets.push(...choices);
        continue;
      }
      const affectedExecutors = choices.map((s) => s.executor);
      const entry = this.#repo.libraryEntry(plugin.entryId);
      const canPin =
        entry &&
        choices.every((s) => s.entryId === entry.id) &&
        this.#repo.plugins.skillProjection(entry.id, entry.revision);
      problems.push({
        id: canPin
          ? this.#sharedPinId(ws.id, entry, affectedExecutors)
          : projectRecordId(ws.id, "shared-agents", "skill", name),
        ...(canPin ? { sharedRevision: entry.revision } : {}),
        executor: "shared-agents",
        affectedExecutors,
        workspaceId: ws.id,
        kind: "skill",
        entryId: plugin.entryId,
        pluginSkill: true,
        skillIssue: "shared_revision",
        name,
        path: join(primary, ".agents", "skills", name),
        code: "unsupported_format",
        message: "Choose the same Skill revision for agents sharing this workspace folder.",
        detectedAt: now,
      });
    }

    syncProjectSkills(
      delivery,
      this.#skillStore,
      this.#pluginSkills,
      "shared-agents",
      ".agents/skills",
      sharedSkillTargets,
      settings.nativeSync.skillDelivery,
    );
    options.problems?.push(...problems);

    // Maintain `<gitCommonDir>/info/exclude` without ever touching `.gitignore`
    let excludedCount = 0;
    if (git.excludePath) {
      excludedCount = updateGitInfoExclude(git.excludePath, [...excludePatterns]);
    }

    this.#lastSyncedByWs.set(ws.id, now);
    const wsPrefix = `ws:${ws.id}:`;
    const wsApplied = this.#repo
      .nativeApplied()
      .filter(
        (r) =>
          r.executor.startsWith(wsPrefix) &&
          verifiedProjectRecord(r) &&
          (r.kind !== "instruction" || (!r.meta?.mirrorFile && currentInstructionRecord(r))),
      );
    const siblings = git.worktrees
      .filter((wt) => resolve(wt.path) !== resolve(ws.path))
      .map((wt) => ({
        workspaceId: wsByPath.get(resolve(wt.path))?.id ?? null,
        path: wt.path,
        branch: wt.branch,
      }));

    return {
      workspaceId: ws.id,
      projectId: ws.projectId,
      name: ws.name,
      path: ws.path,
      isGitRepo: git.isGitRepo,
      excludePath: git.excludePath,
      excludedCount,
      worktreeSiblings: siblings,
      appliedCount: wsApplied.length,
      lastSyncedAt: now,
      ownItems: this.scanProjectOwnItems(ws.path, wsApplied),
    };
  }

  #syncProjectMcp(
    ctx: ProjectDelivery,
    spec: NativeSyncTargetSpec,
    items: ReadonlyArray<{ entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "mcp" }> }>,
    disabled: LibraryEntry[],
  ) {
    const cfg = spec.project?.mcp;
    if (!cfg) return;
    const toml = cfg.format === "codex-toml" || cfg.format === "grok-toml";
    const render = cfg.format === "grok-toml" ? renderGrokMcpSection : renderCodexMcpSection;
    const settings: ProjectSetting[] = [];
    const local: ProjectSetting[] = [];
    for (const { entry, resource } of items) {
      const { name, server } = resource;
      const base = { kind: "mcp" as const, entryId: entry.id, revision: entry.revision, name };
      settings.push({
        ...base,
        entryKey: name,
        key: name,
        field: toml ? "toml" : cfg.format === "opencode" ? "mcp" : "mcpServers",
        value: toml
          ? render(name, resolveEffectiveProjectMcp(server)).trim()
          : formatProjectMcpJson(cfg.format, server, {
              executor: spec.executor,
              supportsDisabledTools: spec.mcp?.supportsDisabledTools === true,
              supportsStartupTimeout: spec.mcp?.supportsStartupTimeout === true,
            }),
      });
      for (const tool of server.disabledTools ?? []) {
        if (cfg.format === "opencode") {
          const key = `${name}_${tool}`;
          settings.push({ ...base, entryKey: `tool-deny:${key}`, field: "tools", key, value: false });
        } else if (cfg.format === "claude") {
          const key = `mcp__${name}__${tool}`;
          local.push({ ...base, entryKey: `tool-deny:${key}`, field: "deny", key, value: key });
        }
      }
    }
    for (const entry of disabled) {
      const name = entry.resource.name;
      const base = {
        kind: "mcp" as const,
        entryId: entry.id,
        revision: entry.revision,
        name,
        entryKey: `disable:${name}`,
        key: name,
      };
      if (toml && cfg.supportsInlineDisable)
        settings.push({
          ...base,
          field: "toml",
          value: `[mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}]\nenabled = false`,
        });
      else if (cfg.localDisableFile) local.push({ ...base, field: "disable", value: name });
    }
    const requireServer = syncProjectSettings(ctx, spec.executor, "mcp", cfg.path, settings, { toml });
    if (cfg.localDisableFile)
      syncProjectSettings(ctx, spec.executor, "mcp", cfg.localDisableFile, local, { requireServer });
  }

  #syncProjectHooks(
    ctx: ProjectDelivery,
    spec: NativeSyncTargetSpec,
    items: ReadonlyArray<{ entry: LibraryEntry; resource: LibraryHook }>,
  ) {
    const config = spec.project?.hooks;
    if (!config) return;
    const settings: ProjectSetting[] = [];
    for (const { entry, resource: hook } of items) {
      const key = libraryNativeHookEvent(spec.executor, hook.event);
      if (!key) continue;
      const matcher = translateLibraryHookMatcher(spec.executor, hook.event, hook.matcher);
      const value = {
        matcher,
        hooks: [
          { type: "command", command: hook.command, timeout: hook.timeout * (config.format === "gemini" ? 1000 : 1) },
        ],
      };
      settings.push({
        kind: "hook",
        entryKey: entry.id,
        entryId: entry.id,
        revision: entry.revision,
        name: hook.name,
        field: "hook",
        key,
        value,
      });
    }
    syncProjectSettings(ctx, spec.executor, "hook", config.path, settings);
  }

  #syncProjectSubagents(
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
    const prevRecords = this.#repo.nativeApplied(execKey).filter((r) => r.kind === "profile");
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
      this.#repo.deleteNativeApplied(prev.id);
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
      this.#repo.saveNativeApplied({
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
        .map((r) => `${resolve(r.path)}\0${r.entryKey}`),
    );
    const items: ProjectOwnItem[] = [];
    const library = new Set(
      this.#repo
        .library()
        .filter((e) => e.resource.kind === "skill")
        .map((e) => e.resource.name),
    );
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
              ...(library.has(d.name) ? compareProjectSkill(full, this.#skillStore.skillDirPath(d.name)) : {}),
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
              if (ownedMcpKeys.has(`${resolve(full)}\0${srv.name}`)) continue;
              pushUnique({ kind: "mcp", executor: spec.executor, name: srv.name, path: rel, summary: srv.summary });
            }
          } else {
            const obj = readJsonObject(full);
            const container = (obj?.mcpServers ?? obj?.mcp) as Record<string, unknown> | undefined;
            if (container && typeof container === "object") {
              for (const [name, def] of Object.entries(container)) {
                if (ownedMcpKeys.has(`${resolve(full)}\0${name}`) || !def || typeof def !== "object") continue;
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

  exportProject(workspaceId: string): ProjectExportBundle {
    return exportBundle(this.#repo, workspaceId, this.#now());
  }

  reviewProject(workspaceId: string, input: ProjectApplyRequest): ProjectApplyResult {
    const result = reviewBundle(this.#repo, this.#skillStore, workspaceId, input, this.#now());
    if (result.applied) result.status = this.syncWorkspace(workspaceId);
    return result;
  }

  /** Compatibility path for old clients. Merge without enabling unknown legacy resources. */
  applyProject(workspaceId: string, bundle: ProjectExportBundle) {
    const request = { bundle, mode: "merge" as const };
    const plan = this.reviewProject(workspaceId, request);
    const done = this.reviewProject(workspaceId, { ...request, version: plan.version });
    const status = done.status ?? this.listStatuses().find((p) => p.workspaceId === workspaceId);
    if (!status) throw new Error("Project unavailable");
    return { ...done, status };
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
          // Reject collisions before replacing an installed Skill's files.
          const name = resource.name.toLowerCase();
          if (this.#repo.library().some((e) => e.resource.kind === "skill" && e.resource.name.toLowerCase() === name))
            throw new Error(`A Library entry with this name already exists: ${resource.name}`);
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
