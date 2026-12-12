// Host KnowledgeService: unified authority for Global & Project dual-mode KnowledgeSources
// and lightweight Generic + Enhanced Spec workflows (with Planning Boundary, inline comments,
// task-to-Worktree/DAG dispatch & archive merge).
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  type Agent,
  type CommandOf,
  type DocSearchHit,
  type ExecutorId,
  formatAssignmentPrompt,
  type KnowledgeHistoryEntry,
  type KnowledgePromotePreview,
  type KnowledgeSource,
  normalizeRelativePath,
  permissionModeAvailable,
  type Schedule,
  type SpecArchivePreview,
  type SpecChange,
  type SpecCommentThread,
  type SpecDocumentView,
  type SpecSourceTree,
  type SpecTaskLink,
  type SpecValidationReport,
  type UnifiedDiffFile,
  type Workspace,
} from "@ramulus/core";
import {
  buildUnifiedDiff,
  extractDocumentLinks,
  extractSectionBySlug,
  parseDocumentStructure,
  reattachCommentAnchor,
  resolveSourceDocLinks,
  toggleMarkdownTask,
  updateFrontmatter,
} from "@ramulus/documents";
import { type ProfileCatalog, resolveAgentAdoption } from "@ramulus/profile";
import {
  buildSpecContextBundle,
  buildSpecRevisionPrompt,
  buildSpecScaffold,
  buildUpgradeScaffold,
  canTransitionSpecStatus,
  discoverSpecEntries,
  mergeDeltaIntoMainSpec,
  slugifySpecName,
  validateSpecChange,
} from "@ramulus/spec";
import type { Db } from "../../storage/db.ts";
import { newId } from "../../util/ids.ts";
import type { AgentAccessService, AgentPrincipal } from "../agents/access.ts";
import { collectWorkspaceEnvContext } from "../agents/env-context.ts";
import type { Executors } from "../agents/executors.ts";
import type { OrchestrationService } from "../agents/orchestration.ts";
import type { AgentRuntime } from "../agents/runtime.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { WorktreeService } from "../worktree.ts";
import {
  commitAiAction,
  commitHumanCheckpointIfDirty,
  ensureBuiltInGitRepo,
  findGitTopLevel,
  getWorkspaceHeadCommit,
  listKnowledgeGitHistory,
  rollbackKnowledgeToCommit,
  withKnowledgeGitEnv,
} from "./git-store.ts";
import {
  computeSha256,
  createWorkspaceFileLineInspector,
  KnowledgeIndexer,
  listMarkdownFiles,
  readFencedFile,
  safeKnowledgePath,
  writeFencedFile,
} from "./indexer.ts";

export type KnowledgeCommand = CommandOf<
  | "knowledge.source.mount"
  | "knowledge.source.update"
  | "knowledge.source.unmount"
  | "knowledge.source.promote"
  | "knowledge.source.reindex"
  | "knowledge.history.rollback"
  | "spec.change.create"
  | "spec.change.updateStatus"
  | "spec.change.upgradeMode"
  | "spec.doc.save"
  | "spec.comment.add"
  | "spec.comment.reply"
  | "spec.comment.resolve"
  | "spec.reviseWithAgent"
  | "spec.task.toggle"
  | "spec.task.dispatch"
  | "spec.change.archive"
>;

export interface KnowledgeServiceOptions {
  db: Db;
  repo: CommandStore;
  hostId: string;
  hostName?: string;
  dataDir: string;
  executors: Executors;
  runtime: AgentRuntime;
  agentAccess: AgentAccessService;
  profileCatalog: ProfileCatalog;
  worktrees?: WorktreeService;
  orchestration?: OrchestrationService;
  cliVersion: string;
  schedules?: () => Schedule[];
  envReadiness?: () => {
    terminals?: readonly import("@ramulus/core").TerminalInfo[];
    browserReady?: boolean;
    computerReady?: boolean;
  };
  getEnv?: () => NodeJS.ProcessEnv;
  now?: () => number;
}

type CommandResult = Record<string, string> | null;
export type KnowledgeCommandOutcome = CommandResult | (() => Promise<CommandResult>);

export class KnowledgeService {
  private readonly db: Db;
  private readonly repo: CommandStore;
  private readonly hostId: string;
  private readonly hostName: string | undefined;
  private readonly knowledgeRoot: string;
  private readonly executors: Executors;
  private readonly runtime: AgentRuntime;
  private readonly agentAccess: AgentAccessService;
  private readonly profileCatalog: ProfileCatalog;
  private readonly worktrees: WorktreeService | undefined;
  private readonly orchestration: OrchestrationService | undefined;
  private readonly cliVersion: string;
  private readonly schedules: (() => Schedule[]) | undefined;
  private readonly envReadiness:
    | (() => {
        terminals?: readonly import("@ramulus/core").TerminalInfo[];
        browserReady?: boolean;
        computerReady?: boolean;
      })
    | undefined;
  private readonly getEnv: (() => NodeJS.ProcessEnv) | undefined;
  private readonly now: () => number;
  readonly indexer: KnowledgeIndexer;

  constructor(options: KnowledgeServiceOptions) {
    this.db = options.db;
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.hostName = options.hostName;
    this.knowledgeRoot = resolve(join(options.dataDir, "knowledge"));
    this.executors = options.executors;
    this.runtime = options.runtime;
    this.agentAccess = options.agentAccess;
    this.profileCatalog = options.profileCatalog;
    this.worktrees = options.worktrees;
    this.orchestration = options.orchestration;
    this.cliVersion = options.cliVersion;
    this.schedules = options.schedules;
    this.envReadiness = options.envReadiness;
    this.getEnv = options.getEnv;
    this.now = options.now ?? Date.now;
    this.indexer = new KnowledgeIndexer(this.db, {
      onReindexed: (sourceId, docCount) => {
        this.repo.write(() => {
          const src = this.repo.knowledgeSource(sourceId);
          if (src && src.docCount !== docCount) {
            this.repo.saveKnowledgeSource({ ...src, docCount, updatedAt: this.now() });
          }
          this.repo.docIndexUpdated(sourceId, docCount);
        });
      },
    });
  }

  private startupReindexTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  /** Starts watching existing sources and schedules index freshness checks off cold start. */
  start() {
    let sources: KnowledgeSource[] = [];
    try {
      sources = this.repo.knowledgeSources();
    } catch (error) {
      console.warn("[host:knowledge] Failed to read knowledge sources on start:", error);
      return;
    }
    const reindexAll = () => {
      if (this.disposed) return;
      for (const source of sources) {
        if (this.disposed) break;
        if (!existsSync(source.rootPath)) continue;
        try {
          const ws = source.workspaceId ? this.repo.workspace(source.workspaceId) : null;
          const res = this.indexer.reindexSource(source, {
            workspaceRoot: ws?.path ?? null,
            workspaceId: source.workspaceId,
            now: this.now(),
          });
          if (source.docCount !== res.docCount) {
            this.repo.write(() => {
              this.repo.saveKnowledgeSource({ ...source, docCount: res.docCount, updatedAt: this.now() });
            });
          }
          this.indexer.watchSource(source, () =>
            source.workspaceId ? (this.repo.workspace(source.workspaceId)?.path ?? null) : null,
          );
        } catch {
          // Non-fatal on startup if a mounted path is temporarily unavailable.
        }
      }
    };
    if (process.env.VITEST) {
      reindexAll();
      return;
    }
    // Defer filesystem scanning off synchronous Host cold start so HTTP/SSE and Supervisor readiness never stall.
    this.startupReindexTimer = setTimeout(() => {
      this.startupReindexTimer = null;
      reindexAll();
    }, 250);
    this.startupReindexTimer.unref?.();
  }

