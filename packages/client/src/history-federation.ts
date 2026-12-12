// Multi-Host History federation helpers: scoping, multi-way merge sorting, CompositeProject facet
// aggregation, per-Host timeout signals, and local IndexedDB / in-memory offline fallback.
import {
  type CompositeProject,
  extractSnippetWithHighlights,
  type FacetCount,
  type HistoryFacets,
  type HistoryHasFlag,
  type HistoryIndexStatus,
  type HistoryMatchField,
  type HistoryMatchSnippet,
  type HistorySearchHit,
  type HistorySessionSummary,
  type HistorySortBy,
  type HistoryTimeBucket,
  type Item,
  matchingTimeBuckets,
  parseHistoryQuery,
  parseTimeSpec,
  resolveTimeBucketRange,
  type Turn,
  type Workspace,
} from "@ramulus/core";
import type { HistorySearchQuery, HistorySessionsQuery } from "./host-client.ts";
import type { CacheScope, ClientCacheStorage } from "./local-cache.ts";
import type { HostState } from "./store.ts";

export const HOST_HISTORY_FANOUT_TIMEOUT_MS = 6_000;
const OFFLINE_IDB_CONVERSATION_SCAN_LIMIT = 40;

export type ScopeFn = (source: string, id: string) => string;

export function withTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs = HOST_HISTORY_FANOUT_TIMEOUT_MS,
): {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Host history query timed out", "TimeoutError"));
  }, timeoutMs);
  const onParentAbort = () => {
    clearTimeout(timer);
    controller.abort(parentSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
    didTimeout: () => timedOut,
  };
}

export function scopeHistorySession(
  session: HistorySessionSummary,
  src: string | null,
  scopeId: ScopeFn,
): HistorySessionSummary {
  if (!src) return session;
  const sc = (v: string) => scopeId(src, v);
  const scopedKey = session.key.startsWith("ramulus:")
    ? `ramulus:${sc(session.key.slice("ramulus:".length))}`
    : session.key.startsWith("native:")
      ? `native:${sc(session.key.slice("native:".length))}`
      : sc(session.key);
  return {
    ...session,
    key: scopedKey,
    projectId: session.projectId ? sc(session.projectId) : null,
    workspaceId: session.workspaceId ? sc(session.workspaceId) : null,
    agentId: session.agentId ? sc(session.agentId) : null,
    parentId: session.parentId ? sc(session.parentId) : null,
    forkOf: session.forkOf ? sc(session.forkOf) : null,
    scheduleId: session.scheduleId ? sc(session.scheduleId) : null,
    coordinationId: session.coordinationId ? sc(session.coordinationId) : null,
  };
}

export function scopeHistorySearchHit(hit: HistorySearchHit, src: string | null, scopeId: ScopeFn): HistorySearchHit {
  return {
    ...hit,
    session: scopeHistorySession(hit.session, src, scopeId),
  };
}

export function emptyHistoryFacets(): HistoryFacets {
  return {
    total: 0,
    byTime: { all: 0, day: 0, yesterday: 0, week: 0, month: 0, older: 0 },
    byLifecycle: { active: 0, archived: 0 },
    byProject: [],
    byWorkspace: [],
    byExecutor: [],
    byHost: [],
  };
}

interface SourcePosition {
  cursor?: string;
  skip: number;
}

function decodePositions(cursor?: string): Map<string, SourcePosition> {
  if (!cursor) return new Map();
  try {
    const encoded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const positions = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))));
    if (
      Array.isArray(positions) &&
      positions.every(
        (pair) =>
          Array.isArray(pair) &&
          typeof pair[0] === "string" &&
          pair[1] &&
          Number.isSafeInteger(pair[1].skip) &&
          pair[1].skip >= 0 &&
          (pair[1].cursor === undefined || typeof pair[1].cursor === "string"),
      )
    )
      return new Map(positions);
  } catch {
    /* A malformed cursor starts a new traversal. */
  }
  return new Map();
}

