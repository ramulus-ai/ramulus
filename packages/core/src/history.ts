// Shared contracts for Ramulus History and Full-Stack Search.
// See docs/en/architecture/history-and-search.md.
import { z } from "zod";
import { NativeSessionSummary } from "./agent-protocol.ts";
import { AgentState, AttentionKind, ExecutorId, ForkMode, Id, NativeRef } from "./model.ts";

export const HistoryOrigin = z.enum(["ramulus"]);
export type HistoryOrigin = z.infer<typeof HistoryOrigin>;

export const HistoryLifecycleFilter = z.enum(["all", "active", "archived"]);
export type HistoryLifecycleFilter = z.infer<typeof HistoryLifecycleFilter>;

export const HistoryTimeBucket = z.enum(["all", "day", "yesterday", "week", "month", "older"]);
export type HistoryTimeBucket = z.infer<typeof HistoryTimeBucket>;

export const HistorySortBy = z.enum(["relevance", "updated", "created", "turns", "cost"]);
export type HistorySortBy = z.infer<typeof HistorySortBy>;

export const HistoryMatchField = z.enum([
  "title",
  "user",
  "assistant",
  "tool",
  "diff",
  "file",
  "error",
  "report",
  "reasoning",
  "note",
  "branch",
  "objective",
]);
export type HistoryMatchField = z.infer<typeof HistoryMatchField>;

export const HistoryHasFlag = z.enum(["diff", "tool", "error", "plan", "attachment", "fork", "report", "schedule"]);
export type HistoryHasFlag = z.infer<typeof HistoryHasFlag>;

export const ConversationSearchScope = z.enum(["all", "messages", "tools", "errors", "reasoning"]);
export type ConversationSearchScope = z.infer<typeof ConversationSearchScope>;

/** Deterministic key: `ramulus:<agentId>`. */
export const HistorySessionKey = z.string().min(1);
export type HistorySessionKey = z.infer<typeof HistorySessionKey>;

export const HighlightRange = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]);
export type HighlightRange = z.infer<typeof HighlightRange>;