  dispose() {
    this.disposed = true;
    if (this.startupReindexTimer) {
      clearTimeout(this.startupReindexTimer);
      this.startupReindexTimer = null;
    }
    this.indexer.dispose();
  }

  // ── Internal helpers ────────────────────────────────────────────────────────

  private requireSource(id: string): KnowledgeSource {
    const source = this.repo.knowledgeSource(id);
    if (!source) throw new CommandError("not_found", `Knowledge source not found: ${id}`);
    return source;
  }

  private requireChange(id: string): { change: SpecChange; source: KnowledgeSource } {
    const change = this.repo.specChange(id);
    if (!change) throw new CommandError("not_found", `Spec change not found: ${id}`);
    return { change, source: this.requireSource(change.sourceId) };
  }

  private resolveWorkspaceForSource(source: KnowledgeSource): Workspace | null {
    if (source.workspaceId) {
      const ws = this.repo.workspace(source.workspaceId);
      if (ws) return ws;
    }
    if (source.repoKey) {
      const sibling = this.repo.workspaces().find((w) => !w.archived && w.git?.repoKey === source.repoKey && w.primary);
      if (sibling) return sibling;
      return this.repo.workspaces().find((w) => !w.archived && w.git?.repoKey === source.repoKey) ?? null;
    }
    return null;
  }

  private workingCopiesForSource(source: KnowledgeSource): Workspace[] {
    if (source.scope !== "project") return [];
    const primaryWs = this.resolveWorkspaceForSource(source);
    if (!primaryWs) return [];
    const repoKey = source.repoKey ?? primaryWs.git?.repoKey;
    if (!repoKey) return [primaryWs];
    return this.repo
      .workspaces()
      .filter((w) => !w.archived && w.git?.repoKey === repoKey)
      .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
  }

  private resolveSourceRoot(source: KnowledgeSource, workingCopyWorkspaceId?: string | null): string {
    if (source.scope === "project" && workingCopyWorkspaceId && workingCopyWorkspaceId !== source.workspaceId) {
      const copies = this.workingCopiesForSource(source);
      const target = copies.find((w) => w.id === workingCopyWorkspaceId);
      if (target) {
        const sub = source.config.subPath ? normalizeRelativePath(source.config.subPath) : "";
        return sub ? join(target.path, sub) : target.path;
      }
    }
    return source.rootPath;
  }

  private withGitEnv<T>(fn: () => T): T {
    return withKnowledgeGitEnv(this.getEnv?.(), fn);
  }

  private gitRepoRootForSource(source: KnowledgeSource): string | null {
    return this.withGitEnv(() => {
      if (source.scope !== "project") {
        const baseRoot = source.config.externalStoreRoot
          ? resolve(source.config.externalStoreRoot)
          : this.knowledgeRoot;
        if (ensureBuiltInGitRepo(baseRoot)) return baseRoot;
        return findGitTopLevel(source.rootPath);
      }
      return findGitTopLevel(source.rootPath);
    });
  }

  private withBuiltInGitBoundary<T>(
    source: KnowledgeSource,
    meta: { action: string; summary: string; agentId?: string | null },
    fn: () => T,
  ): { result: T; commit: string | null } {
    return this.withGitEnv(() => {
      const isManagedGlobal = source.scope !== "project";
      const gitRoot = isManagedGlobal ? this.gitRepoRootForSource(source) : null;
      if (gitRoot) {
        commitHumanCheckpointIfDirty(gitRoot, source.rootPath, source.id);
      }
      const result = fn();
      let commit: string | null = null;
      if (gitRoot) {
        commit = commitAiAction(gitRoot, source.rootPath, {
          action: meta.action,
          sourceId: source.id,
          summary: meta.summary,
          ...(meta.agentId !== undefined ? { agentId: meta.agentId } : {}),
        });
      }
      return { result, commit };
    });
  }

  private reindexAndSyncSource(source: KnowledgeSource, force = false): KnowledgeSource {
    return this.repo.write(() => {
      const ws = this.resolveWorkspaceForSource(source);
      const revision = this.indexer.indexRevision;
      const { docCount } = this.indexer.reindexSource(source, {
        workspaceRoot: ws?.path ?? null,
        workspaceId: ws?.id ?? source.workspaceId,
        force,
        now: this.now(),
      });
      let updated = source;
      if (revision !== this.indexer.indexRevision || source.docCount !== docCount) {
        updated = { ...source, docCount, updatedAt: this.now() };
        this.repo.saveKnowledgeSource(updated);
        this.repo.docIndexUpdated(source.id, docCount);
      }
      if (source.domain === "spec") {
        this.syncSpecChangesFromDisk(updated);
      }
      return this.repo.knowledgeSource(source.id) ?? updated;
    });
  }

  private syncSpecChangesFromDisk(source: KnowledgeSource): SpecChange[] {
    const mdPaths = listMarkdownFiles(source.rootPath);
    const fileInputs = mdPaths.map((relPath) => {
      const abs = join(source.rootPath, relPath);
      const content = readFileSync(abs, "utf8");
      const st = statSync(abs);
      return { relPath, content, sizeBytes: st.size, digest: computeSha256(content) };
    });
    const discovered = discoverSpecEntries(fileInputs);
    if (source.config.layoutHint !== discovered.layoutHint) {
      this.repo.saveKnowledgeSource({
        ...source,
        config: { ...source.config, layoutHint: discovered.layoutHint },
        updatedAt: this.now(),
      });
    }

    const existingList = this.repo.specChanges(source.id);
    const byRel = new Map(existingList.map((c) => [c.relPath, c]));
    const commentsBySource = this.repo.specComments({ sourceId: source.id });
    const seenIds = new Set<string>();
    const results: SpecChange[] = [];
    const ts = this.now();

    for (const entry of discovered.entries) {
      const prev = byRel.get(entry.relPath);
      const id = prev?.id ?? newId("spc");
      seenIds.add(id);

      const entryPaths = new Set(entry.files.map((f) => f.relPath));
      const openComments = commentsBySource.filter(
        (th) => th.status === "open" && (th.changeId === id || entryPaths.has(th.relPath)),
      );
      const filesWithCounts = entry.files.map((f) => ({
        ...f,
        openComments: openComments.filter((c) => c.relPath === f.relPath).length,
      }));

      const parsedStatus =
        entry.segment === "archive"
          ? "archived"
          : (prev?.status ??
            (entry.frontmatterStatus === "draft" ||
            entry.frontmatterStatus === "review" ||
            entry.frontmatterStatus === "approved" ||
            entry.frontmatterStatus === "implementing" ||
            entry.frontmatterStatus === "verifying" ||
            entry.frontmatterStatus === "archived" ||
            entry.frontmatterStatus === "abandoned"
              ? entry.frontmatterStatus
              : "draft"));

      const next: SpecChange = {
        id,
        sourceId: source.id,
        slug: entry.slug,
        mode: prev?.mode === "structured" ? "structured" : entry.mode,
        status: parsedStatus,
        segment: entry.segment,
        title: entry.title,
        relPath: entry.relPath,
        primaryFile: entry.primaryFile,
        linkedWorkspaceId: prev?.linkedWorkspaceId ?? source.workspaceId,
        linkedAgentIds: prev?.linkedAgentIds ?? [],
        coordinationId: prev?.coordinationId ?? null,
        taskTotal: entry.taskTotal,
        taskDone: entry.taskDone,
        openCommentCount: openComments.length,
        files: filesWithCounts,
        archivedAt: prev?.archivedAt ?? (entry.segment === "archive" ? ts : null),
        archiveSummary: prev?.archiveSummary ?? null,
        updatedAt: prev ? prev.updatedAt : ts,
      };
      // Only emit upsert if changed or new to avoid redundant SSE churn.
      if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
        this.repo.saveSpecChange({ ...next, updatedAt: ts });
      }
      results.push(next);
    }

