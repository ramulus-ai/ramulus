// Synthetic in-memory Spec fixtures + KnowledgeClient for fixture mode and UI tests.
import type { KnowledgeClient } from "@ramulus/client";
import type {
  Command,
  DocCodeAnchor,
  DocHeading,
  DocLink,
  DocMermaidBlock,
  DocSearchHit,
  DocTask,
  HostEvent,
  KnowledgeHistoryEntry,
  KnowledgePromotePreview,
  KnowledgeSource,
  SpecArchivePreview,
  SpecChange,
  SpecCommentThread,
  SpecDocumentView,
  SpecSourceTree,
  SpecTaskLink,
  SpecValidationReport,
} from "@ramulus/core";
import type { FixtureState } from "./fixture-data.ts";

type EventInput = HostEvent extends infer E ? (E extends HostEvent ? Omit<E, "seq"> : never) : never;

function simpleDigest(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fx-${(h >>> 0).toString(16)}`;
}

function parseSimpleDoc(content: string): {
  title: string;
  headings: DocHeading[];
  tasks: DocTask[];
  links: DocLink[];
  codeAnchors: DocCodeAnchor[];
  mermaidBlocks: DocMermaidBlock[];
} {
  const lines = content.split(/\r?\n/);
  const headings: DocHeading[] = [];
  const tasks: DocTask[] = [];
  const links: DocLink[] = [];
  const codeAnchors: DocCodeAnchor[] = [];
  const mermaidBlocks: DocMermaidBlock[] = [];
  let title = "";
  let inMermaid = false;
  let mermaidStart = 0;
  let mermaidBuf: string[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const lineNum = idx + 1;
    if (inMermaid) {
      if (line.trim().startsWith("```")) {
        mermaidBlocks.push({
          code: mermaidBuf.join("\n"),
          lineStart: mermaidStart,
          lineEnd: lineNum,
          diagramType: mermaidBuf[0]?.trim().split(/\s+/)[0] ?? null,
          valid: true,
          error: null,
        });
        inMermaid = false;
        mermaidBuf = [];
      } else {
        mermaidBuf.push(line);
      }
      continue;
    }
    if (/^```mermaid\b/i.test(line.trim())) {
      inMermaid = true;
      mermaidStart = lineNum;
      mermaidBuf = [];
      continue;
    }
    const hm = /^(#{1,6})\s+(.+)$/.exec(line);
    if (hm && hm[1] !== undefined && hm[2] !== undefined) {
      const text = hm[2].trim();
      if (!title && hm[1].length === 1) title = text;
      headings.push({
        id: text
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s-]+/gu, "")
          .replace(/\s+/g, "-"),
        level: hm[1].length,
        text,
        line: lineNum,
        endLine: lineNum,
      });
    }
    const tm = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (tm && tm[1] !== undefined && tm[2] !== undefined) {
      const text = tm[2].trim();
      const keyMatch = /^(\d+(?:\.\d+)*)\s+/.exec(text);
      tasks.push({
        key: keyMatch?.[1] ?? `L${lineNum}`,
        explicitId: keyMatch?.[1] ?? null,
        text,
        checked: tm[1].toLowerCase() === "x",
        line: lineNum,
        indent: 0,
      });
    }
    const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g;
    for (const lm of line.matchAll(linkRe)) {
      const label = lm[1];
      const raw = lm[2];
      if (label === undefined || raw === undefined) continue;
      const am = /^([^#]+)#L(\d+)(?:-L(\d+))?$/.exec(raw);
      if (am && am[1] !== undefined && am[2] !== undefined) {
        const targetPath = am[1];
        const lineStart = Number.parseInt(am[2], 10);
        const lineEnd = am[3] ? Number.parseInt(am[3], 10) : lineStart;
        codeAnchors.push({
          raw,
          label,
          targetWorkspaceId: null,
          targetPath,
          lineStart,
          lineEnd,
          sourceLine: lineNum,
          broken: false,
          reason: null,
        });
      } else if (!/^https?:\/\//i.test(raw)) {
        links.push({
          raw,
          targetPath: raw.replace(/#.*$/, ""),
          fragment: null,
          label,
          kind: "relative_doc",
          line: lineNum,
          broken: false,
        });
      }
    }
    const wikiRe = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
    for (const wm of line.matchAll(wikiRe)) {
      const target = wm[1];
      if (target === undefined) continue;
      links.push({
        raw: wm[0],
        targetPath: `${target.trim()}.md`,
        fragment: null,
        label: (wm[2] ?? target).trim(),
        kind: "wikilink",
        line: lineNum,
        broken: false,
      });
    }
  }
  return { title: title || "Untitled", headings, tasks, links, codeAnchors, mermaidBlocks };
}

export interface FixtureKnowledgeController {
  sources: KnowledgeSource[];
  specChanges: SpecChange[];
  client: KnowledgeClient;
  handleCommand(cmd: Command): Record<string, string> | null | undefined;
}

export function createFixtureKnowledge(
  state: FixtureState,
  emit: (e: EventInput) => void,
  uid: (prefix: string) => string,
  wait: (ms?: number) => Promise<void>,
): FixtureKnowledgeController {
  const now = Date.now();
  const mainWs = state.workspaces.find((w) => w.id === "w-main") ?? state.workspaces[0];
  const mainWsId = mainWs?.id ?? "w-main";
  const mainProjectId = mainWs?.projectId ?? "p-ramulus";

  const sources: KnowledgeSource[] = [
    {
      id: "ks-spec-proj",
      domain: "spec",
      scope: "project",
      hostId: state.host.id,
      projectId: mainProjectId,
      workspaceId: mainWsId,
      repoKey: "repo:ramulus-main",
      rootPath: "~/dev/ramulus/ramulspec",
      label: "Ramulus Project Spec",
      config: {
        subPath: "ramulspec",
        externalStoreRoot: null,
        linkedWorkspaceIds: [],
        linkedProjectIds: [],
        layoutHint: null,
      },
      gitBacked: true,
      docCount: 5,
      createdAt: now - 15 * 60_000,
      updatedAt: now - 15 * 60_000,
    },
    {
      id: "ks-spec-global",
      domain: "spec",
      scope: "global_bound",
      hostId: state.host.id,
      projectId: mainProjectId,
      workspaceId: mainWsId,
      repoKey: "repo:ramulus-main",
      rootPath: "~/.ramulus/knowledge/spec/bound/ramulus-main",
      label: "Local Spec Scratchpad",
      config: { subPath: "", externalStoreRoot: null, linkedWorkspaceIds: [], linkedProjectIds: [], layoutHint: null },
      gitBacked: true,
      docCount: 1,
      createdAt: now - 40 * 60_000,
      updatedAt: now - 40 * 60_000,
    },
  ];

  // sourceId -> relPath -> content
  const docs = new Map<string, Map<string, string>>();
  const setDoc = (sourceId: string, relPath: string, content: string) => {
    let m = docs.get(sourceId);
    if (!m) {
      m = new Map();
      docs.set(sourceId, m);
    }
    m.set(relPath, content);
  };

  setDoc(
    "ks-spec-proj",
    "changes/knowledge-system/proposal.md",
    [
      "---",
      "title: Unified Spec Knowledge System",
      "mode: structured",
      "status: review",
      "---",
      "# Unified Spec Knowledge System",
      "",
      "Introduce lightweight, non-dogmatic **Spec** planning grounded in real code references.",
      "",
      "## Goals",
      "- Plain Markdown works immediately with zero ceremony.",
      "- Global zero-mutation mode powered by built-in Git snapshots & rollback.",
      "- Verified source anchors such as [DESIGN.md#L1-L12](DESIGN.md#L1-L12).",
      "",
    ].join("\n"),
  );
  setDoc(
    "ks-spec-proj",
    "changes/knowledge-system/design.md",
    [
      "# Design: Spec Architecture",
      "",
      "## Planning Boundary",
      "Review agents receive `specScope.allowCodeWrite = false` and write only inside the active change directory.",
      "",
      "## Data Flow",
      "",
      "```mermaid",
      "flowchart LR",
      '  Spec["Spec Change"] --> Review["Inline Review"]',
      '  Review --> Dispatch["Worktree / Suite"]',
      '  Dispatch --> Archive["Delta Archive"]',
      "```",
      "",
      "See client projection details in [projections.ts#L1-L20](packages/client/src/projections.ts#L1-L20).",
      "",
    ].join("\n"),
  );
  setDoc(
    "ks-spec-proj",
    "changes/knowledge-system/tasks.md",
    [
      "# Tasks",
      "",
      "- [x] 1.1 Define Zod contracts in @ramulus/core",
      "- [x] 1.2 Implement SQLite FTS5 trigram indexer",
      "- [x] 1.3 Wire Host Planning Boundary and built-in Git snapshots",
      "- [ ] 2.1 Build responsive Workbench Spec surfaces",
      "- [ ] 2.2 Run end-to-end Spec archive verification",
      "",
    ].join("\n"),
  );
  setDoc(
    "ks-spec-proj",
    "changes/knowledge-system/specs/knowledge/spec.md",
    [
      "## ADDED Requirements",
      "",
      "### Requirement: Two-Commit Safety Boundary",
      "Before an AI write mutates any managed global knowledge file, Host MUST checkpoint dirty human edits first.",
      "",
    ].join("\n"),
  );
  setDoc(
    "ks-spec-proj",
    "specs/architecture/spec.md",
    [
      "# Core Architecture Specification",
      "",
      "### Requirement: Host Authority",
      "All durable domain state and file effects live behind Host command boundaries.",
      "",
    ].join("\n"),
  );
  setDoc(
    "ks-spec-global",
    "changes/offline-cache.md",
    [
      "---",
      "title: Offline Knowledge Cache",
      "mode: quick",
      "status: draft",
      "---",
      "# Offline Knowledge Cache",
      "",
      "Cache recently opened Spec docs in IndexedDB scoped by `(hostId, dataEpoch, grantId)`.",
      "",
      "## Tasks",
      "- [x] 1.1 Add ramulus-knowledge-v1 object store",
      "- [ ] 1.2 Invalidate on SSE doc.index.updated",
      "",
    ].join("\n"),
  );

  const comments: SpecCommentThread[] = [
    {
      id: "cmt-fx-1",
      sourceId: "ks-spec-proj",
      relPath: "changes/knowledge-system/design.md",
      changeId: "ch-fx-1",
      status: "open",
      kind: "change_request",
      anchor: {
        lineStart: 4,
        lineEnd: 4,
        quote:
          "Review agents receive `specScope.allowCodeWrite = false` and write only inside the active change directory.",
        prefix: "## Planning Boundary\n",
        suffix: "\n\n## Data Flow",
      },
      messages: [
        {
          id: "cm-fx-1",
          authorKind: "human",
          authorId: "operator",
          authorLabel: "You",
          body: "Please also mention that approval and archive stay human-only.",
          createdAt: now - 12 * 60_000,
        },
      ],
      createdAt: now - 12 * 60_000,
      updatedAt: now - 12 * 60_000,
    },
  ];

  const taskLinks: SpecTaskLink[] = [
    {
      id: "stl-fx-1",
      sourceId: "ks-spec-proj",
      changeId: "ch-fx-1",
      taskKey: "2.1",
      relPath: "changes/knowledge-system/tasks.md",
      lineNum: 6,
      taskText: "2.1 Build responsive Workbench Spec surfaces",
      checked: false,
      agentId: state.agents[0]?.id ?? null,
      workspaceId: mainWsId,
      coordinationId: null,
      assignmentId: null,
      status: "running",
      updatedAt: now - 5 * 60_000,
    },
  ];

  const buildSpecChanges = (): SpecChange[] => [
    {
      id: "ch-fx-1",
      sourceId: "ks-spec-proj",
      slug: "knowledge-system",
      mode: "structured",
      status: "review",
      segment: "changes",
      title: "Unified Spec Knowledge System",
      relPath: "changes/knowledge-system",
      primaryFile: "changes/knowledge-system/proposal.md",
      linkedWorkspaceId: mainWsId,
      linkedAgentIds: state.agents[0]?.id ? [state.agents[0].id] : [],
      coordinationId: null,
      taskTotal: 5,
      taskDone: 3,
      openCommentCount: comments.filter((c) => c.changeId === "ch-fx-1" && c.status === "open").length,
      files: [
        {
          relPath: "changes/knowledge-system/proposal.md",
          role: "proposal",
          title: "proposal.md",
          sizeBytes: (docs.get("ks-spec-proj")?.get("changes/knowledge-system/proposal.md") ?? "").length,
          digest: simpleDigest(docs.get("ks-spec-proj")?.get("changes/knowledge-system/proposal.md") ?? ""),
          openComments: 0,
        },
        {
          relPath: "changes/knowledge-system/design.md",
          role: "design",
          title: "design.md",
          sizeBytes: (docs.get("ks-spec-proj")?.get("changes/knowledge-system/design.md") ?? "").length,
          digest: simpleDigest(docs.get("ks-spec-proj")?.get("changes/knowledge-system/design.md") ?? ""),
          openComments: comments.filter(
            (c) => c.relPath === "changes/knowledge-system/design.md" && c.status === "open",
          ).length,
        },
        {
          relPath: "changes/knowledge-system/tasks.md",
          role: "tasks",
          title: "tasks.md",
          sizeBytes: (docs.get("ks-spec-proj")?.get("changes/knowledge-system/tasks.md") ?? "").length,
          digest: simpleDigest(docs.get("ks-spec-proj")?.get("changes/knowledge-system/tasks.md") ?? ""),
          openComments: 0,
        },
        {
          relPath: "changes/knowledge-system/specs/knowledge/spec.md",
          role: "delta",
          title: "specs/knowledge/spec.md",
          sizeBytes: (docs.get("ks-spec-proj")?.get("changes/knowledge-system/specs/knowledge/spec.md") ?? "").length,
          digest: simpleDigest(docs.get("ks-spec-proj")?.get("changes/knowledge-system/specs/knowledge/spec.md") ?? ""),
          openComments: 0,
        },
      ],
      archivedAt: null,
      archiveSummary: null,
      updatedAt: now - 10 * 60_000,
    },
    {
      id: "ch-fx-main",
      sourceId: "ks-spec-proj",
      slug: "architecture",
      mode: "generic",
      status: "verifying",
      segment: "specs",
      title: "Core Architecture Specification",
      relPath: "specs/architecture/spec.md",
      primaryFile: "specs/architecture/spec.md",
      linkedWorkspaceId: mainWsId,
      linkedAgentIds: [],
      coordinationId: null,
      taskTotal: 0,
      taskDone: 0,
      openCommentCount: 0,
      files: [
        {
          relPath: "specs/architecture/spec.md",
          role: "spec",
          title: "spec.md",
          sizeBytes: (docs.get("ks-spec-proj")?.get("specs/architecture/spec.md") ?? "").length,
          digest: simpleDigest(docs.get("ks-spec-proj")?.get("specs/architecture/spec.md") ?? ""),
          openComments: 0,
        },
      ],
      archivedAt: null,
      archiveSummary: null,
      updatedAt: now - 90 * 60_000,
    },
    {
      id: "ch-fx-global-1",
      sourceId: "ks-spec-global",
      slug: "offline-cache",
      mode: "quick",
      status: "draft",
      segment: "changes",
      title: "Offline Knowledge Cache",
      relPath: "changes/offline-cache.md",
      primaryFile: "changes/offline-cache.md",
      linkedWorkspaceId: mainWsId,
      linkedAgentIds: [],
      coordinationId: null,
      taskTotal: 2,
      taskDone: 1,
      openCommentCount: 0,
      files: [
        {
          relPath: "changes/offline-cache.md",
          role: "spec",
          title: "offline-cache.md",
          sizeBytes: (docs.get("ks-spec-global")?.get("changes/offline-cache.md") ?? "").length,
          digest: simpleDigest(docs.get("ks-spec-global")?.get("changes/offline-cache.md") ?? ""),
          openComments: 0,
        },
      ],
      archivedAt: null,
      archiveSummary: null,
      updatedAt: now - 35 * 60_000,
    },
  ];

  const specChanges: SpecChange[] = buildSpecChanges();

  const historyBySource = new Map<string, KnowledgeHistoryEntry[]>([
    [
      "ks-spec-global",
      [
        {
          commit: "f00d12345678",
          shortCommit: "f00d1234",
          subject: "docs(spec): draft offline cache tasks",
          timestamp: now - 35 * 60_000,
          author: "Ramulus",
          action: "spec.doc.save",
          agentId: null,
          files: ["changes/offline-cache.md"],
        },
        {
          commit: "c0ffee123456",
          shortCommit: "c0ffee12",
          subject: "chore(knowledge): human checkpoint before AI update",
          timestamp: now - 45 * 60_000,
          author: "Ramulus",
          action: "human.checkpoint",
          agentId: null,
          files: ["changes/offline-cache.md"],
        },
      ],
    ],
  ]);

  const client: KnowledgeClient = {
    async listSources(domain) {
      await wait(20);
      return structuredClone(domain ? sources.filter((s) => s.domain === domain) : sources);
    },
    async search(query, opts) {
      await wait(20);
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const hits: DocSearchHit[] = [];
      for (const src of sources) {
        if (opts?.domain && src.domain !== opts.domain) continue;
        if (opts?.scope && src.scope !== opts.scope) continue;
        if (opts?.sourceId && src.id !== opts.sourceId) continue;
        const map = docs.get(src.id);
        if (!map) continue;
        for (const [relPath, content] of map) {
          const idx = content.toLowerCase().indexOf(q);
          if (idx < 0 && !relPath.toLowerCase().includes(q)) continue;
          const parsed = parseSimpleDoc(content);
          const start = Math.max(0, idx - 36);
          const snippet = idx >= 0 ? content.slice(start, start + 120).replace(/\s+/g, " ") : parsed.title;
          hits.push({
            entryId: `${src.id}:${relPath}`,
            sourceId: src.id,
            domain: src.domain,
            scope: src.scope,
            sourceLabel: src.label,
            relPath,
            title: parsed.title,
            snippet,
            score: 1,
            codeAnchors: parsed.codeAnchors,
          });
        }
      }
      return hits.slice(0, opts?.limit ?? 20);
    },
    async sourceHistory(sourceId, limit = 30) {
      await wait(20);
      return structuredClone((historyBySource.get(sourceId) ?? []).slice(0, limit));
    },
    async promotePreview(sourceId, targetWorkspaceId, targetSubPath): Promise<KnowledgePromotePreview> {
      await wait(20);
      const map = docs.get(sourceId) ?? new Map<string, string>();
      return {
        sourceId,
        targetWorkspaceId,
        targetSubPath,
        files: [...map.entries()].map(([relPath, text]) => ({
          path: `${targetSubPath.replace(/\/+$/, "")}/${relPath}`,
          status: "added",
          additions: text.split(/\r?\n/).length,
          deletions: 0,
          patch: `+++ b/${targetSubPath}/${relPath}\n`,
        })),
        conflictPaths: [],
      };
    },
    async specTree(sourceId): Promise<SpecSourceTree> {
      await wait(20);
      const source = sources.find((s) => s.id === sourceId) ?? sources[0];
      if (!source) throw new Error(`Knowledge source not found: ${sourceId}`);
      return structuredClone({
        source,
        changes: specChanges.filter((c) => c.sourceId === source.id),
        entries: [],
      });
    },
    async specChange(changeId) {
      await wait(20);
      const ch = specChanges.find((c) => c.id === changeId);
      if (!ch) throw new Error(`Spec change not found: ${changeId}`);
      return structuredClone(ch);
    },
    async specDoc(sourceId, relPath, opts): Promise<SpecDocumentView> {
      await wait(20);
      const content = docs.get(sourceId)?.get(relPath) ?? `# ${relPath}\n`;
      const parsed = parseSimpleDoc(content);
      const change = specChanges.find(
        (c) => c.sourceId === sourceId && (c.primaryFile === relPath || c.files.some((f) => f.relPath === relPath)),
      );
      const copies = state.workspaces
        .filter((w) => !w.archived && (w.id === mainWsId || w.projectId === mainProjectId))
        .map((w) => ({ workspaceId: w.id, name: w.name, branch: w.branch, primary: w.primary }));
      return structuredClone({
        sourceId,
        changeId: change?.id ?? null,
        relPath,
        title: parsed.title,
        content,
        digest: simpleDigest(content),
        headings: parsed.headings,
        tasks: parsed.tasks,
        links: parsed.links,
        codeAnchors: parsed.codeAnchors,
        mermaidBlocks: parsed.mermaidBlocks,
        comments: comments.filter((c) => c.sourceId === sourceId && c.relPath === relPath),
        taskLinks: change ? taskLinks.filter((t) => t.changeId === change.id) : [],
        workingCopyWorkspaceId: opts?.workingCopyWorkspaceId ?? mainWsId,
        availableWorkingCopies: copies,
      });
    },
    async specValidate(changeId): Promise<SpecValidationReport> {
      await wait(20);
      const ch = specChanges.find((c) => c.id === changeId);
      return {
        changeId,
        ok: true,
        suggestedStatus: ch?.status ?? null,
        issues: ch?.openCommentCount
          ? [
              {
                severity: "info",
                code: "open_comments",
                relPath: ch.primaryFile,
                line: null,
                message: `${ch.openCommentCount} open review comment(s) waiting for resolution.`,
              },
            ]
          : [],
        taskTotal: ch?.taskTotal ?? 0,
        taskDone: ch?.taskDone ?? 0,
        openComments: ch?.openCommentCount ?? 0,
      };
    },
    async specArchivePreview(changeId): Promise<SpecArchivePreview> {
      await wait(20);
      const ch = specChanges.find((c) => c.id === changeId);
      return {
        changeId,
        targetArchivePath: `archive/2026-12-03-${ch?.slug ?? changeId}`,
        deltaMerges:
          ch?.id === "ch-fx-1"
            ? [
                {
                  path: "specs/knowledge/spec.md",
                  status: "added",
                  additions: 4,
                  deletions: 0,
                  patch:
                    "--- /dev/null\n+++ b/specs/knowledge/spec.md\n@@ -0,0 +1,4 @@\n+## ADDED Requirements\n+### Requirement: Two-Commit Safety Boundary\n+Before an AI write mutates any managed global knowledge file, Host MUST checkpoint dirty human edits first.\n",
                },
              ]
            : [],
        linkedCommits: ["a1b2c3d4"],
        linkedAgentIds: ch?.linkedAgentIds ?? [],
        warnings: [],
      };
    },
    async specComments(opts) {
      await wait(20);
      return structuredClone(
        comments.filter((c) => {
          if (opts?.sourceId && c.sourceId !== opts.sourceId) return false;
          if (opts?.relPath && c.relPath !== opts.relPath) return false;
          if (opts?.changeId && c.changeId !== opts.changeId) return false;
          if (opts?.onlyOpen && c.status !== "open") return false;
          return true;
        }),
      );
    },
  };

  function handleCommand(cmd: Command): Record<string, string> | null | undefined {
    const ts = Date.now();
    switch (cmd.type) {
      case "knowledge.source.mount": {
        const id = uid("ks");
        const src: KnowledgeSource = {
          id,
          domain: cmd.domain,
          scope: cmd.scope,
          hostId: state.host.id,
          projectId: cmd.projectId,
          workspaceId: cmd.workspaceId,
          repoKey: cmd.workspaceId ? "repo:ramulus-main" : null,
          rootPath: cmd.subPath || `~/.ramulus/knowledge/${cmd.domain}/${id}`,
          label: cmd.label,
          config: {
            subPath: cmd.subPath,
            externalStoreRoot: cmd.externalStoreRoot,
            linkedWorkspaceIds: cmd.linkedWorkspaceIds,
            linkedProjectIds: cmd.linkedProjectIds,
            layoutHint: null,
          },
          gitBacked: true,
          docCount: 0,
          createdAt: ts,
          updatedAt: ts,
        };
        sources.push(src);
        docs.set(id, new Map());
        emit({ type: "knowledge.source.upserted", source: structuredClone(src) });
        return { sourceId: id };
      }
      case "knowledge.source.unmount": {
        const idx = sources.findIndex((s) => s.id === cmd.sourceId);
        if (idx >= 0) sources.splice(idx, 1);
        emit({ type: "knowledge.source.removed", sourceId: cmd.sourceId });
        return { sourceId: cmd.sourceId };
      }
      case "knowledge.source.reindex": {
        const target = cmd.sourceId ? sources.find((s) => s.id === cmd.sourceId) : sources[0];
        const count = target ? (docs.get(target.id)?.size ?? 0) : 0;
        if (target) emit({ type: "doc.index.updated", sourceId: target.id, docCount: count });
        return { docCount: String(count) };
      }
      case "knowledge.source.promote": {
        const src = sources.find((s) => s.id === cmd.sourceId);
        if (src && cmd.switchToProjectScope) {
          src.scope = "project";
          src.workspaceId = cmd.targetWorkspaceId;
          src.config.subPath = cmd.targetSubPath;
          emit({ type: "knowledge.source.upserted", source: structuredClone(src) });
        }
        return { sourceId: cmd.sourceId, copiedCount: String(docs.get(cmd.sourceId)?.size ?? 0) };
      }
      case "knowledge.history.rollback": {
        emit({ type: "doc.index.updated", sourceId: cmd.sourceId, docCount: docs.get(cmd.sourceId)?.size ?? 0 });
        return { sourceId: cmd.sourceId, commit: cmd.commit };
      }
      case "spec.change.create": {
        const id = uid("ch");
        const slug =
          cmd.slug ||
          cmd.title
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, "-")
            .replace(/^-|-$/g, "") ||
          id;
        const relPath = cmd.mode === "structured" ? `changes/${slug}` : `changes/${slug}.md`;
        const primaryFile = cmd.mode === "structured" ? `${relPath}/proposal.md` : relPath;
        const initText =
          cmd.initialContent ??
          `---\ntitle: ${cmd.title}\nmode: ${cmd.mode}\nstatus: draft\n---\n# ${cmd.title}\n\n## Goals\n- Describe the change.\n\n## Tasks\n- [ ] 1.1 Implement changes\n`;
        setDoc(cmd.sourceId, primaryFile, initText);
        const files = [
          {
            relPath: primaryFile,
            role: (cmd.mode === "structured" ? "proposal" : "spec") as "proposal" | "spec",
            title: primaryFile.split("/").pop() ?? primaryFile,
            sizeBytes: initText.length,
            digest: simpleDigest(initText),
            openComments: 0,
          },
        ];
        if (cmd.mode === "structured") {
          setDoc(cmd.sourceId, `${relPath}/design.md`, `# Design: ${cmd.title}\n`);
          setDoc(cmd.sourceId, `${relPath}/tasks.md`, `# Tasks\n\n- [ ] 1.1 Implement ${cmd.title}\n`);
          files.push(
            {
              relPath: `${relPath}/design.md`,
              role: "spec",
              title: "design.md",
              sizeBytes: 20,
              digest: simpleDigest("d"),
              openComments: 0,
            },
            {
              relPath: `${relPath}/tasks.md`,
              role: "spec",
              title: "tasks.md",
              sizeBytes: 30,
              digest: simpleDigest("t"),
              openComments: 0,
            },
          );
        }
        const change: SpecChange = {
          id,
          sourceId: cmd.sourceId,
          slug,
          mode: cmd.mode,
          status: "draft",
          segment: "changes",
          title: cmd.title,
          relPath,
          primaryFile,
          linkedWorkspaceId: cmd.linkedWorkspaceId,
          linkedAgentIds: [],
          coordinationId: null,
          taskTotal: 1,
          taskDone: 0,
          openCommentCount: 0,
          files,
          archivedAt: null,
          archiveSummary: null,
          updatedAt: ts,
        };
        specChanges.unshift(change);
        emit({ type: "spec.change.upserted", change: structuredClone(change) });
        return { changeId: id };
      }
      case "spec.change.updateStatus": {
        const ch = specChanges.find((c) => c.id === cmd.changeId);
        if (ch) {
          ch.status = cmd.status;
          ch.updatedAt = ts;
          emit({ type: "spec.change.upserted", change: structuredClone(ch) });
        }
        return { changeId: cmd.changeId, status: cmd.status };
      }
      case "spec.change.upgradeMode": {
        const ch = specChanges.find((c) => c.id === cmd.changeId);
        if (ch) {
          ch.mode = cmd.targetMode;
          ch.updatedAt = ts;
          emit({ type: "spec.change.upserted", change: structuredClone(ch) });
        }
        return { changeId: cmd.changeId, mode: cmd.targetMode };
      }
      case "spec.doc.save": {
        setDoc(cmd.sourceId, cmd.relPath, cmd.content);
        emit({ type: "doc.index.updated", sourceId: cmd.sourceId, docCount: docs.get(cmd.sourceId)?.size ?? 0 });
        return { sourceId: cmd.sourceId, relPath: cmd.relPath, digest: simpleDigest(cmd.content) };
      }
      case "spec.comment.add": {
        const id = uid("cmt");
        const thread: SpecCommentThread = {
          id,
          sourceId: cmd.sourceId,
          relPath: cmd.relPath,
          changeId: cmd.changeId,
          status: "open",
          kind: cmd.kind,
          anchor: cmd.anchor,
          messages: [
            {
              id: uid("cm"),
              authorKind: "human",
              authorId: "operator",
              authorLabel: "You",
              body: cmd.body,
              createdAt: ts,
            },
          ],
          createdAt: ts,
          updatedAt: ts,
        };
        comments.push(thread);
        const ch = specChanges.find((c) => c.id === cmd.changeId);
        if (ch) {
          ch.openCommentCount++;
          emit({ type: "spec.change.upserted", change: structuredClone(ch) });
        }
        emit({ type: "spec.comment.upserted", thread: structuredClone(thread) });
        return { threadId: id };
      }
      case "spec.comment.reply": {
        const th = comments.find((c) => c.id === cmd.threadId);
        if (th) {
          th.messages.push({
            id: uid("cm"),
            authorKind: "human",
            authorId: "operator",
            authorLabel: "You",
            body: cmd.body,
            createdAt: ts,
          });
          if (cmd.resolve) th.status = "resolved";
          th.updatedAt = ts;
          emit({ type: "spec.comment.upserted", thread: structuredClone(th) });
        }
        return { threadId: cmd.threadId };
      }
      case "spec.comment.resolve": {
        const th = comments.find((c) => c.id === cmd.threadId);
        if (th) {
          th.status = cmd.resolved ? "resolved" : "open";
          th.updatedAt = ts;
          emit({ type: "spec.comment.upserted", thread: structuredClone(th) });
        }
        return { threadId: cmd.threadId };
      }
      case "spec.reviseWithAgent": {
        const agentId = state.agents[0]?.id ?? uid("a");
        return { changeId: cmd.changeId, agentId };
      }
      case "spec.task.toggle": {
        const ch = specChanges.find((c) => c.id === cmd.changeId);
        if (ch) {
          for (const f of ch.files) {
            const text = docs.get(ch.sourceId)?.get(f.relPath);
            if (!text) continue;
            const next = text.replace(
              new RegExp(`^(\\s*[-*]\\s+\\[)[ xX](\\]\\s+${cmd.taskKey.replace(/\./g, "\\.")}\\b.*)$`, "m"),
              `$1${cmd.checked ? "x" : " "}$2`,
            );
            if (next !== text) {
              setDoc(ch.sourceId, f.relPath, next);
              const parsed = parseSimpleDoc(next);
              ch.taskTotal = parsed.tasks.length;
              ch.taskDone = parsed.tasks.filter((t) => t.checked).length;
              emit({ type: "spec.change.upserted", change: structuredClone(ch) });
              emit({ type: "doc.index.updated", sourceId: ch.sourceId, docCount: docs.get(ch.sourceId)?.size ?? 0 });
              break;
            }
          }
        }
        return { changeId: cmd.changeId, taskKey: cmd.taskKey };
      }
      case "spec.task.dispatch": {
        const ch = specChanges.find((c) => c.id === cmd.changeId);
        if (cmd.mode === "draft") {
          return { changeId: cmd.changeId, draftPrompt: `Implement Spec: ${ch?.title ?? cmd.changeId}` };
        }
        if (ch) {
          ch.status = "implementing";
          emit({ type: "spec.change.upserted", change: structuredClone(ch) });
        }
        return { changeId: cmd.changeId, agentId: state.agents[0]?.id ?? uid("a"), workspaceId: mainWsId };
      }
      case "spec.change.archive": {
        const ch = specChanges.find((c) => c.id === cmd.changeId);
        if (ch) {
          ch.status = "archived";
          ch.segment = "archive";
          ch.archivedAt = ts;
          emit({ type: "spec.change.upserted", change: structuredClone(ch) });
        }
        return { changeId: cmd.changeId };
      }
      default:
        return undefined;
    }
  }

  return { sources, specChanges, client, handleCommand };
}
