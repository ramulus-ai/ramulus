// Shared contracts for Knowledge Sources (Global & Project dual-mode), Documents, and Spec.
// See docs/en/architecture/spec.md.
import { z } from "zod";
import { Id } from "./model.ts";

export const KnowledgeDomain = z.enum(["spec"]);
export type KnowledgeDomain = z.infer<typeof KnowledgeDomain>;

export const KnowledgeScope = z.enum(["project", "global_bound", "global_shared"]);
export type KnowledgeScope = z.infer<typeof KnowledgeScope>;

export const SpecMode = z.enum(["generic", "quick", "structured"]);
export type SpecMode = z.infer<typeof SpecMode>;

export const SpecStatus = z.enum(["draft", "review", "approved", "implementing", "verifying", "archived", "abandoned"]);
export type SpecStatus = z.infer<typeof SpecStatus>;

export const SpecCommentKind = z.enum(["question", "change_request", "decision", "note"]);
export type SpecCommentKind = z.infer<typeof SpecCommentKind>;

export const SpecCommentStatus = z.enum(["open", "resolved", "orphaned"]);
export type SpecCommentStatus = z.infer<typeof SpecCommentStatus>;

export const KnowledgeSourceConfig = z.object({
  /** Relative subfolder inside a project Workspace (when scope === "project"). */
  subPath: z.string().trim().max(512).default(""),
  /** Optional custom external Git Store root directory (when scope !== "project"). */
  externalStoreRoot: z.string().trim().max(2048).nullable().default(null),
  /** Optional explicit linked workspaces/projects for global_shared sources. */
  linkedWorkspaceIds: z.array(Id).max(32).default([]),
  linkedProjectIds: z.array(Id).max(32).default([]),
  /** Detected layout flavor for Spec sources (e.g. "ramulus", "openspec", "generic"). */
  layoutHint: z.string().max(64).nullable().default(null),
});
export type KnowledgeSourceConfig = z.infer<typeof KnowledgeSourceConfig>;

export const KnowledgeSource = z.object({
  id: Id,
  domain: KnowledgeDomain,
  scope: KnowledgeScope,
  hostId: Id,
  projectId: Id.nullable(),
  workspaceId: Id.nullable(),
  repoKey: z.string().max(64).nullable(),
  rootPath: z.string().min(1),
  label: z.string().trim().min(1).max(160),
  /** True when the underlying directory is backed by a Git repository (built-in or project). */
  gitBacked: z.boolean().default(false),
  config: KnowledgeSourceConfig.default(() => ({
    subPath: "",
    externalStoreRoot: null,
    linkedWorkspaceIds: [],
    linkedProjectIds: [],
    layoutHint: null,
  })),
  docCount: z.number().int().nonnegative().default(0),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type KnowledgeSource = z.infer<typeof KnowledgeSource>;

export const DocHeading = z.object({
  id: z.string().min(1),
  level: z.number().int().min(1).max(6),
  text: z.string(),
  line: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type DocHeading = z.infer<typeof DocHeading>;

export const DocTask = z.object({
  key: z.string().min(1),
  explicitId: z.string().nullable(),
  text: z.string(),
  checked: z.boolean(),
  line: z.number().int().positive(),
  indent: z.number().int().nonnegative(),
});
export type DocTask = z.infer<typeof DocTask>;

export const DocLink = z.object({
  raw: z.string(),
  targetPath: z.string().nullable(),
  fragment: z.string().nullable(),
  label: z.string(),
  kind: z.enum(["relative_doc", "wikilink", "code_anchor", "external"]),
  line: z.number().int().positive(),
  broken: z.boolean().default(false),
});
export type DocLink = z.infer<typeof DocLink>;

export const DocCodeAnchor = z.object({
  raw: z.string(),
  label: z.string(),
  targetWorkspaceId: Id.nullable().default(null),
  targetPath: z.string().min(1),
  lineStart: z.number().int().positive().nullable(),
  lineEnd: z.number().int().positive().nullable(),
  sourceLine: z.number().int().positive(),
  broken: z.boolean().default(false),
  reason: z.string().nullable().default(null),
});
export type DocCodeAnchor = z.infer<typeof DocCodeAnchor>;

export const DocSection = z.object({
  id: z.string(),
  heading: z.string(),
  level: z.number().int().min(0).max(6),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  content: z.string(),
});
export type DocSection = z.infer<typeof DocSection>;

export const DocMermaidBlock = z.object({
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  diagramType: z.string().nullable(),
  code: z.string(),
  valid: z.boolean(),
  error: z.string().nullable(),
});
export type DocMermaidBlock = z.infer<typeof DocMermaidBlock>;

export const DocEntrySummary = z.object({
  id: Id,
  sourceId: Id,
  relPath: z.string(),
  title: z.string(),
  contentSha256: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  wordCount: z.number().int().nonnegative(),
  readingMinutes: z.number().int().positive(),
  headings: z.array(DocHeading),
  tasks: z.array(DocTask),
  indexedAt: z.number().int(),
});
export type DocEntrySummary = z.infer<typeof DocEntrySummary>;

export const DocSearchHit = z.object({
  entryId: Id,
  sourceId: Id,
  domain: KnowledgeDomain,
  scope: KnowledgeScope,
  sourceLabel: z.string(),
  relPath: z.string(),
  title: z.string(),
  snippet: z.string(),
  score: z.number(),
  codeAnchors: z.array(DocCodeAnchor).default([]),
});
export type DocSearchHit = z.infer<typeof DocSearchHit>;

export const KnowledgeHistoryEntry = z.object({
  commit: z.string().min(1),
  shortCommit: z.string().min(1),
  subject: z.string(),
  timestamp: z.number().int(),
  author: z.string(),
  action: z.string().nullable(),
  agentId: z.string().nullable(),
  files: z.array(z.string()).default([]),
});
export type KnowledgeHistoryEntry = z.infer<typeof KnowledgeHistoryEntry>;

export const UnifiedDiffFile = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "deleted", "unchanged"]),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string(),
});
export type UnifiedDiffFile = z.infer<typeof UnifiedDiffFile>;