/** Keep each source's opaque page anchor and how much of that page the global merge consumed. */
export async function federatedHistoryPage<S extends { key: string }, T, R extends { nextCursor: string | null }>(
  sources: readonly S[],
  cursor: string | undefined,
  pageLimit: number,
  load: (source: S, cursor: string | undefined, limit: number) => Promise<R>,
  rows: (result: R) => readonly T[],
  compare: (a: T, b: T) => number,
) {
  const positions = decodePositions(cursor);
  const limit = Math.max(1, Math.min(100, Math.trunc(pageLimit)));
  const batches = await Promise.all(
    sources.map(async (source) => {
      let position = positions.get(source.key) ?? { skip: 0 };
      let result = await load(source, position.cursor, Math.min(100, Math.max(limit, position.skip)));
      const metadata = result;
      const candidates: Array<{ row: T; after: SourcePosition }> = [];
      // A partially consumed Host page can leave fewer than limit remaining rows.
      // Refill through its native cursor before comparing it with the other sources.
      while (true) {
        const page = rows(result);
        let consumed = position.skip;
        for (const row of page.slice(consumed, consumed + limit - candidates.length)) {
          consumed++;
          const after =
            consumed === page.length && result.nextCursor
              ? { cursor: result.nextCursor, skip: 0 }
              : { ...position, skip: consumed };
          candidates.push({ row, after });
        }
        if (
          candidates.length === limit ||
          !result.nextCursor ||
          page.length === 0 ||
          result.nextCursor === position.cursor
        ) {
          const more =
            consumed < page.length || (page.length > 0 && !!result.nextCursor && result.nextCursor !== position.cursor);
          return { source, offset: 0, metadata, candidates, more };
        }
        position = { cursor: result.nextCursor, skip: 0 };
        result = await load(source, position.cursor, limit);
      }
    }),
  );
  const candidates = batches.flatMap((b) => b.candidates.map((c) => c.row));
  const selected: T[] = [];
  type Batch = (typeof batches)[number];
  // Consume only a prefix of each Host page, even if scoped IDs collate differently on ties.
  while (selected.length < limit) {
    let winner: { batch: Batch; candidate: Batch["candidates"][number] } | undefined;
    for (const batch of batches) {
      const candidate = batch.candidates[batch.offset];
      if (candidate && (!winner || compare(candidate.row, winner.candidate.row) < 0)) {
        winner = { batch, candidate };
      }
    }
    if (!winner) break;
    winner.batch.offset++;
    selected.push(winner.candidate.row);
    positions.set(winner.batch.source.key, winner.candidate.after);
  }
  const more = batches.some((batch) => batch.more || batch.offset < batch.candidates.length);
  let nextCursor: string | null = null;
  if (more && selected.length) {
    const bytes = new TextEncoder().encode(JSON.stringify([...positions]));
    nextCursor = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }
  return { selected, candidates, results: batches.map((b) => b.metadata), nextCursor };
}

export function compareHistorySessions(a: HistorySessionSummary, b: HistorySessionSummary, sort: HistorySortBy) {
  let primary = 0;
  if (sort === "created") primary = b.createdAt - a.createdAt;
  if (sort === "turns") primary = b.turnCount - a.turnCount;
  if (sort === "cost") primary = (b.costUsd ?? -1) - (a.costUsd ?? -1);
  return primary || b.updatedAt - a.updatedAt || b.key.localeCompare(a.key);
}

export function compareHistoryHits(a: HistorySearchHit, b: HistorySearchHit, sort: HistorySortBy) {
  if (sort === "relevance" && a.score !== b.score) return b.score - a.score;
  return compareHistorySessions(a.session, b.session, sort);
}

export interface ProjectFacetResolver {
  resolve(
    rawProjectId: string,
    src: string | null,
    fallbackLabel: string,
    fallbackSub?: string | null,
    fallbackExtra?: string | null,
  ): { id: string; label: string; sub?: string | null; extra?: string | null };
}

/**
 * Resolves per-Host project facets into unified cross-Host project buckets:
 * 1. CompositeProject with `groupKey` (`group:<key>`)
 * 2. Shared Git `repoKey` across multiple projects (`repo:<repoKey>`)
 * 3. Scoped single-Host project ID (`<src>~<projectId>`)
 */
export function buildProjectFacetResolver(
  compositeProjects: readonly CompositeProject[],
  projectedWorkspaces: readonly Workspace[],
  scopedSessions: readonly HistorySessionSummary[],
  scopeId: ScopeFn,
): ProjectFacetResolver {
  const compositeByProjectId = new Map<string, CompositeProject>();
  for (const cp of compositeProjects) {
    for (const pid of cp.projectIds) {
      compositeByProjectId.set(pid, cp);
    }
  }

  // Map repoKey -> set of scoped projectIds sharing that repoKey across Hosts.
  const repoToProjects = new Map<string, Set<string>>();
  const projectToRepoKeys = new Map<string, Set<string>>();
  const recordRepo = (scopedProjId: string, repoKey: string | null | undefined) => {
    if (!repoKey) return;
    let pSet = repoToProjects.get(repoKey);
    if (!pSet) {
      pSet = new Set();
      repoToProjects.set(repoKey, pSet);
    }
    pSet.add(scopedProjId);
    let rSet = projectToRepoKeys.get(scopedProjId);
    if (!rSet) {
      rSet = new Set();
      projectToRepoKeys.set(scopedProjId, rSet);
    }
    rSet.add(repoKey);
  };

  for (const ws of projectedWorkspaces) {
    recordRepo(ws.projectId, ws.git?.repoKey);
  }
  for (const s of scopedSessions) {
    if (s.projectId) recordRepo(s.projectId, s.repoKey);
  }

  // Pick a shared repoKey for any project whose repoKey spans >= 2 distinct projects.
  const sharedRepoByProjectId = new Map<string, string>();
  for (const [scopedProjId, repoKeys] of projectToRepoKeys) {
    for (const repoKey of repoKeys) {
      if ((repoToProjects.get(repoKey)?.size ?? 0) >= 2) {
        sharedRepoByProjectId.set(scopedProjId, repoKey);
        break;
      }
    }
  }

  return {
    resolve(rawProjectId, src, fallbackLabel, fallbackSub, fallbackExtra) {
      if (rawProjectId === "unbound") {
        return {
          id: "unbound",
          label: fallbackLabel,
          ...(fallbackSub !== undefined ? { sub: fallbackSub } : {}),
          ...(fallbackExtra !== undefined ? { extra: fallbackExtra } : {}),
        };
      }
      const scopedProjId = src && !rawProjectId.includes("~") ? scopeId(src, rawProjectId) : rawProjectId;
      const cp = compositeByProjectId.get(scopedProjId);
      if (cp && cp.groupKey) {
        return {
          id: cp.key,
          label: cp.name,
          sub: cp.groupKey,
          ...(fallbackExtra !== undefined ? { extra: fallbackExtra } : {}),
        };
      }
      const sharedRepo = sharedRepoByProjectId.get(scopedProjId);
      if (sharedRepo) {
        return {
          id: `repo:${sharedRepo}`,
          label: cp?.name ?? fallbackLabel,
          sub: sharedRepo,
          ...(fallbackExtra !== undefined ? { extra: fallbackExtra } : {}),
        };
      }
      return {
        id: scopedProjId,
        label: cp?.name ?? fallbackLabel,
        ...(fallbackSub !== undefined ? { sub: fallbackSub } : {}),
        ...(fallbackExtra !== undefined ? { extra: fallbackExtra } : {}),
      };
    },
  };
}