    for (const old of existingList) {
      if (!seenIds.has(old.id)) {
        this.repo.deleteSpecChange(old.id);
      }
    }
    return results;
  }

  private reattachCommentsForDoc(sourceId: string, relPath: string, content: string) {
    const threads = this.repo.specComments({ sourceId, relPath });
    const ts = this.now();
    for (const thread of threads) {
      if (thread.status === "resolved") continue;
      const res = reattachCommentAnchor(content, thread.anchor);
      const nextStatus = res.matched ? "open" : "orphaned";
      if (
        nextStatus !== thread.status ||
        res.anchor.lineStart !== thread.anchor.lineStart ||
        res.anchor.lineEnd !== thread.anchor.lineEnd
      ) {
        this.repo.saveSpecComment({
          ...thread,
          status: nextStatus,
          anchor: res.anchor,
          updatedAt: ts,
        });
      }
    }
  }

  // ── Queries ─────────────────────────────────────────────────────────────────

  listSources(domain?: "spec", principal?: AgentPrincipal | null): KnowledgeSource[] {
    let sources = this.repo.knowledgeSources(domain);
    if (principal) {
      sources = sources.filter((s) => this.sourceVisibleToAgent(principal, s));
    }
    return sources;
  }

  sourceVisibleToAgent(principal: AgentPrincipal, source: KnowledgeSource): boolean {
    if (
      source.domain === "spec" &&
      principal.scopeFence?.kind === "spec" &&
      principal.scopeFence.allowedSourceIds.length > 0
    ) {
      return principal.scopeFence.allowedSourceIds.includes(source.id);
    }
    if (source.scope === "global_shared") return true;
    if (source.workspaceId) return this.agentAccess.workspaceVisible(principal, source.workspaceId);
    return true;
  }

  searchDocuments(input: {
    query: string;
    domain?: "spec";
    sourceId?: string;
    scope?: KnowledgeSource["scope"];
    limit?: number;
    principal?: AgentPrincipal | null;
  }): DocSearchHit[] {
    let allowedSourceIds: string[] | null = null;
    if (input.principal) {
      allowedSourceIds = this.listSources(input.domain, input.principal).map((s) => s.id);
    }
    return this.indexer.search({
      query: input.query,
      ...(input.domain !== undefined ? { domain: input.domain } : {}),
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      allowedSourceIds,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  }

  getSourceHistory(sourceId: string, limit = 30, signal?: AbortSignal): Promise<KnowledgeHistoryEntry[]> {
    return this.withGitEnv(() => {
      const source = this.requireSource(sourceId);
      const externalRoot = source.config.externalStoreRoot;
      const managedRoot = source.scope === "project" ? null : externalRoot ? resolve(externalRoot) : this.knowledgeRoot;
      return listKnowledgeGitHistory(source.rootPath, managedRoot, limit, signal);
    });
  }

  previewPromoteSource(sourceId: string, targetWorkspaceId: string, targetSubPath: string): KnowledgePromotePreview {
    const source = this.requireSource(sourceId);
    const ws = this.repo.workspace(targetWorkspaceId);
    if (!ws) throw new CommandError("not_found", "Target workspace not found");
    const normSub = normalizeRelativePath(targetSubPath);
    if (!normSub) throw new CommandError("invalid_path", "Provide a valid target relative path");
    const targetRoot = safeKnowledgePath(ws.path, normSub).abs;

    const srcFiles = listMarkdownFiles(source.rootPath);
    const files: UnifiedDiffFile[] = [];
    const conflictPaths: string[] = [];

    for (const rel of srcFiles) {
      const srcContent = readFileSync(join(source.rootPath, rel), "utf8");
      const dstAbs = join(targetRoot, rel);
      const dstContent = existsSync(dstAbs) ? readFileSync(dstAbs, "utf8") : null;
      const diff = buildUnifiedDiff(`${normSub}/${rel}`, dstContent, srcContent);
      files.push(diff);
      if (dstContent !== null && dstContent !== srcContent) {
        conflictPaths.push(`${normSub}/${rel}`);
      }
    }
    return { sourceId, targetWorkspaceId, targetSubPath: normSub, files, conflictPaths };
  }

  // ── Spec Queries ────────────────────────────────────────────────────────────

  getSpecTree(sourceId: string): SpecSourceTree {
    const source = this.requireSource(sourceId);
    if (source.domain !== "spec") throw new CommandError("invalid_domain", "Source is not a Spec source");
    const synced = this.reindexAndSyncSource(source);
    return {
      source: synced,
      changes: this.repo.specChanges(source.id),
      entries: this.indexer.listEntries(source.id),
    };
  }

  getSpecChange(changeId: string): SpecChange {
    const { change, source } = this.requireChange(changeId);
    this.repo.write(() => this.syncSpecChangesFromDisk(source));
    return this.repo.specChange(change.id) ?? change;
  }

  getSpecDocument(
    sourceId: string,
    relPath: string,
    opts?: { workingCopyWorkspaceId?: string | null; section?: string | null },
  ): SpecDocumentView {
    const source = this.requireSource(sourceId);
    const copies = this.workingCopiesForSource(source);
    const activeCopyId =
      opts?.workingCopyWorkspaceId && copies.some((w) => w.id === opts.workingCopyWorkspaceId)
        ? opts.workingCopyWorkspaceId
        : source.workspaceId;
    const rootDir = this.resolveSourceRoot(source, activeCopyId);
    const { rel, content, digest } = readFencedFile(rootDir, relPath);
    const knownPaths = new Set(listMarkdownFiles(rootDir));
    const structure = parseDocumentStructure(content, basename(rel, ".md"));
    const { links, codeAnchors } = extractDocumentLinks(content, rel);
    const resolvedLinks = resolveSourceDocLinks(links, knownPaths);
    const ws = this.resolveWorkspaceForSource(source);
    const inspector = createWorkspaceFileLineInspector(ws?.path ?? null);
    const verifiedAnchors = codeAnchors.map((a) => {
      const total = inspector.lineCount(a.targetPath);
      const broken =
        ws !== null &&
        (total === null || (a.lineStart !== null && a.lineStart > total) || (a.lineEnd !== null && a.lineEnd > total));
      return {
        ...a,
        targetWorkspaceId: ws?.id ?? source.workspaceId,
        broken,
        reason: broken ? (total === null ? "File not found" : `Exceeds ${total} lines`) : null,
      };
    });

    const change =
      this.repo.specChanges(source.id).find((c) => c.primaryFile === rel || c.files.some((f) => f.relPath === rel)) ??
      null;
    const comments = this.repo.specComments({ sourceId: source.id, relPath: rel });
    const taskLinks = change ? this.repo.specTaskLinks(change.id) : [];

    const effectiveContent = opts?.section
      ? (extractSectionBySlug(content, opts.section)?.content ?? content)
      : content;

    return {
      sourceId: source.id,
      changeId: change?.id ?? null,
      relPath: rel,
      title: structure.title,
      content: effectiveContent,
      digest,
      headings: structure.headings,
      tasks: structure.tasks,
      links: resolvedLinks,
      codeAnchors: verifiedAnchors,
      mermaidBlocks: structure.mermaidBlocks,
      comments,
      taskLinks,
      workingCopyWorkspaceId: activeCopyId,
      availableWorkingCopies: copies.map((w) => ({
        workspaceId: w.id,
        name: w.name,
        branch: w.branch,
        primary: w.primary,
      })),
    };
  }

  validateChange(changeId: string): SpecValidationReport {
    const { change, source } = this.requireChange(changeId);
    const files = change.files.map((f) => ({
      relPath: f.relPath,
      content: readFencedFile(source.rootPath, f.relPath).content,
    }));
    const allPaths = new Set(listMarkdownFiles(source.rootPath));
    const openComments = this.repo
      .specComments({ sourceId: source.id })
      .filter(
        (c) => c.status === "open" && (c.changeId === change.id || change.files.some((f) => f.relPath === c.relPath)),
      ).length;
    const hasActiveAgents = change.linkedAgentIds.some((id) => {
      const a = this.repo.agent(id);
      return a?.state === "running" || a?.state === "pending" || a?.state === "waiting";
    });
    return validateSpecChange({
      change,
      files,
      allSourcePaths: allPaths,
      openComments,
      hasActiveAgents,
    });
  }

  previewArchiveChange(changeId: string): SpecArchivePreview {
    const { change, source } = this.requireChange(changeId);
    const dateStamp = new Date(this.now()).toISOString().slice(0, 10);
    const targetArchivePath = `archive/${dateStamp}-${change.slug}`;
    const deltaMerges: UnifiedDiffFile[] = [];
    const warnings: string[] = [];

    for (const file of change.files) {
      if (file.role === "delta") {
        const { content } = readFencedFile(source.rootPath, file.relPath);
        const match = /\/specs\/(.+?)\/spec\.md$/i.exec(file.relPath);
        const domain = match?.[1] ?? change.slug;
        const targetMainPath = `specs/${domain}/spec.md`;
        const mainAbs = join(source.rootPath, targetMainPath);
        const mainMarkdown = existsSync(mainAbs) ? readFileSync(mainAbs, "utf8") : null;
        const merged = mergeDeltaIntoMainSpec({
          targetMainPath,
          domainName: domain,
          mainMarkdown,
          deltaMarkdown: content,
        });
        deltaMerges.push(merged.diff);
        warnings.push(...merged.warnings);
      }
    }

    const ws = this.resolveWorkspaceForSource(source);

    return {
      changeId: change.id,
      targetArchivePath,
      deltaMerges,
      linkedCommits: ws
        ? [this.withGitEnv(() => getWorkspaceHeadCommit(ws.path))].filter((x): x is string => Boolean(x))
        : [],
      linkedAgentIds: change.linkedAgentIds,
      warnings,
    };
  }

  // ── Command Dispatcher ──────────────────────────────────────────────────────

  applyCommand(
    cmd: KnowledgeCommand,
    actor: { kind: "operator" | "agent"; agentPrincipal?: AgentPrincipal | null; label?: string },
  ): KnowledgeCommandOutcome {
    const outcome = this.withGitEnv(() => this.applyCommandInner(cmd, actor));
    if (typeof outcome === "function") {
      return () => this.withGitEnv(outcome);
    }
    return outcome;
  }

  private applyCommandInner(
    cmd: KnowledgeCommand,
    actor: { kind: "operator" | "agent"; agentPrincipal?: AgentPrincipal | null; label?: string },
  ): KnowledgeCommandOutcome {
    const ts = this.now();

    switch (cmd.type) {
      // ── Knowledge Sources ──
      case "knowledge.source.mount": {
        let rootPath: string;
        let projectId = cmd.projectId;
        const workspaceId = cmd.workspaceId;
        let repoKey: string | null = null;
        let gitBacked = false;

        if (cmd.scope === "project") {
          if (!workspaceId) throw new CommandError("invalid", "In-repo project mode requires a workspace");
          const ws = this.repo.workspace(workspaceId);
          if (!ws) throw new CommandError("not_found", "Target workspace not found");
          projectId = ws.projectId;
          repoKey = ws.git?.repoKey ?? null;
          const sub = cmd.subPath ? normalizeRelativePath(cmd.subPath) : "";
          if (cmd.subPath && !sub) throw new CommandError("invalid_path", "Invalid subdirectory path");
          rootPath = sub ? safeKnowledgePath(ws.path, sub).abs : resolve(ws.path);
          if (cmd.initializeIfMissing) mkdirSync(rootPath, { recursive: true });
          else if (!existsSync(rootPath)) throw new CommandError("not_found", `Directory not found: ${rootPath}`);
          gitBacked = Boolean(findGitTopLevel(rootPath));
        } else if (cmd.scope === "global_bound") {
          const ws = workspaceId ? this.repo.workspace(workspaceId) : null;
          if (workspaceId && !ws) throw new CommandError("not_found", "Bound workspace not found");
          if (ws) {
            projectId = ws.projectId;
            repoKey = ws.git?.repoKey ?? null;
          }
          const baseRoot = cmd.externalStoreRoot ? resolve(cmd.externalStoreRoot) : this.knowledgeRoot;
          gitBacked = ensureBuiltInGitRepo(baseRoot);
          const slug = `${slugifySpecName(cmd.label)}-${newId("s").slice(-5)}`;
          const bucket = repoKey ?? workspaceId ?? projectId ?? "unbound";
          rootPath = join(baseRoot, cmd.domain, "repos", bucket, slug);
          mkdirSync(rootPath, { recursive: true });
        } else {
          const baseRoot = cmd.externalStoreRoot ? resolve(cmd.externalStoreRoot) : this.knowledgeRoot;
          gitBacked = ensureBuiltInGitRepo(baseRoot);
          const slug = `${slugifySpecName(cmd.label)}-${newId("s").slice(-5)}`;
          rootPath = join(baseRoot, cmd.domain, "global", slug);
          mkdirSync(rootPath, { recursive: true });
        }

        const source: KnowledgeSource = {
          id: newId("ks"),
          domain: cmd.domain,
          scope: cmd.scope,
          hostId: this.hostId,
          projectId,
          workspaceId,
          repoKey,
          rootPath,
          label: cmd.label,
          gitBacked,
          config: {
            subPath: cmd.subPath,
            externalStoreRoot: cmd.externalStoreRoot,
            linkedWorkspaceIds: cmd.linkedWorkspaceIds,
            linkedProjectIds: cmd.linkedProjectIds,
            layoutHint: null,
          },
          docCount: 0,
          createdAt: ts,
          updatedAt: ts,
        };
        this.repo.saveKnowledgeSource(source);
        const synced = this.reindexAndSyncSource(source, true);
        this.indexer.watchSource(synced, () => this.resolveWorkspaceForSource(synced)?.path ?? null);
        return { sourceId: synced.id, rootPath: synced.rootPath };
      }

      case "knowledge.source.update": {
        const source = this.requireSource(cmd.sourceId);
        const cfgPatch = cmd.config;
        const nextConfig = cfgPatch
          ? {
              subPath: cfgPatch.subPath ?? source.config.subPath,
              externalStoreRoot:
                cfgPatch.externalStoreRoot !== undefined ? cfgPatch.externalStoreRoot : source.config.externalStoreRoot,
              linkedWorkspaceIds: cfgPatch.linkedWorkspaceIds ?? source.config.linkedWorkspaceIds,
              linkedProjectIds: cfgPatch.linkedProjectIds ?? source.config.linkedProjectIds,
              layoutHint: cfgPatch.layoutHint !== undefined ? cfgPatch.layoutHint : source.config.layoutHint,
            }
          : source.config;
        const next: KnowledgeSource = {
          ...source,
          ...(cmd.label ? { label: cmd.label } : {}),
          config: nextConfig,
          updatedAt: ts,
        };
        this.repo.saveKnowledgeSource(next);
        return { sourceId: next.id };
      }

      case "knowledge.source.unmount": {
        const source = this.requireSource(cmd.sourceId);
        this.indexer.unwatchSource(source.id);
        this.repo.deleteKnowledgeSource(source.id);
        if (cmd.deleteManagedFiles && source.scope !== "project" && source.rootPath.startsWith(this.knowledgeRoot)) {
          rmSync(source.rootPath, { recursive: true, force: true });
        }
        return { sourceId: source.id };
      }

      case "knowledge.source.promote": {
        const source = this.requireSource(cmd.sourceId);
        const preview = this.previewPromoteSource(source.id, cmd.targetWorkspaceId, cmd.targetSubPath);
        if (preview.conflictPaths.length > 0 && !cmd.overwriteExisting) {
          throw new CommandError(
            "conflict",
            `Target workspace already has ${preview.conflictPaths.length} conflicting file(s); confirm overwrite to continue publishing`,
            { conflicts: preview.conflictPaths.join(",") },
          );
        }
        const ws = this.repo.workspace(cmd.targetWorkspaceId);
        if (!ws) throw new CommandError("not_found", "Target workspace not found");
        const targetRoot = safeKnowledgePath(ws.path, preview.targetSubPath).abs;
        mkdirSync(targetRoot, { recursive: true });
        const srcFiles = listMarkdownFiles(source.rootPath);
        for (const rel of srcFiles) {
          const dst = safeKnowledgePath(targetRoot, rel).abs;
          mkdirSync(dirname(dst), { recursive: true });
          copyFileSync(join(source.rootPath, rel), dst);
        }
        if (cmd.switchToProjectScope) {
          this.indexer.unwatchSource(source.id);
          const switched: KnowledgeSource = {
            ...source,
            scope: "project",
            projectId: ws.projectId,
            workspaceId: ws.id,
            repoKey: ws.git?.repoKey ?? source.repoKey,
            rootPath: targetRoot,
            gitBacked: Boolean(findGitTopLevel(targetRoot)),
            config: { ...source.config, subPath: preview.targetSubPath },
            updatedAt: ts,
          };
          this.repo.saveKnowledgeSource(switched);
          this.reindexAndSyncSource(switched, true);
          this.indexer.watchSource(switched, () => ws.path);
        }
        return { sourceId: source.id, copiedFiles: String(srcFiles.length), targetSubPath: preview.targetSubPath };
      }

      case "knowledge.source.reindex": {
        const targets = cmd.sourceId ? [this.requireSource(cmd.sourceId)] : this.repo.knowledgeSources();
        let total = 0;
        for (const src of targets) {
          const updated = this.reindexAndSyncSource(src, true);
          total += updated.docCount;
        }
        return { indexedSources: String(targets.length), docCount: String(total) };
      }

      case "knowledge.history.rollback": {
        const source = this.requireSource(cmd.sourceId);
        const gitRoot = this.gitRepoRootForSource(source);
        if (!gitRoot) throw new CommandError("unavailable", "Git version history is not enabled for this source");
        const rolled = rollbackKnowledgeToCommit(gitRoot, source.rootPath, source.id, cmd.commit);
        if (!rolled.ok) throw new CommandError("git_error", rolled.error ?? "Rollback failed");
        this.reindexAndSyncSource(source, true);
        return { sourceId: source.id, commit: rolled.newCommit ?? cmd.commit };
      }

      // ── Spec Commands ──
      case "spec.change.create": {
        const source = this.requireSource(cmd.sourceId);
        if (source.domain !== "spec") throw new CommandError("invalid_domain", "Target source is not a Spec source");
        const prefix = source.config.layoutHint === "openspec" ? "openspec" : "";
        const scaffold = buildSpecScaffold({
          title: cmd.title,
          ...(cmd.slug !== undefined ? { slug: cmd.slug } : {}),
          mode: cmd.mode,
          summary: cmd.summary,
          ...(cmd.initialContent !== undefined ? { initialContent: cmd.initialContent } : {}),
          prefix,
        });
        this.withBuiltInGitBoundary(
          source,
          {
            action: "spec.create",
            summary: `feat(spec): create ${scaffold.slug}`,
            ...(actor.agentPrincipal?.agentId ? { agentId: actor.agentPrincipal.agentId } : {}),
          },
          () => {
            for (const f of scaffold.files) {
              writeFencedFile(source.rootPath, f.relPath, f.content);
            }
          },
        );
        this.reindexAndSyncSource(source, true);
        const created = this.repo.specChanges(source.id).find((c) => c.relPath === scaffold.relPath);
        if (created && cmd.linkedWorkspaceId) {
          this.repo.saveSpecChange({ ...created, linkedWorkspaceId: cmd.linkedWorkspaceId, updatedAt: ts });
        }
        return { sourceId: source.id, changeId: created?.id ?? "", primaryFile: scaffold.primaryFile };
      }

      case "spec.change.updateStatus": {
        const { change, source } = this.requireChange(cmd.changeId);
        if (actor.kind === "agent" && (cmd.status === "approved" || cmd.status === "archived")) {
          throw new CommandError("forbidden", "Only human operators can approve or archive Spec changes");
        }
        if (!canTransitionSpecStatus(change.status, cmd.status)) {
          throw new CommandError(
            "invalid_transition",
            `Cannot transition status from ${change.status} to ${cmd.status}`,
          );
        }
        // Keep frontmatter status synced in primary file.
        try {
          const primary = readFencedFile(source.rootPath, change.primaryFile);
          const nextContent = updateFrontmatter(primary.content, { status: cmd.status });
          writeFencedFile(source.rootPath, change.primaryFile, nextContent);
        } catch {}
        this.repo.saveSpecChange({ ...change, status: cmd.status, updatedAt: ts });
        this.reindexAndSyncSource(source);
        return { changeId: change.id, status: cmd.status };
      }

      case "spec.change.upgradeMode": {
        const { change, source } = this.requireChange(cmd.changeId);
        const existingPaths = new Set(listMarkdownFiles(source.rootPath));
        const upgrade = buildUpgradeScaffold({
          title: change.title,
          slug: change.slug,
          currentRelPath: change.relPath,
          existingRelPaths: existingPaths,
          ...(cmd.files !== undefined ? { requestedFiles: cmd.files } : {}),
        });
        this.withBuiltInGitBoundary(
          source,
          { action: "spec.upgrade", summary: `feat(spec): upgrade ${change.slug} to ${cmd.targetMode}` },
          () => {
            // If upgrading from single generic file, copy original into proposal.md first.
            if (/\.md$/i.test(change.relPath)) {
              const orig = readFencedFile(source.rootPath, change.relPath);
              const proposalTarget = `${upgrade.nextRelPath}/proposal.md`;
              if (!existingPaths.has(proposalTarget)) {
                writeFencedFile(
                  source.rootPath,
                  proposalTarget,
                  updateFrontmatter(orig.content, { mode: cmd.targetMode }),
                );
              }
            }
            for (const f of upgrade.files) {
              if (!existsSync(join(source.rootPath, f.relPath))) {
                writeFencedFile(source.rootPath, f.relPath, f.content);
              }
            }
          },
        );
        this.reindexAndSyncSource(source, true);
        const upgraded = this.repo.specChanges(source.id).find((c) => c.relPath === upgrade.nextRelPath) ?? change;
        return { changeId: upgraded.id, mode: cmd.targetMode, createdFiles: String(upgrade.files.length) };
      }

      case "spec.doc.save": {
        const source = this.requireSource(cmd.sourceId);
        const rootDir = this.resolveSourceRoot(source, cmd.workingCopyWorkspaceId);
        const performSave = () => writeFencedFile(rootDir, cmd.relPath, cmd.content, cmd.expectedDigest);
        const saved =
          actor.kind === "agent"
            ? this.withBuiltInGitBoundary(
                source,
                {
                  action: "spec.doc.save",
                  summary: `docs(spec): update ${cmd.relPath}`,
                  ...(actor.agentPrincipal?.agentId ? { agentId: actor.agentPrincipal.agentId } : {}),
                },
                performSave,
              ).result
            : performSave();

        this.reattachCommentsForDoc(source.id, saved.rel, cmd.content);
        this.reindexAndSyncSource(source);
        return { sourceId: source.id, relPath: saved.rel, digest: saved.digest };
      }

      case "spec.comment.add": {
        const source = this.requireSource(cmd.sourceId);
        const rel = normalizeRelativePath(cmd.relPath);
        if (!rel) throw new CommandError("invalid_path", "Invalid document path");
        const thread: SpecCommentThread = {
          id: newId("cmt"),
          sourceId: source.id,
          relPath: rel,
          changeId: cmd.changeId,
          status: "open",
          kind: cmd.kind,
          anchor: cmd.anchor,
          messages: [
            {
              id: newId("cm"),
              authorKind: actor.kind === "agent" ? "agent" : "human",
              authorId: actor.agentPrincipal?.agentId ?? "operator",
              authorLabel: actor.label ?? (actor.kind === "agent" ? "Agent" : "You"),
              body: cmd.body,
              createdAt: ts,
            },
          ],
          createdAt: ts,
          updatedAt: ts,
        };
        this.repo.saveSpecComment(thread);
        this.syncSpecChangesFromDisk(source);
        return { threadId: thread.id };
      }

      case "spec.comment.reply": {
        const thread = this.repo.specComment(cmd.threadId);
        if (!thread) throw new CommandError("not_found", `Annotation thread not found: ${cmd.threadId}`);
        const next: SpecCommentThread = {
          ...thread,
          status: cmd.resolve ? "resolved" : thread.status,
          messages: [
            ...thread.messages,
            {
              id: newId("cm"),
              authorKind: actor.kind === "agent" ? "agent" : "human",
              authorId: actor.agentPrincipal?.agentId ?? "operator",
              authorLabel: actor.label ?? (actor.kind === "agent" ? "Agent" : "You"),
              body: cmd.body,
              createdAt: ts,
            },
          ],
          updatedAt: ts,
        };
        this.repo.saveSpecComment(next);
        const source = this.repo.knowledgeSource(thread.sourceId);
        if (source) this.syncSpecChangesFromDisk(source);
        return { threadId: next.id, status: next.status };
      }

      case "spec.comment.resolve": {
        const thread = this.repo.specComment(cmd.threadId);
        if (!thread) throw new CommandError("not_found", `Annotation thread not found: ${cmd.threadId}`);
        const nextStatus = cmd.resolved ? "resolved" : "open";
        this.repo.saveSpecComment({ ...thread, status: nextStatus, updatedAt: ts });
        const source = this.repo.knowledgeSource(thread.sourceId);
        if (source) this.syncSpecChangesFromDisk(source);
        return { threadId: thread.id, status: nextStatus };
      }

      case "spec.reviseWithAgent": {
        const { change, source } = this.requireChange(cmd.changeId);
        const ws = this.resolveWorkspaceForSource(source) ?? this.repo.workspaces().find((w) => !w.archived);
        if (!ws) throw new CommandError("not_found", "An available workspace is required to start a revision Agent");
        const targetRel = cmd.relPath ?? change.primaryFile;
        const allOpen = this.repo
          .specComments({ sourceId: source.id })
          .filter(
            (th) =>
              th.status === "open" &&
              (cmd.threadIds?.length
                ? cmd.threadIds.includes(th.id)
                : th.changeId === change.id || th.relPath === targetRel),
          );

        const prompt = buildSpecRevisionPrompt({
          change,
          relPath: targetRel,
          threads: allOpen,
          instruction: cmd.instruction,
        });

        const executor = this.pickExecutor(cmd.executor ?? null);
        const info = this.executors.info(executor);
        const readOnlyMode =
          info && permissionModeAvailable(info.capabilities, "read-only")
            ? "read-only"
            : info && permissionModeAvailable(info.capabilities, "ask")
              ? "ask"
              : "auto";
        const prefix = /\.md$/i.test(change.relPath) ? change.relPath : `${change.relPath.replace(/\/+$/, "")}/`;

        const settings = this.repo.librarySettings();
        const existingAgent = cmd.agentId ? this.repo.agent(cmd.agentId) : null;
        const agent: Agent = existingAgent ?? {
          id: newId("a"),
          workspaceId: ws.id,
          title: `Spec Review · ${change.title}`.slice(0, 80),
          executor,
          model: cmd.model ?? null,
          effort: cmd.effort ?? null,
          permissionMode: readOnlyMode,
          scopeFence: {
            kind: "spec",
            allowedSourceIds: [source.id],
            allowedRelativePrefixes: [prefix],
            allowCodeWrite: false,
            changeId: change.id,
          },
          parentId: null,
          forkOf: null,
          profile: "researcher",
          builtinSkills: settings.builtinSkills,
          state: "idle",
          attention: null,
          unread: false,
          archived: false,
          pinned: false,
          nativeRef: null,
          createdAt: ts,
          updatedAt: ts,
        };
        if (!existingAgent) {
          this.repo.saveAgent(agent);
          const resolved = resolveAgentAdoption({
            workspaceId: ws.id,
            executor: agent.executor,
            cliVersion: this.cliVersion,
            libraryEntries: this.repo.library(),
            readOnly: true,
            guidanceScenario: "spec",
            envContext: collectWorkspaceEnvContext(this.repo, this.hostName, ws, {
              schedules: this.schedules?.(),
              ...this.envReadiness?.(),
            }),
            profileName: "researcher",
            activeInstructionSetId: settings.activeInstructionSetId,
            resolveRevision: (entryId, rev) => this.repo.libraryEntryRevision(entryId, rev),
            ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
            builtinSkillsPolicy: settings.builtinSkills,
            extraInstructions: `Active Spec Source: ${source.id} (${source.label})\nActive Change: ${change.id} (${change.title})\nTarget File: ${targetRel}\nPLANNING BOUNDARY ACTIVE: allowCodeWrite=false.`,
            catalog: this.profileCatalog,
            now: ts,
          });
          this.repo.saveLibraryAdoption(agent.id, resolved.adoption);
        }

        const linkedAgentIds = [...new Set([...change.linkedAgentIds, agent.id])];
        this.repo.saveSpecChange({
          ...change,
          status: change.status === "draft" ? "review" : change.status,
          linkedAgentIds,
          updatedAt: ts,
        });

        // Checkpoint human edits in global Git store before Agent runs.
        const gitRoot = source.scope !== "project" ? this.gitRepoRootForSource(source) : null;
        if (gitRoot) commitHumanCheckpointIfDirty(gitRoot, source.rootPath, source.id);

        this.runtime.assertOpen();
        const turn = this.runtime.startTurn(agent.id, { text: prompt, mentions: [] });
        return { agentId: agent.id, turnId: turn.id, changeId: change.id };
      }

      case "spec.task.toggle": {
        const { change, source } = this.requireChange(cmd.changeId);
        let toggledFile: string | null = null;
        let toggledTaskLine = 1;
        let toggledTaskText = "";

        for (const f of change.files) {
          const { content } = readFencedFile(source.rootPath, f.relPath);
          const res = toggleMarkdownTask(content, { taskKey: cmd.taskKey }, cmd.checked);
          if (res.updated && res.task) {
            writeFencedFile(source.rootPath, f.relPath, res.content);
            toggledFile = f.relPath;
            toggledTaskLine = res.task.line;
            toggledTaskText = res.task.text;
            break;
          }
        }
        if (!toggledFile) throw new CommandError("not_found", `Task item not found: ${cmd.taskKey}`);

        const existingLink = this.repo.specTaskLinks(change.id).find((l) => l.taskKey === cmd.taskKey);
        const link: SpecTaskLink = {
          id: existingLink?.id ?? newId("stl"),
          sourceId: source.id,
          changeId: change.id,
          taskKey: cmd.taskKey,
          relPath: toggledFile,
          lineNum: toggledTaskLine,
          taskText: toggledTaskText,
          checked: cmd.checked,
          agentId: existingLink?.agentId ?? null,
          workspaceId: existingLink?.workspaceId ?? change.linkedWorkspaceId,
          coordinationId: existingLink?.coordinationId ?? change.coordinationId,
          assignmentId: existingLink?.assignmentId ?? null,
          status: cmd.checked ? "done" : "pending",
          updatedAt: ts,
        };
        this.repo.saveSpecTaskLink(link);
        this.reindexAndSyncSource(source);
        return { changeId: change.id, taskKey: cmd.taskKey, checked: String(cmd.checked) };
      }

      case "spec.task.dispatch": {
        const { change, source } = this.requireChange(cmd.changeId);
        if (actor.kind === "agent" && change.status !== "approved" && change.status !== "implementing") {
          throw new CommandError("forbidden", "Only approved Specs can be dispatched for implementation by an Agent");
        }
        const baseWs =
          (cmd.workspaceId ? this.repo.workspace(cmd.workspaceId) : null) ?? this.resolveWorkspaceForSource(source);
        if (!baseWs) throw new CommandError("not_found", "Link a target workspace before dispatching implementation");

        const files = change.files.map((f) => ({
          relPath: f.relPath,
          content: readFencedFile(source.rootPath, f.relPath).content,
        }));

        const bundle = buildSpecContextBundle({
          change,
          files,
          ...(cmd.taskKeys !== undefined ? { taskKeys: cmd.taskKeys } : {}),
          extraInstructions: cmd.extraInstructions,
        });

        if (cmd.mode === "draft") {
          return {
            changeId: change.id,
            workspaceId: baseWs.id,
            draftPrompt: formatAssignmentPrompt({
              assignmentId: "draft",
              coordinationId: change.id,
              fromAgentId: "operator",
              depth: 0,
              profile: null,
              suiteName: cmd.suiteName ?? null,
              context: bundle,
            }),
          };
        }

        const launchOnWorkspace = (targetWs: Workspace): CommandResult => {
          const executor = this.pickExecutor(cmd.executor ?? null);
          const isSuite = cmd.mode === "suite_dag";
          const suiteSlug = isSuite ? (cmd.suiteName ?? "spec-driven") : null;
          const coordinationId = isSuite ? newId("coord") : change.coordinationId;
          const settings = this.repo.librarySettings();
          const agent: Agent = {
            id: newId("a"),
            workspaceId: targetWs.id,
            title: `Implement · ${change.title}`.slice(0, 80),
            executor,
            model: cmd.model ?? null,
            effort: cmd.effort ?? null,
            permissionMode: cmd.permissionMode ?? "ask",
            scopeFence: {
              kind: "spec",
              allowedSourceIds: [source.id],
              allowedRelativePrefixes: [],
              allowCodeWrite: true,
              changeId: change.id,
            },
            parentId: null,
            forkOf: null,
            suite: suiteSlug,
            builtinSkills: settings.builtinSkills,
            coordinationId: coordinationId ?? null,
            state: "idle",
            attention: null,
            unread: false,
            archived: false,
            pinned: false,
            nativeRef: null,
            createdAt: ts,
            updatedAt: ts,
          };
          this.repo.saveAgent(agent);

          const resolved = resolveAgentAdoption({
            workspaceId: targetWs.id,
            executor: agent.executor,
            cliVersion: this.cliVersion,
            libraryEntries: this.repo.library(),
            readOnly: agent.permissionMode === "read-only",
            guidanceScenario: "orchestration",
            requiresSpecSkill: true,
            envContext: collectWorkspaceEnvContext(this.repo, this.hostName, targetWs, {
              schedules: this.schedules?.(),
              ...this.envReadiness?.(),
            }),
            suiteName: suiteSlug,
            activeInstructionSetId: settings.activeInstructionSetId,
            resolveRevision: (entryId, rev) => this.repo.libraryEntryRevision(entryId, rev),
            ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
            builtinSkillsPolicy: settings.builtinSkills,
            extraInstructions: `Active Spec Source: ${source.id} (${source.label})\nActive Change: ${change.id} (${change.title})\nSPEC APPROVED FOR IMPLEMENTATION: allowCodeWrite=true. Implement the approved checklist tasks and mark only verified tasks done via \`ramulus spec task check ${change.id} <task-key> --done\`.`,
            catalog: this.profileCatalog,
            now: ts,
          });
          this.repo.saveLibraryAdoption(agent.id, resolved.adoption);

          const prompt = formatAssignmentPrompt({
            assignmentId: newId("asg"),
            coordinationId: coordinationId ?? change.id,
            fromAgentId: actor.agentPrincipal?.agentId ?? "operator",
            depth: 0,
            profile: null,
            suiteName: suiteSlug,
            context: bundle,
          });

          const allTasks = files.flatMap((f) =>
            parseDocumentStructure(f.content).tasks.map((t) => ({ ...t, relPath: f.relPath })),
          );
          const requestedTaskKeys = cmd.taskKeys;
          const linkedTasks =
            requestedTaskKeys && requestedTaskKeys.length > 0
              ? allTasks.filter((t) => requestedTaskKeys.includes(t.key))
              : allTasks.filter((t) => !t.checked);
          for (const t of linkedTasks) {
            this.repo.saveSpecTaskLink({
              id: newId("stl"),
              sourceId: source.id,
              changeId: change.id,
              taskKey: t.key,
              relPath: t.relPath,
              lineNum: t.line,
              taskText: t.text,
              checked: t.checked,
              agentId: agent.id,
              workspaceId: targetWs.id,
              coordinationId: coordinationId ?? null,
              assignmentId: null,
              status: "running",
              updatedAt: ts,
            });
          }

          this.repo.saveSpecChange({
            ...change,
            status: "implementing",
            linkedWorkspaceId: targetWs.id,
            linkedAgentIds: [...new Set([...change.linkedAgentIds, agent.id])],
            coordinationId: coordinationId ?? null,
            updatedAt: ts,
          });

          this.runtime.assertOpen();
          const turn = this.runtime.startTurn(agent.id, { text: prompt, mentions: [] });
          return {
            changeId: change.id,
            agentId: agent.id,
            workspaceId: targetWs.id,
            turnId: turn.id,
            ...(coordinationId ? { coordinationId } : {}),
          };
        };

        if (cmd.mode === "worktree_agent" && this.worktrees && baseWs.git) {
          const branch = cmd.branch?.trim() || `spec/${change.slug}-${newId("b").slice(-4)}`;
          try {
            const runWt = this.worktrees.prepareWorktreeCreate({
              type: "worktree.create",
              commandId: `${cmd.commandId}:wt`,
              sourceWorkspaceId: baseWs.id,
              branch,
              createBranch: true,
              baseRef: null,
              path: null,
              name: `${baseWs.name} · ${change.slug}`,
              projectId: baseWs.projectId,
              grantToCaller: true,
            });
            return async () => {
              let targetWs = baseWs;
              try {
                const wtRes = await runWt();
                const createdWs = wtRes.workspaceId ? this.repo.workspace(wtRes.workspaceId) : null;
                if (createdWs) targetWs = createdWs;
              } catch {
                // Fall back to base workspace if worktree creation fails (e.g. unborn HEAD).
              }
              return this.repo.write(() => launchOnWorkspace(targetWs));
            };
          } catch {
            // Fall through to launch directly on baseWs.
          }
        }

        return launchOnWorkspace(baseWs);
      }

      case "spec.change.archive": {
        const { change, source } = this.requireChange(cmd.changeId);
        const preview = this.previewArchiveChange(change.id);

        this.withBuiltInGitBoundary(
          source,
          { action: "spec.archive", summary: `chore(spec): archive ${change.slug}` },
          () => {
            // 1. Merge Delta Specs into main specs/<domain>/spec.md when enabled.
            if (cmd.mergeDeltas) {
              for (const file of change.files) {
                if (file.role !== "delta") continue;
                const { content } = readFencedFile(source.rootPath, file.relPath);
                const match = /\/specs\/(.+?)\/spec\.md$/i.exec(file.relPath);
                const domain = match?.[1] ?? change.slug;
                const targetMainPath = `specs/${domain}/spec.md`;
                const mainAbs = join(source.rootPath, targetMainPath);
                const mainMarkdown = existsSync(mainAbs) ? readFileSync(mainAbs, "utf8") : null;
                const merged = mergeDeltaIntoMainSpec({
                  targetMainPath,
                  domainName: domain,
                  mainMarkdown,
                  deltaMarkdown: content,
                });
                writeFencedFile(source.rootPath, targetMainPath, merged.mergedMarkdown);
              }
            }

            // 2. Copy change files into archive/<date>-<slug>/ and remove original.
            const archiveDirAbs = safeKnowledgePath(source.rootPath, preview.targetArchivePath).abs;
            mkdirSync(archiveDirAbs, { recursive: true });
            for (const file of change.files) {
              const srcAbs = safeKnowledgePath(source.rootPath, file.relPath).abs;
              const relInside = file.relPath.startsWith(`${change.relPath}/`)
                ? file.relPath.slice(change.relPath.length + 1)
                : basename(file.relPath);
              const dstAbs = safeKnowledgePath(archiveDirAbs, relInside).abs;
              mkdirSync(dirname(dstAbs), { recursive: true });
              copyFileSync(srcAbs, dstAbs);
            }
            const origAbs = safeKnowledgePath(source.rootPath, change.relPath).abs;
            if (existsSync(origAbs) && origAbs !== source.rootPath) {
              rmSync(origAbs, { recursive: true, force: true });
            }
          },
        );

        this.repo.saveSpecChange({
          ...change,
          status: "archived",
          segment: "archive",
          relPath: preview.targetArchivePath,
          archivedAt: ts,
          archiveSummary: cmd.summary || null,
          updatedAt: ts,
        });
        this.reindexAndSyncSource(source, true);
        return {
          changeId: change.id,
          archivePath: preview.targetArchivePath,
        };
      }
    }
  }

  private pickExecutor(preferred: ExecutorId | null): ExecutorId {
    if (preferred && this.executors.info(preferred)) return preferred;
    const ready = this.executors.list().find((e) => e.readiness.status === "ready" || e.readiness.status === "partial");
    if (ready) return ready.id;
    return this.executors.list()[0]?.id ?? "codex";
  }
}