export const KnowledgePromotePreview = z.object({
  sourceId: Id,
  targetWorkspaceId: Id,
  targetSubPath: z.string(),
  files: z.array(UnifiedDiffFile),
  conflictPaths: z.array(z.string()),
});
export type KnowledgePromotePreview = z.infer<typeof KnowledgePromotePreview>;

// ── Spec contracts ────────────────────────────────────────────────────────────

export const SpecChangeFile = z.object({
  relPath: z.string(),
  role: z.enum(["spec", "proposal", "design", "delta", "tasks", "other"]),
  title: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  digest: z.string(),
  openComments: z.number().int().nonnegative().default(0),
});
export type SpecChangeFile = z.infer<typeof SpecChangeFile>;

export const SpecChange = z.object({
  id: Id,
  sourceId: Id,
  slug: z.string().min(1),
  mode: SpecMode,
  status: SpecStatus,
  segment: z.enum(["changes", "specs", "archive"]),
  title: z.string().min(1),
  relPath: z.string().min(1),
  primaryFile: z.string().min(1),
  linkedWorkspaceId: Id.nullable().default(null),
  linkedAgentIds: z.array(Id).default([]),
  coordinationId: Id.nullable().default(null),
  taskTotal: z.number().int().nonnegative().default(0),
  taskDone: z.number().int().nonnegative().default(0),
  openCommentCount: z.number().int().nonnegative().default(0),
  files: z.array(SpecChangeFile).default([]),
  archivedAt: z.number().int().nullable().default(null),
  archiveSummary: z.string().nullable().default(null),
  updatedAt: z.number().int(),
});
export type SpecChange = z.infer<typeof SpecChange>;

export const SpecCommentAnchor = z.object({
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  quote: z.string().min(1).max(2000),
  prefix: z.string().max(128).default(""),
  suffix: z.string().max(128).default(""),
});
export type SpecCommentAnchor = z.infer<typeof SpecCommentAnchor>;

export const SpecCommentMessage = z.object({
  id: Id,
  authorKind: z.enum(["human", "agent"]),
  authorId: z.string(),
  authorLabel: z.string(),
  body: z.string().min(1).max(8000),
  createdAt: z.number().int(),
});
export type SpecCommentMessage = z.infer<typeof SpecCommentMessage>;