export const HistorySessionSummary = z.object({
  key: HistorySessionKey,
  origin: HistoryOrigin,
  hostId: Id,
  hostName: z.string(),
  /** True when served from local client IndexedDB fallback while the owning Host is offline. */
  cachedOffline: z.boolean().optional(),

  projectId: Id.nullable(),
  projectName: z.string().nullable(),
  workspaceId: Id.nullable(),
  workspaceName: z.string().nullable(),
  workspacePath: z.string().nullable(),
  branch: z.string().nullable(),
  repoKey: z.string().nullable(),

  agentId: Id.nullable(),
  nativeRef: NativeRef.nullable(),

  title: z.string(),
  preview: z.string().nullable(),
  executor: ExecutorId,
  model: z.string().nullable(),
  state: AgentState.nullable(),
  attention: AttentionKind.nullable(),
  archived: z.boolean(),
  archivedAt: z.number().int().nullable(),
  pinned: z.boolean(),

  parentId: Id.nullable(),
  forkOf: Id.nullable(),
  forkMode: ForkMode.nullable(),
  scheduleId: Id.nullable(),
  coordinationId: Id.nullable(),
  profile: z.string().nullable(),

  turnCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  modifiedFiles: z.array(z.string()).max(16),
  flags: z.array(HistoryHasFlag),

  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type HistorySessionSummary = z.infer<typeof HistorySessionSummary>;

export const HistoryMatchSnippet = z.object({
  turnId: Id.nullable(),
  turnIndex: z.number().int().positive().nullable(),
  itemId: Id.nullable(),
  field: HistoryMatchField,
  /** Redacted, whitespace-normalized excerpt (max ~240 chars). */
  text: z.string(),
  /** Exact UTF-16 [start, end) ranges in `text` for safe <mark> rendering. */
  highlights: z.array(HighlightRange),
  contextLabel: z.string().nullable(),
  timestamp: z.number().int().nullable(),
});
export type HistoryMatchSnippet = z.infer<typeof HistoryMatchSnippet>;

export const HistorySearchHit = z.object({
  session: HistorySessionSummary,
  score: z.number(),
  matchCount: z.number().int().nonnegative(),
  matchedFields: z.array(HistoryMatchField),
  snippets: z.array(HistoryMatchSnippet).max(4),
});
export type HistorySearchHit = z.infer<typeof HistorySearchHit>;

export const FacetCount = z.object({
  id: z.string(),
  label: z.string(),
  count: z.number().int().nonnegative(),
  sub: z.string().nullable().optional(),
  extra: z.string().nullable().optional(),
});
export type FacetCount = z.infer<typeof FacetCount>;

export const HistoryFacets = z.object({
  total: z.number().int().nonnegative(),
  byTime: z.object({
    all: z.number().int().nonnegative(),
    day: z.number().int().nonnegative(),
    yesterday: z.number().int().nonnegative(),
    week: z.number().int().nonnegative(),
    month: z.number().int().nonnegative(),
    older: z.number().int().nonnegative(),
  }),
  byLifecycle: z.object({
    active: z.number().int().nonnegative(),
    archived: z.number().int().nonnegative(),
  }),
  byProject: z.array(FacetCount),
  byWorkspace: z.array(FacetCount),
  byExecutor: z.array(FacetCount),
  byHost: z.array(FacetCount),
});
export type HistoryFacets = z.infer<typeof HistoryFacets>;

export const HistoryHostState = z.object({
  hostId: Id,
  hostName: z.string(),
  status: z.enum(["online", "offline", "degraded"]),
  cachedFallbackCount: z.number().int().nonnegative().optional(),
  error: z.string().nullable().optional(),
});
export type HistoryHostState = z.infer<typeof HistoryHostState>;

export const HistorySessionsResponse = z.object({
  items: z.array(HistorySessionSummary),
  nextCursor: z.string().nullable(),
  facets: HistoryFacets,
  hostStates: z.array(HistoryHostState),
});
export type HistorySessionsResponse = z.infer<typeof HistorySessionsResponse>;

export const HistorySearchResponse = z.object({
  query: z.string(),
  normalizedQuery: z.string(),
  hits: z.array(HistorySearchHit),
  nextCursor: z.string().nullable(),
  totalHits: z.number().int().nonnegative(),
  truncated: z.boolean(),
  shortQueryFallback: z.boolean().optional(),
  facets: HistoryFacets,
  hostStates: z.array(HistoryHostState),
});
export type HistorySearchResponse = z.infer<typeof HistorySearchResponse>;

export const ConversationSearchHit = z.object({
  turnId: Id,
  turnIndex: z.number().int().positive(),
  itemId: Id,
  kind: z.string(),
  field: HistoryMatchField,
  matchCountInItem: z.number().int().positive(),
  snippet: z.string(),
  highlights: z.array(HighlightRange),
  timestamp: z.number().int(),
});
export type ConversationSearchHit = z.infer<typeof ConversationSearchHit>;

export const ConversationSearchResponse = z.object({
  agentId: Id,
  query: z.string(),
  totalItems: z.number().int().nonnegative(),
  totalOccurrences: z.number().int().nonnegative(),
  hits: z.array(ConversationSearchHit),
  truncated: z.boolean(),
});
export type ConversationSearchResponse = z.infer<typeof ConversationSearchResponse>;

export const HistoryIndexStatus = z.object({
  ramulusIndexedDocs: z.number().int().nonnegative(),
  ramulusIndexedAgents: z.number().int().nonnegative(),
  reindexing: z.boolean(),
  lastReindexAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
});
export type HistoryIndexStatus = z.infer<typeof HistoryIndexStatus>;

export const HistoryReindexResponse = z.object({
  started: z.boolean(),
  status: HistoryIndexStatus,
});
export type HistoryReindexResponse = z.infer<typeof HistoryReindexResponse>;

export const HistoryExportResult = z.object({
  filename: z.string(),
  mime: z.string(),
  content: z.string(),
});
export type HistoryExportResult = z.infer<typeof HistoryExportResult>;

/** Ephemeral SSE signal notifying clients that History FTS refreshed. */
export const HistoryIndexStreamEvent = z.object({
  type: z.literal("history.index.updated"),
  scope: z.literal("ramulus"),
  indexedCount: z.number().int().nonnegative(),
  scanning: z.boolean(),
  updatedAt: z.number().int(),
});
export type HistoryIndexStreamEvent = z.infer<typeof HistoryIndexStreamEvent>;

/** Extended metadata produced by on-demand disk-based native session readers for manual import. */
export const ScannedNativeSession = NativeSessionSummary.extend({
  sourceKind: z.enum(["disk_jsonl", "protocol_sync"]).default("disk_jsonl"),
  filePath: z.string().nullable().optional(),
  fileMtimeMs: z.number().nullable().optional(),
  fileSize: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().nullable().optional(),
  branch: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  profileName: z.string().nullable().optional(),
  modifiedFiles: z.array(z.string()).optional(),
  hasError: z.boolean().optional(),
  hasDiff: z.boolean().optional(),
  hasTool: z.boolean().optional(),
});
export type ScannedNativeSession = z.infer<typeof ScannedNativeSession>;

export const HistoryRoutes = {
  historySessions: "/api/history/sessions",
  historySearch: "/api/history/search",
  historyExport: "/api/history/export",
  historyStatus: "/api/history/status",
  historyReindex: "/api/history/reindex",
  agentSearch: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/search`,
  agentById: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}`,
} as const;