function mergeFacetMap(target: Map<string, FacetCount>, entry: FacetCount): void {
  const prev = target.get(entry.id);
  if (!prev) {
    target.set(entry.id, { ...entry });
  } else {
    target.set(entry.id, {
      id: prev.id,
      label: prev.label || entry.label,
      count: prev.count + entry.count,
      ...(prev.sub !== undefined ? { sub: prev.sub } : entry.sub !== undefined ? { sub: entry.sub } : {}),
      ...(prev.extra !== undefined ? { extra: prev.extra } : entry.extra !== undefined ? { extra: entry.extra } : {}),
    });
  }
}

function sortFacets(map: Map<string, FacetCount>): FacetCount[] {
  return [...map.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function aggregateHistoryFacets(
  parts: readonly { src: string | null; facets: HistoryFacets }[],
  projectResolver: ProjectFacetResolver,
  scopeId: ScopeFn,
): HistoryFacets {
  const out = emptyHistoryFacets();
  const projects = new Map<string, FacetCount>();
  const workspaces = new Map<string, FacetCount>();
  const executors = new Map<string, FacetCount>();
  const hosts = new Map<string, FacetCount>();

  for (const { src, facets } of parts) {
    out.total += facets.total;
    out.byTime.all += facets.byTime.all;
    out.byTime.day += facets.byTime.day;
    out.byTime.yesterday += facets.byTime.yesterday;
    out.byTime.week += facets.byTime.week;
    out.byTime.month += facets.byTime.month;
    out.byTime.older += facets.byTime.older;
    out.byLifecycle.active += facets.byLifecycle.active;
    out.byLifecycle.archived += facets.byLifecycle.archived;

    for (const p of facets.byProject) {
      const resolved = projectResolver.resolve(p.id, src, p.label, p.sub, p.extra);
      mergeFacetMap(projects, {
        id: resolved.id,
        label: resolved.label,
        count: p.count,
        ...(resolved.sub !== undefined ? { sub: resolved.sub } : {}),
        ...(resolved.extra !== undefined ? { extra: resolved.extra } : {}),
      });
    }

    for (const w of facets.byWorkspace) {
      const wsId = w.id === "unbound" || !src || w.id.includes("~") ? w.id : scopeId(src, w.id);
      mergeFacetMap(workspaces, { ...w, id: wsId });
    }

    for (const e of facets.byExecutor) {
      mergeFacetMap(executors, e);
    }

    for (const h of facets.byHost) {
      mergeFacetMap(hosts, h);
    }
  }

  out.byProject = sortFacets(projects);
  out.byWorkspace = sortFacets(workspaces);
  out.byExecutor = sortFacets(executors);
  out.byHost = sortFacets(hosts);
  return out;
}

export function aggregateHistoryStatus(statuses: readonly HistoryIndexStatus[]): HistoryIndexStatus {
  let ramulusIndexedDocs = 0;
  let ramulusIndexedAgents = 0;
  let reindexing = false;
  let lastReindexAt: number | null = null;
  let lastError: string | null = null;

  for (const s of statuses) {
    ramulusIndexedDocs += s.ramulusIndexedDocs;
    ramulusIndexedAgents += s.ramulusIndexedAgents;
    if (s.reindexing) reindexing = true;
    if (s.lastReindexAt !== null) {
      lastReindexAt = lastReindexAt === null ? s.lastReindexAt : Math.max(lastReindexAt, s.lastReindexAt);
    }
    if (!lastError && s.lastError) lastError = s.lastError;
  }

  return {
    ramulusIndexedDocs,
    ramulusIndexedAgents,
    reindexing,
    lastReindexAt,
    lastError,
  };
}

// ── Offline Host local fallback (in-memory store + IndexedDB cached conversations) ──

export interface OfflineHostFallbackContext {
  hostId: string;
  hostName: string;
  rawState: HostState;
  cacheScope: CacheScope | null;
  cache: ClientCacheStorage;
}

interface CachedConvView {
  turns: readonly Turn[];
  items: readonly Item[];
}

interface OfflineSessionBundle {
  summary: HistorySessionSummary;
  conv: CachedConvView | null;
}

function extractItemSearchableSegments(
  item: Item,
  turnIndexById: ReadonlyMap<string, number>,
  opts: { includeReasoning: boolean; includeToolOutput: boolean },
): Array<{
  field: HistoryMatchField;
  weight: number;
  text: string;
  contextLabel: string | null;
  turnIndex: number | null;
}> {
  const turnIndex = turnIndexById.get(item.turnId) ?? null;
  const out: Array<{
    field: HistoryMatchField;
    weight: number;
    text: string;
    contextLabel: string | null;
    turnIndex: number | null;
  }> = [];

  switch (item.kind) {
    case "user_message": {
      if (item.text.trim()) out.push({ field: "user", weight: 1.8, text: item.text, contextLabel: null, turnIndex });
      const paths = item.mentions
        .filter((m) => m.kind === "file")
        .map((m) => m.ref || m.label)
        .filter((p): p is string => Boolean(p));
      const [firstPath] = paths;
      if (firstPath !== undefined)
        out.push({ field: "file", weight: 4.0, text: paths.join(" "), contextLabel: firstPath, turnIndex });
      break;
    }
    case "follow_up": {
      if (item.status !== "withdrawn" && item.action !== "compact" && item.text.trim()) {
        out.push({ field: "user", weight: 1.5, text: item.text, contextLabel: null, turnIndex });
      }
      break;
    }
    case "agent_message":
      if (item.text.trim())
        out.push({ field: "assistant", weight: 1.5, text: item.text, contextLabel: null, turnIndex });
      break;
    case "reasoning":
      if (opts.includeReasoning && item.text.trim()) {
        out.push({ field: "reasoning", weight: 0.6, text: item.text, contextLabel: null, turnIndex });
      }
      break;
    case "tool_call": {
      if (item.title.trim())
        out.push({ field: "tool", weight: 3.5, text: item.title, contextLabel: item.title, turnIndex });
      const filePaths = [...item.locations.map((l) => l.path), ...item.diffs.map((d) => d.path)];
      const [firstFilePath] = filePaths;
      if (firstFilePath !== undefined) {
        out.push({ field: "file", weight: 4.0, text: filePaths.join(" "), contextLabel: firstFilePath, turnIndex });
      }
      const [firstDiff] = item.diffs;
      if (firstDiff) {
        const diffText = item.diffs
          .map((d) => `${d.path}\n${(d.patch ?? d.newText).slice(0, 1024)}`)
          .join("\n")
          .slice(0, 4096);
        if (diffText.trim()) {
          out.push({ field: "diff", weight: 2.0, text: diffText, contextLabel: firstDiff.path, turnIndex });
        }
      }
      if (opts.includeToolOutput && item.output.trim()) {
        out.push({
          field: "tool",
          weight: 0.6,
          text: item.output.slice(0, 4096),
          contextLabel: item.title || null,
          turnIndex,
        });
      }
      break;
    }
    case "error":
      out.push({
        field: "error",
        weight: 2.5,
        text: `${item.code}: ${item.message}`,
        contextLabel: item.code,
        turnIndex,
      });
      break;
    case "agent_report": {
      const parts = [
        item.summary,
        ...item.findings.map((f) => `${f.title} ${f.detail}`),
        ...(item.nextAction ? [item.nextAction] : []),
      ];
      const text = parts.join("\n").trim();
      if (text) out.push({ field: "report", weight: 2.2, text, contextLabel: null, turnIndex });
      break;
    }
    case "note":
      if (item.text.trim()) out.push({ field: "note", weight: 1.5, text: item.text, contextLabel: null, turnIndex });
      break;
    case "plan": {
      const text = item.entries
        .map((e) => e.text)
        .join("\n")
        .trim();
      if (text) out.push({ field: "note", weight: 1.5, text, contextLabel: "plan", turnIndex });
      break;
    }
    case "question": {
      const text = item.questions
        .map((q) => [q.header ?? "", q.prompt].filter(Boolean).join(" "))
        .join("\n")
        .trim();
      if (text) out.push({ field: "note", weight: 1.4, text, contextLabel: null, turnIndex });
      break;
    }
    case "cross_question": {
      const text = [item.question, item.reply ?? ""].join("\n").trim();
      if (text) out.push({ field: "note", weight: 1.4, text, contextLabel: null, turnIndex });
      break;
    }
    case "carried_context": {
      const text = `${item.bundle.sourceTitle} ${item.bundle.modifiedFiles.join(" ")}`.trim();
      if (text) out.push({ field: "file", weight: 2.0, text, contextLabel: item.bundle.sourceTitle, turnIndex });
      break;
    }
    case "delegation":
      if (item.title.trim())
        out.push({ field: "objective", weight: 2.5, text: item.title, contextLabel: null, turnIndex });
      break;
    default:
      break;
  }
  return out;
}

async function buildOfflineSessionBundles(
  ctx: OfflineHostFallbackContext,
  loadCachedConversations: boolean,
): Promise<OfflineSessionBundle[]> {
  const { rawState, hostId, hostName, cacheScope, cache } = ctx;
  const projectById = new Map(rawState.projects.map((p) => [p.id, p]));
  const workspaceById = new Map(rawState.workspaces.map((w) => [w.id, w]));
  const scheduleByAgentId = new Map<string, string>();
  for (const run of rawState.runs) {
    if (run.agentId && run.scheduleId) scheduleByAgentId.set(run.agentId, run.scheduleId);
  }

  // Sort newest first so bounded IDB lookup prioritizes the most recent agents.
  const agents = [...rawState.agents].sort((a, b) => b.updatedAt - a.updatedAt);

  const convMap = new Map<string, CachedConvView>();
  const needIdbIds: string[] = [];
  for (const agent of agents) {
    const inMem = rawState.conversations[agent.id];
    if (inMem?.status === "ready" && (inMem.turns.length > 0 || inMem.items.length > 0)) {
      convMap.set(agent.id, { turns: inMem.turns, items: inMem.items });
      continue;
    }
    if (cacheScope) {
      const peeked = cache.peekConversation(cacheScope, agent.id);
      if (peeked) {
        convMap.set(agent.id, { turns: peeked.turns, items: peeked.items });
        continue;
      }
      if (loadCachedConversations && needIdbIds.length < OFFLINE_IDB_CONVERSATION_SCAN_LIMIT) {
        needIdbIds.push(agent.id);
      }
    }
  }

  if (loadCachedConversations && cacheScope && needIdbIds.length > 0) {
    const fetched = await Promise.all(
      needIdbIds.map(async (agentId) => {
        const rec = await cache.getConversation(cacheScope, agentId).catch(() => null);
        return rec ? ([agentId, { turns: rec.turns, items: rec.items }] as const) : null;
      }),
    );
    for (const pair of fetched) {
      if (pair) convMap.set(pair[0], pair[1]);
    }
  }

  return agents.map((agent) => {
    const ws = workspaceById.get(agent.workspaceId);
    const proj = ws ? projectById.get(ws.projectId) : undefined;
    const conv = convMap.get(agent.id) ?? null;

    let preview: string | null = null;
    const modifiedFilesSet = new Set<string>();
    const flagsSet = new Set<HistoryHasFlag>();
    const scheduleId = scheduleByAgentId.get(agent.id) ?? null;
    if (agent.forkOf) flagsSet.add("fork");
    if (scheduleId) flagsSet.add("schedule");
    if (agent.state === "failed") flagsSet.add("error");

    if (conv) {
      for (const item of conv.items) {
        if (!preview && item.kind === "user_message" && item.text.trim()) {
          preview = item.text.replace(/\s+/g, " ").trim().slice(0, 200);
        }
        if (item.kind === "tool_call") {
          flagsSet.add("tool");
          if (item.diffs.length > 0) {
            flagsSet.add("diff");
            for (const d of item.diffs) {
              if (modifiedFilesSet.size < 16) modifiedFilesSet.add(d.path);
            }
          }
        } else if (item.kind === "error") {
          flagsSet.add("error");
        } else if (item.kind === "plan") {
          flagsSet.add("plan");
        } else if (item.kind === "agent_report") {
          flagsSet.add("report");
        } else if (
          (item.kind === "user_message" || item.kind === "follow_up") &&
          item.attachments &&
          item.attachments.length > 0
        ) {
          flagsSet.add("attachment");
        }
      }
      if (!preview) {
        for (let i = conv.items.length - 1; i >= 0; i--) {
          const item = conv.items[i];
          if (item?.kind === "agent_message" && item.text.trim()) {
            preview = item.text.replace(/\s+/g, " ").trim().slice(0, 200);
            break;
          }
        }
      }
    }

    const summary: HistorySessionSummary = {
      key: `ramulus:${agent.id}`,
      origin: "ramulus",
      hostId,
      hostName,
      cachedOffline: true,
      projectId: ws?.projectId ?? null,
      projectName: proj?.name ?? null,
      workspaceId: agent.workspaceId,
      workspaceName: ws?.name ?? null,
      workspacePath: ws?.path ?? null,
      branch: ws?.branch ?? null,
      repoKey: ws?.git?.repoKey ?? null,
      agentId: agent.id,
      nativeRef: agent.nativeRef,
      title: agent.title,
      preview,
      executor: agent.executor,
      model: agent.model,
      state: agent.state,
      attention: agent.attention,
      archived: agent.archived,
      archivedAt: agent.archivedAt ?? null,
      pinned: agent.pinned,
      parentId: agent.parentId,
      forkOf: agent.forkOf,
      forkMode: agent.forkMode ?? null,
      scheduleId,
      coordinationId: agent.coordinationId ?? null,
      profile: agent.profile ?? null,
      turnCount: conv?.turns.length ?? 0,
      inputTokens: agent.lastContextUsage?.inputTokens ?? agent.usage?.inputTokens ?? null,
      outputTokens: agent.lastContextUsage?.outputTokens ?? agent.usage?.outputTokens ?? null,
      costUsd: agent.lastContextUsage?.costUsd ?? null,
      modifiedFiles: [...modifiedFilesSet],
      flags: [...flagsSet],
      createdAt: Math.trunc(agent.createdAt),
      updatedAt: Math.trunc(agent.updatedAt),
    };

    return { summary, conv };
  });
}

function resolveBoundMs(
  value: number | string | undefined,
  now: number,
  tzOffsetMin: number,
  isBefore: boolean,
): number | null {
  if (value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const asNum = Number(value);
  if (Number.isFinite(asNum) && /^\d+$/.test(value.trim())) return asNum;
  return parseTimeSpec(value, now, tzOffsetMin, isBefore);
}

function matchesNonTimeFilters(
  s: HistorySessionSummary,
  query: HistorySessionsQuery,
  extra?: {
    origin?: "ramulus" | "native" | null;
    lifecycle?: "all" | "active" | "archived" | null;
    executors?: readonly string[];
    models?: readonly string[];
    states?: readonly string[];
    hasFlags?: readonly HistoryHasFlag[];
    inSpace?: readonly string[];
    projects?: readonly string[];
    workspaces?: readonly string[];
    branches?: readonly string[];
    hosts?: readonly string[];
    files?: readonly string[];
  },
): boolean {
  const lifecycle = extra?.lifecycle ?? query.lifecycle ?? "all";
  if (lifecycle === "active" && s.archived) return false;
  if (lifecycle === "archived" && !s.archived) return false;

  if (query.projectId && s.projectId !== query.projectId) return false;
  if (query.workspaceId && s.workspaceId !== query.workspaceId) return false;
  if (query.branch && !(s.branch ?? "").toLowerCase().includes(query.branch.toLowerCase())) return false;
  if (query.executor && s.executor.toLowerCase() !== query.executor.toLowerCase()) return false;
  if (query.state && s.state?.toLowerCase() !== query.state.toLowerCase()) return false;

  if (query.has && query.has.length > 0) {
    for (const flag of query.has) {
      if (!s.flags.includes(flag)) return false;
    }
  }

  if (extra) {
    if (extra.executors?.length) {
      const execLow = s.executor.toLowerCase();
      if (!extra.executors.some((e) => execLow === e || execLow.includes(e))) return false;
    }
    if (extra.models?.length) {
      const modelLow = (s.model ?? "").toLowerCase();
      if (!extra.models.some((m) => modelLow.includes(m))) return false;
    }
    if (extra.states?.length) {
      const stateLow = (s.state ?? "").toLowerCase();
      if (!extra.states.includes(stateLow)) return false;
    }
    if (extra.hasFlags?.length) {
      for (const flag of extra.hasFlags) {
        if (!s.flags.includes(flag)) return false;
      }
    }
    if (extra.hosts?.length) {
      const idLow = s.hostId.toLowerCase();
      const nameLow = s.hostName.toLowerCase();
      if (!extra.hosts.some((h) => idLow === h.toLowerCase() || nameLow.includes(h.toLowerCase()))) return false;
    }
    if (extra.projects?.length) {
      const pidLow = (s.projectId ?? "").toLowerCase();
      const pnameLow = (s.projectName ?? "").toLowerCase();
      if (!extra.projects.some((p) => pidLow === p.toLowerCase() || pnameLow.includes(p.toLowerCase()))) return false;
    }
    if (extra.workspaces?.length) {
      const widLow = (s.workspaceId ?? "").toLowerCase();
      const wnameLow = (s.workspaceName ?? "").toLowerCase();
      if (!extra.workspaces.some((w) => widLow === w.toLowerCase() || wnameLow.includes(w.toLowerCase()))) return false;
    }
    if (extra.branches?.length) {
      const branchLow = (s.branch ?? "").toLowerCase();
      if (!branchLow || !extra.branches.some((b) => branchLow.includes(b.toLowerCase()))) return false;
    }
    if (extra.inSpace?.length) {
      const haystack =
        `${s.projectId ?? ""} ${s.projectName ?? ""} ${s.workspaceId ?? ""} ${s.workspaceName ?? ""}`.toLowerCase();
      if (!extra.inSpace.every((sp) => haystack.includes(sp.toLowerCase()))) return false;
    }
    if (extra.files?.length) {
      const filesHaystack = s.modifiedFiles.map((f) => f.toLowerCase());
      if (!extra.files.every((f) => filesHaystack.some((mf) => mf.includes(f.toLowerCase())))) return false;
    }
  }
  return true;
}

function matchesTimeBounds(ts: number, afterMs: number | null, beforeMs: number | null): boolean {
  if (afterMs !== null && ts < afterMs) return false;
  if (beforeMs !== null && ts > beforeMs) return false;
  return true;
}

function computeOfflineFacets(
  nonTimeMatched: readonly HistorySessionSummary[],
  matched: readonly HistorySessionSummary[],
  now: number,
  tzOffsetMin: number,
): HistoryFacets {
  const facets = emptyHistoryFacets();
  facets.total = matched.length;

  for (const s of nonTimeMatched) {
    for (const bucket of matchingTimeBuckets(s.updatedAt, now, tzOffsetMin)) {
      facets.byTime[bucket] += 1;
    }
  }

  const projects = new Map<string, FacetCount>();
  const workspaces = new Map<string, FacetCount>();
  const executors = new Map<string, FacetCount>();
  const hosts = new Map<string, FacetCount>();

  for (const s of matched) {
    if (s.archived) facets.byLifecycle.archived += 1;
    else facets.byLifecycle.active += 1;

    if (s.projectId) {
      mergeFacetMap(projects, { id: s.projectId, label: s.projectName ?? s.projectId, count: 1 });
    }
    if (s.workspaceId) {
      mergeFacetMap(workspaces, {
        id: s.workspaceId,
        label: s.workspaceName ?? s.workspaceId,
        count: 1,
        ...(s.branch ? { sub: s.branch } : {}),
      });
    }
    mergeFacetMap(executors, { id: s.executor, label: s.executor, count: 1 });
    mergeFacetMap(hosts, { id: s.hostId, label: s.hostName, count: 1, sub: "offline" });
  }

  facets.byProject = sortFacets(projects);
  facets.byWorkspace = sortFacets(workspaces);
  facets.byExecutor = sortFacets(executors);
  facets.byHost = sortFacets(hosts);
  return facets;
}

/**
 * Produces raw (unscoped) offline fallback sessions & facets for an offline Host
 * using cached `HostState.agents` and cached conversations.
 */
export async function offlineFallbackSessions(
  ctx: OfflineHostFallbackContext,
  query: HistorySessionsQuery = {},
  now = Date.now(),
): Promise<{ items: HistorySessionSummary[]; facets: HistoryFacets; cachedFallbackCount: number }> {
  const tzOffsetMin = query.tzOffsetMin ?? 0;
  const bucket: HistoryTimeBucket = query.bucket ?? "all";
  const bucketRange = resolveTimeBucketRange(bucket, now, tzOffsetMin);
  const queryAfter = resolveBoundMs(query.after, now, tzOffsetMin, false);
  const queryBefore = resolveBoundMs(query.before, now, tzOffsetMin, true);
  const afterMs =
    bucketRange.afterMs !== null && queryAfter !== null
      ? Math.max(bucketRange.afterMs, queryAfter)
      : (bucketRange.afterMs ?? queryAfter);
  const beforeMs =
    bucketRange.beforeMs !== null && queryBefore !== null
      ? Math.min(bucketRange.beforeMs, queryBefore)
      : (bucketRange.beforeMs ?? queryBefore);

  const bundles = await buildOfflineSessionBundles(ctx, false);
  const nonTimeMatched = bundles.map((b) => b.summary).filter((s) => matchesNonTimeFilters(s, query));
  const matched = nonTimeMatched.filter((s) => matchesTimeBounds(s.updatedAt, afterMs, beforeMs));
  const sorted = matched.sort((a, b) => compareHistorySessions(a, b, query.sort ?? "updated"));
  const facets = computeOfflineFacets(nonTimeMatched, sorted, now, tzOffsetMin);

  return {
    items: sorted,
    facets,
    cachedFallbackCount: sorted.length,
  };
}

/**
 * Produces raw (unscoped) offline fallback search hits & facets for an offline Host
 * over cached `HostState.agents` + cached conversations in memory / IndexedDB.
 */
export async function offlineFallbackSearch(
  ctx: OfflineHostFallbackContext,
  query: HistorySearchQuery,
  now = Date.now(),
): Promise<{ hits: HistorySearchHit[]; totalHits: number; facets: HistoryFacets; cachedFallbackCount: number }> {
  const tzOffsetMin = query.tzOffsetMin ?? 0;
  const parsed = parseHistoryQuery(query.q, now, tzOffsetMin);
  const bucket: HistoryTimeBucket = query.bucket ?? "all";
  const bucketRange = resolveTimeBucketRange(bucket, now, tzOffsetMin);
  const queryAfter = resolveBoundMs(query.after, now, tzOffsetMin, false);
  const queryBefore = resolveBoundMs(query.before, now, tzOffsetMin, true);

  const afterCandidates = [bucketRange.afterMs, queryAfter, parsed.filters.afterMs].filter(
    (v): v is number => v !== null,
  );
  const beforeCandidates = [bucketRange.beforeMs, queryBefore, parsed.filters.beforeMs].filter(
    (v): v is number => v !== null,
  );
  const afterMs = afterCandidates.length > 0 ? Math.max(...afterCandidates) : null;
  const beforeMs = beforeCandidates.length > 0 ? Math.min(...beforeCandidates) : null;

  const includeReasoning = query.includeReasoning ?? parsed.filters.scopes.includes("reasoning");
  const includeToolOutput = query.includeToolOutput ?? parsed.filters.scopes.includes("tools");

  const bundles = await buildOfflineSessionBundles(ctx, parsed.terms.length > 0 || parsed.excludeTerms.length > 0);
  const nonTimeMatchedSummaries: HistorySessionSummary[] = [];
  const hits: HistorySearchHit[] = [];

  for (const { summary, conv } of bundles) {
    const passesStruct = matchesNonTimeFilters(summary, query, {
      lifecycle: parsed.filters.lifecycle,
      executors: parsed.filters.executor,
      models: parsed.filters.model,
      states: parsed.filters.state,
      hasFlags: parsed.filters.has,
      inSpace: parsed.filters.inSpace,
      projects: parsed.filters.project,
      workspaces: parsed.filters.workspace,
      branches: parsed.filters.branch,
      hosts: parsed.filters.host,
      files: parsed.filters.files,
    });
    if (!passesStruct) continue;

    // Collect searchable segments from metadata + cached conversation items.
    const segments: Array<{
      turnId: string | null;
      turnIndex: number | null;
      itemId: string | null;
      field: HistoryMatchField;
      weight: number;
      text: string;
      contextLabel: string | null;
      timestamp: number | null;
    }> = [];

    if (summary.title.trim()) {
      segments.push({
        turnId: null,
        turnIndex: null,
        itemId: null,
        field: "title",
        weight: 8.0,
        text: summary.title,
        contextLabel: null,
        timestamp: summary.updatedAt,
      });
    }
    if (summary.branch) {
      segments.push({
        turnId: null,
        turnIndex: null,
        itemId: null,
        field: "branch",
        weight: 4.0,
        text: summary.branch,
        contextLabel: summary.branch,
        timestamp: summary.updatedAt,
      });
    }
    const [firstModifiedFile] = summary.modifiedFiles;
    if (firstModifiedFile !== undefined) {
      segments.push({
        turnId: null,
        turnIndex: null,
        itemId: null,
        field: "file",
        weight: 4.0,
        text: summary.modifiedFiles.join(" "),
        contextLabel: firstModifiedFile,
        timestamp: summary.updatedAt,
      });
    }

    if (conv) {
      const turnIndexById = new Map<string, number>();
      for (const t of conv.turns) turnIndexById.set(t.id, t.index);
      for (const item of conv.items) {
        const extracted = extractItemSearchableSegments(item, turnIndexById, {
          includeReasoning,
          includeToolOutput,
        });
        for (const seg of extracted) {
          segments.push({
            turnId: item.turnId,
            turnIndex: seg.turnIndex,
            itemId: item.id,
            field: seg.field,
            weight: seg.weight,
            text: seg.text,
            contextLabel: seg.contextLabel,
            timestamp: Math.trunc(item.createdAt),
          });
        }
      }
    }

    const combinedLower = segments.map((seg) => seg.text.toLowerCase()).join("\n");

    if (parsed.excludeTerms.some((ex) => combinedLower.includes(ex.toLowerCase()))) {
      continue;
    }

    if (parsed.terms.length > 0) {
      const allTermsPresent = parsed.terms.every((term) => combinedLower.includes(term.toLowerCase()));
      if (!allTermsPresent) continue;
    }

    nonTimeMatchedSummaries.push(summary);
    if (!matchesTimeBounds(summary.updatedAt, afterMs, beforeMs)) continue;

    if (parsed.terms.length === 0) {
      hits.push({
        session: summary,
        score: 1,
        matchCount: 1,
        matchedFields: ["title"],
        snippets: [],
      });
      continue;
    }

    let maxSegmentScore = 0;
    let totalMatchCount = 0;
    const matchedFieldsSet = new Set<HistoryMatchField>();
    const scoredSnippets: Array<{ score: number; snippet: HistoryMatchSnippet }> = [];

    for (const seg of segments) {
      const extracted = extractSnippetWithHighlights(seg.text, parsed.terms, 220);
      if (extracted.totalMatches <= 0) continue;
      matchedFieldsSet.add(seg.field);
      totalMatchCount += extracted.totalMatches;
      const segScore = seg.weight * (1 + 0.1 * Math.log(1 + extracted.totalMatches));
      if (segScore > maxSegmentScore) maxSegmentScore = segScore;
      scoredSnippets.push({
        score: segScore,
        snippet: {
          turnId: seg.turnId,
          turnIndex: seg.turnIndex,
          itemId: seg.itemId,
          field: seg.field,
          text: extracted.text,
          highlights: extracted.highlights,
          contextLabel: seg.contextLabel,
          timestamp: seg.timestamp,
        },
      });
    }

    scoredSnippets.sort((a, b) => b.score - a.score);
    // Keep top 3 snippets preferring distinct turns.
    const pickedSnippets: HistoryMatchSnippet[] = [];
    const seenTurns = new Set<string>();
    for (const cand of scoredSnippets) {
      if (pickedSnippets.length >= 3) break;
      const turnKey = cand.snippet.turnId ?? `meta:${cand.snippet.field}`;
      if (seenTurns.has(turnKey) && scoredSnippets.length > 3) continue;
      seenTurns.add(turnKey);
      pickedSnippets.push(cand.snippet);
    }

    const ageDays = Math.max(0, (now - summary.updatedAt) / 86_400_000);
    const sessionScore = maxSegmentScore + 0.15 * Math.log(1 + totalMatchCount);
    const finalScore = sessionScore * (1 + 0.25 / (1 + ageDays / 14));

    hits.push({
      session: summary,
      score: Number(finalScore.toFixed(4)),
      matchCount: Math.max(1, totalMatchCount),
      matchedFields: [...matchedFieldsSet],
      snippets: pickedSnippets,
    });
  }

  const sortedHits = hits.sort((a, b) => compareHistoryHits(a, b, query.sort ?? "relevance"));
  const matchedSummaries = sortedHits.map((h) => h.session);
  const facets = computeOfflineFacets(nonTimeMatchedSummaries, matchedSummaries, now, tzOffsetMin);

  return {
    hits: sortedHits,
    totalHits: sortedHits.length,
    facets,
    cachedFallbackCount: sortedHits.length,
  };
}