export const SpecCommentThread = z.object({
  id: Id,
  sourceId: Id,
  relPath: z.string().min(1),
  changeId: Id.nullable(),
  status: SpecCommentStatus,
  kind: SpecCommentKind,
  anchor: SpecCommentAnchor,
  messages: z.array(SpecCommentMessage).min(1),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type SpecCommentThread = z.infer<typeof SpecCommentThread>;

export const SpecTaskLink = z.object({
  id: Id,
  sourceId: Id,
  changeId: Id,
  taskKey: z.string().min(1),
  relPath: z.string().min(1),
  lineNum: z.number().int().positive(),
  taskText: z.string(),
  checked: z.boolean(),
  agentId: Id.nullable(),
  workspaceId: Id.nullable(),
  coordinationId: Id.nullable(),
  assignmentId: Id.nullable(),
  status: z.enum(["pending", "running", "done", "failed"]),
  updatedAt: z.number().int(),
});
export type SpecTaskLink = z.infer<typeof SpecTaskLink>;

export const SpecValidationIssue = z.object({
  severity: z.enum(["info", "warning"]),
  code: z.string(),
  relPath: z.string().nullable(),
  line: z.number().int().positive().nullable(),
  message: z.string(),
});
export type SpecValidationIssue = z.infer<typeof SpecValidationIssue>;

export const SpecValidationReport = z.object({
  changeId: Id,
  ok: z.boolean(),
  suggestedStatus: SpecStatus.nullable(),
  issues: z.array(SpecValidationIssue),
  taskTotal: z.number().int().nonnegative(),
  taskDone: z.number().int().nonnegative(),
  openComments: z.number().int().nonnegative(),
});
export type SpecValidationReport = z.infer<typeof SpecValidationReport>;

export const SpecArchivePreview = z.object({
  changeId: Id,
  targetArchivePath: z.string(),
  deltaMerges: z.array(UnifiedDiffFile),
  linkedCommits: z.array(z.string()),
  linkedAgentIds: z.array(Id),
  warnings: z.array(z.string()),
});
export type SpecArchivePreview = z.infer<typeof SpecArchivePreview>;

export const SpecDocumentView = z.object({
  sourceId: Id,
  changeId: Id.nullable(),
  relPath: z.string(),
  title: z.string(),
  content: z.string(),
  digest: z.string(),
  headings: z.array(DocHeading),
  tasks: z.array(DocTask),
  links: z.array(DocLink),
  codeAnchors: z.array(DocCodeAnchor),
  mermaidBlocks: z.array(DocMermaidBlock),
  comments: z.array(SpecCommentThread),
  taskLinks: z.array(SpecTaskLink),
  workingCopyWorkspaceId: Id.nullable(),
  availableWorkingCopies: z.array(
    z.object({
      workspaceId: Id,
      name: z.string(),
      branch: z.string().nullable(),
      primary: z.boolean(),
    }),
  ),
});
export type SpecDocumentView = z.infer<typeof SpecDocumentView>;

export const SpecSourceTree = z.object({
  source: KnowledgeSource,
  changes: z.array(SpecChange),
  entries: z.array(DocEntrySummary),
});
export type SpecSourceTree = z.infer<typeof SpecSourceTree>;

export const KnowledgeRoutes = {
  sources: "/api/knowledge/sources",
  search: "/api/knowledge/search",
  sourceHistory: (sourceId: string) => `/api/knowledge/sources/${encodeURIComponent(sourceId)}/history`,
  sourcePromotePreview: (sourceId: string) => `/api/knowledge/sources/${encodeURIComponent(sourceId)}/promote-preview`,
  specTree: (sourceId: string) => `/api/spec/sources/${encodeURIComponent(sourceId)}/tree`,
  specChange: (changeId: string) => `/api/spec/changes/${encodeURIComponent(changeId)}`,
  specDoc: (sourceId: string) => `/api/spec/sources/${encodeURIComponent(sourceId)}/doc`,
  specValidate: (changeId: string) => `/api/spec/changes/${encodeURIComponent(changeId)}/validate`,
  specArchivePreview: (changeId: string) => `/api/spec/changes/${encodeURIComponent(changeId)}/archive-preview`,
  specComments: "/api/spec/comments",
} as const;
