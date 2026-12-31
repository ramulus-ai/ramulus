// Incremental SQLite FTS5 trigram indexer for Ramulus conversations (`conv_fts_docs` + `conv_fts`).
// Enforces ANSI stripping, data-URI stripping, bounded truncation, and credential redaction
// before any text enters the search index. Never invoked from `Repo.checkpointItem()`.
import { redact, stripAnsi } from "@ramulus/agents";
import {
  type Agent,
  degradeRamulusMarkup,
  extractGenuiDirectives,
  extractGenuiFences,
  type HistoryMatchField,
  type Item,
} from "@ramulus/core";
import type { Db } from "../../storage/db.ts";
import type { HistoryIndexerHook, Repo } from "../../storage/repo.ts";

const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const EXTRA_SECRET_TOKENS_RE = /\b(gh[sur]_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,})\b/gu;
const DATA_URI_RE = /data:[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}/gu;

const TOOL_OUTPUT_HEAD_CHARS = 1_536;
const TOOL_OUTPUT_TAIL_CHARS = 768;
const TOOL_DIFF_MAX_CHARS = 1_536;
const REASONING_MAX_CHARS = 3_072;
const CARRIED_CONTEXT_AUX_MAX_CHARS = 1_536;
const MESSAGE_MAX_CHARS = 32 * 1024;
const REINDEX_CHUNK_SIZE = 200;
const REINDEX_SLICE_MS = 20;
const BUSY_REINDEX_SLICE_MS = 5;
const BUSY_REINDEX_ROWS = 32;

function hashIndexedText(title: string, meta: string, content: string, aux: string): string {
  // Fast non-cryptographic 64-bit pair (two FNV-1a lanes) for O(1) unchanged-doc detection without storing full bodies.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    h1 ^= 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= 0xfe;
    h2 = Math.imul(h2, 0x85ebca6b);
  };
  feed(title);
  feed(meta);
  feed(content);
  feed(aux);
  return `${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${title.length}:${meta.length}:${content.length}:${aux.length}`;
}

/** Strips ANSI escapes, oversized base64 data URIs, and redacts credentials / private keys. */
export function sanitizeHistoryText(raw: string): string {
  if (!raw) return "";
  let text = raw;
  if (text.includes("\x1b") || text.includes("\u009b")) {
    text = stripAnsi(text);
  }
  if (text.includes(";base64,")) {
    text = text.replace(DATA_URI_RE, "[DATA_URI_OMITTED]");
  }
  text = redact(text);
  if (text.includes("PRIVATE KEY-----")) {
    text = text.replace(PRIVATE_KEY_BLOCK_RE, "[REDACTED PRIVATE KEY]");
  }
  if (text.includes("_")) {
    text = text.replace(EXTRA_SECRET_TOKENS_RE, "[REDACTED]");
  }
  return text;
}

export function capChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function capHeadTail(
  value: string,
  headChars = TOOL_OUTPUT_HEAD_CHARS,
  tailChars = TOOL_OUTPUT_TAIL_CHARS,
): string {
  if (value.length <= headChars + tailChars + 32) return value;
  return `${value.slice(0, headChars)}\n…[truncated]…\n${value.slice(value.length - tailChars)}`;
}

function joinParts(parts: readonly (string | null | undefined)[]): string {
  const cleaned: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const trimmed = part.trim();
    if (trimmed) cleaned.push(trimmed);
  }
  return cleaned.join(" ");
}

function cleanLabel(raw: string | null | undefined, maxChars = 160): string | null {
  if (!raw) return null;
  const cleaned = sanitizeHistoryText(raw).replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  return capChars(cleaned, maxChars);
}

export interface ExtractedItemDoc {
  action: "upsert" | "delete" | "skip";
  fieldHint?: HistoryMatchField;
  contextLabel?: string | null;
  title?: string;
  meta?: string;
  content?: string;
  aux?: string;
}

/**
 * Extracts sanitized, bounded FTS5 columns for all 18 `Item` kinds per History & Search Spec §5.2.
 * Streaming items and running `tool_call`s are skipped until finalized.
 */
export function extractItemSearchDoc(item: Item): ExtractedItemDoc {
  switch (item.kind) {
    case "user_message": {
      const content = capChars(sanitizeHistoryText(item.text), MESSAGE_MAX_CHARS);
      const metaParts: string[] = [];
      for (const m of item.mentions) {
        if (m.ref) metaParts.push(m.ref);
        if (m.label && m.label !== m.ref) metaParts.push(m.label);
      }
      for (const att of item.attachments ?? []) {
        if (att.name) metaParts.push(att.name);
        if (att.sourcePath) metaParts.push(att.sourcePath);
      }
      const meta = sanitizeHistoryText(joinParts(metaParts));
      if (!content && !meta) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "user",
        contextLabel: item.attachments?.[0]?.name ?? item.mentions[0]?.ref ?? null,
        title: "",
        meta,
        content,
        aux: "",
      };
    }

    case "agent_message": {
      if (item.streaming) return { action: "skip" };
      const fences = item.text.includes("```") || item.text.includes("~~~") ? extractGenuiFences(item.text) : [];
      const rawContent = fences.length > 0 ? degradeRamulusMarkup(item.text, "plain") : item.text;
      const content = capChars(sanitizeHistoryText(rawContent), MESSAGE_MAX_CHARS);
      const metaParts: string[] = [];
      for (const f of fences) {
        if (f.title) metaParts.push(f.title);
        if (f.summary) metaParts.push(f.summary);
        if (f.plainText) metaParts.push(f.plainText);
      }
      const meta = metaParts.length > 0 ? capChars(sanitizeHistoryText(joinParts(metaParts)), 4096) : "";
      if (!content && !meta) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "assistant",
        contextLabel: null,
        title: "",
        meta,
        content,
        aux: "",
      };
    }

    case "reasoning": {
      if (item.streaming) return { action: "skip" };
      const aux = capChars(sanitizeHistoryText(item.text), REASONING_MAX_CHARS);
      if (!aux) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "reasoning",
        contextLabel: null,
        title: "",
        meta: "",
        content: "",
        aux,
      };
    }

    case "tool_call": {
      if (item.status === "running") return { action: "skip" };
      const title = capChars(sanitizeHistoryText(item.title), 512);
      const pathSet = new Set<string>();
      for (const loc of item.locations) {
        if (loc.path.trim()) pathSet.add(loc.path.trim());
      }
      for (const diff of item.diffs) {
        if (diff.path.trim()) pathSet.add(diff.path.trim());
      }
      const paths = [...pathSet];
      const meta = sanitizeHistoryText(joinParts([item.toolKind, ...paths]));

      const diffParts: string[] = [];
      for (const diff of item.diffs) {
        const header = `${diff.changeKind ?? "edit"} ${diff.path}`;
        if (diff.patch && diff.patch.trim()) {
          diffParts.push(`${header}\n${diff.patch.trim()}`);
        } else {
          const snippetParts: string[] = [header];
          if (diff.oldText) snippetParts.push(capChars(diff.oldText, 800));
          if (diff.newText) snippetParts.push(capChars(diff.newText, 800));
          diffParts.push(snippetParts.join("\n"));
        }
      }
      const content =
        diffParts.length > 0 ? capChars(sanitizeHistoryText(diffParts.join("\n\n")), TOOL_DIFF_MAX_CHARS) : "";
      // Skip raw file-content / grep dumps from successful `read`/`search` tools so noisy source dumps
      // do not bloat trigram posting lists; file paths remain indexed in `title` and `meta`.
      const skipReadSearchAux =
        (item.toolKind === "read" || item.toolKind === "search") &&
        item.status !== "failed" &&
        (item.exitCode === null || item.exitCode === 0);
      const aux = item.output && !skipReadSearchAux ? sanitizeHistoryText(capHeadTail(item.output)) : "";
      if (!title && !meta && !content && !aux) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: item.diffs.length > 0 ? "diff" : "tool",
        contextLabel: cleanLabel(item.diffs[0]?.path ?? item.locations[0]?.path ?? item.title),
        title: capChars(title, 256),
        meta: capChars(meta, 1024),
        content,
        aux,
      };
    }

    case "error": {
      const meta = sanitizeHistoryText(item.code);
      const content = capChars(sanitizeHistoryText(item.message), MESSAGE_MAX_CHARS);
      if (!meta && !content) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "error",
        contextLabel: cleanLabel(item.code),
        title: "",
        meta,
        content,
        aux: "",
      };
    }

    case "agent_report": {
      const title = capChars(sanitizeHistoryText(item.summary), 200);
      const metaParts: string[] = [];
      for (const art of item.artifacts) {
        if (art.label) metaParts.push(art.label);
        if (art.ref) metaParts.push(art.ref);
      }
      const contentParts: string[] = [item.summary];
      for (const finding of item.findings) {
        contentParts.push(`${finding.title}: ${finding.detail}`);
      }
      if (item.nextAction) contentParts.push(item.nextAction);
      const meta = sanitizeHistoryText(joinParts(metaParts));
      const content = capChars(sanitizeHistoryText(contentParts.join("\n")), MESSAGE_MAX_CHARS);
      if (!title && !meta && !content) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "report",
        contextLabel: item.status,
        title,
        meta,
        content,
        aux: "",
      };
    }

    case "note": {
      const content = capChars(sanitizeHistoryText(item.text), MESSAGE_MAX_CHARS);
      if (!content) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "note",
        contextLabel: null,
        title: "",
        meta: "",
        content,
        aux: "",
      };
    }

    case "question": {
      const parts: string[] = [];
      for (const q of item.questions) {
        if (q.header) parts.push(q.header);
        if (q.prompt) parts.push(q.prompt);
        const ans = item.answers?.[q.id];
        if (ans && ans.length > 0) parts.push(ans.join(", "));
      }
      const content = capChars(sanitizeHistoryText(parts.join("\n")), MESSAGE_MAX_CHARS);
      if (!content) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "note",
        contextLabel: cleanLabel(item.questions[0]?.header ?? null),
        title: "",
        meta: "",
        content,
        aux: "",
      };
    }

    case "cross_question": {
      const content = capChars(sanitizeHistoryText(joinParts([item.question, item.reply])), MESSAGE_MAX_CHARS);
      if (!content) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "note",
        contextLabel: null,
        title: "",
        meta: "",
        content,
        aux: "",
      };
    }

    case "plan": {
      const content = capChars(
        sanitizeHistoryText(
          item.entries
            .map((e) => e.text)
            .filter(Boolean)
            .join("\n"),
        ),
        MESSAGE_MAX_CHARS,
      );
      if (!content) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "note",
        contextLabel: "plan",
        title: "",
        meta: "",
        content,
        aux: "",
      };
    }

    case "delegation": {
      const title = capChars(sanitizeHistoryText(item.title), 240);
      const meta = sanitizeHistoryText(joinParts([item.profile, item.executor, item.branch, item.hostName]));
      if (!title && !meta) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "objective",
        contextLabel: cleanLabel(item.branch ?? item.executor),
        title,
        meta,
        content: "",
        aux: "",
      };
    }

    case "worktree_op": {
      const title = capChars(sanitizeHistoryText(joinParts([item.opKind, item.branch])), 240);
      const meta = sanitizeHistoryText(joinParts([item.branch, item.targetPath, ...item.conflictedFiles]));
      const content = item.message ? capChars(sanitizeHistoryText(item.message), 2048) : "";
      if (!title && !meta && !content) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "branch",
        contextLabel: cleanLabel(item.branch ?? item.targetPath),
        title,
        meta,
        content,
        aux: "",
      };
    }

    case "computer_activity": {
      const title = capChars(sanitizeHistoryText(item.targetLabel), 240);
      const meta = sanitizeHistoryText(joinParts([item.appName, item.lastAction]));
      if (!title && !meta) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "tool",
        contextLabel: cleanLabel(item.appName ?? item.targetLabel),
        title,
        meta,
        content: "",
        aux: "",
      };
    }

    case "carried_context": {
      if (item.switchMeta) {
        if (item.deliveryStatus === "pending") return { action: "delete" };
        const meta = sanitizeHistoryText(joinParts([item.switchMeta.fromExecutor, item.switchMeta.toExecutor]));
        if (!meta) return { action: "skip" };
        return {
          action: "upsert",
          fieldHint: "note",
          contextLabel: `${item.switchMeta.fromExecutor} → ${item.switchMeta.toExecutor}`,
          title: "",
          meta,
          content: "",
          aux: "",
        };
      }
      const title = capChars(sanitizeHistoryText(item.bundle.sourceTitle), 240);
      const meta = sanitizeHistoryText(
        joinParts([
          item.bundle.sourceWorkspaceName,
          item.bundle.sourceBranch,
          ...item.bundle.modifiedFiles,
          ...item.bundle.referencedFiles,
        ]),
      );
      const aux = capChars(
        sanitizeHistoryText(capChars(item.bundle.markdown, CARRIED_CONTEXT_AUX_MAX_CHARS)),
        CARRIED_CONTEXT_AUX_MAX_CHARS,
      );
      if (!title && !meta && !aux) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "objective",
        contextLabel: cleanLabel(item.bundle.sourceTitle),
        title,
        meta,
        content: "",
        aux,
      };
    }

    case "follow_up": {
      if (item.status === "withdrawn" || item.status === "admitted" || item.action === "compact") {
        return { action: "delete" };
      }
      const metaParts = [
        item.text,
        ...item.mentions.map((m) => m.ref),
        ...(item.attachments?.map((a) => a.name) ?? []),
      ];
      const meta = capChars(sanitizeHistoryText(joinParts(metaParts)), 2048);
      if (!meta) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "user",
        contextLabel: null,
        title: "",
        meta,
        content: "",
        aux: "",
      };
    }

    case "permission_request":
      // Permission prompts are transient approvals and should not leave records in history search.
      return { action: "delete" };

    case "fork_marker": {
      const meta = capChars(sanitizeHistoryText(item.sourceTitle), 240);
      if (!meta) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "note",
        contextLabel: cleanLabel(item.sourceTitle),
        title: "",
        meta,
        content: "",
        aux: "",
      };
    }

    case "subagent": {
      if (item.status === "running") return { action: "skip" };
      const title = capChars(sanitizeHistoryText(item.title), 240);
      const meta = item.summary ? capChars(sanitizeHistoryText(item.summary), 1024) : "";
      if (!title && !meta) return { action: "skip" };
      return {
        action: "upsert",
        fieldHint: "tool",
        contextLabel: cleanLabel(item.title),
        title,
        meta,
        content: "",
        aux: "",
      };
    }

    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

interface ConvFtsDocRow {
  docKey: string;
  agentId: string;
  workspaceId: string;
  turnId: string | null;
  turnIdx: number | null;
  itemId: string | null;
  kind: string;
  fieldHint: HistoryMatchField;
  contextLabel: string | null;
  createdAt: number;
  title: string;
  meta: string;
  content: string;
  aux: string;
}

export interface FtsRepair {
  detail: string;
  /** Run only in the Host writer transaction that starts a fresh rebuild. */
  prepare: () => void;
}

export interface ConversationSearchIndexerOptions {
  db: Db;
  repo: Repo;
  now?: () => number;
  fts?: {
    hint: () => "empty" | "present" | "suspect";
    probe: (signal: AbortSignal) => Promise<FtsRepair | null>;
  };
  hasInteractiveWork?: () => boolean;
  withBlockingCall?: <T>(label: string, fn: () => T) => T;
  onIndexHealth?: (event: { code: "fts_error" | "fts_repaired" | "fts_repair_failed"; detail: string }) => void;
}

const FTS_AUTO_REPAIR_WINDOW_MS = 60 * 60_000;
const FTS_AUTO_REPAIR_MAX_PER_WINDOW = 2;
const FTS_VERIFIED_AT = "history_fts_verified_at";
const FTS_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const FTS_MISSED_WRITES = "history_fts_missed_writes";
const MAX_REPLAY_DOCS = 32;
type MissedWrites = string[] | "rebuild";

export class ConversationSearchIndexer {
  private readonly db: Db;
  private readonly repo: Repo;
  private readonly now: () => number;
  private readonly fts?: ConversationSearchIndexerOptions["fts"];
  private readonly hasInteractiveWork: () => boolean;
  private readonly withBlockingCall: NonNullable<ConversationSearchIndexerOptions["withBlockingCall"]>;
  private integrityCheck: { controller: AbortController; retry: boolean } | null = null;
  private readonly onIndexHealth?: ConversationSearchIndexerOptions["onIndexHealth"];
  private reindexing = false;
  private reindexPromise: Promise<number> | null = null;
  private lastReindexAt: number | null = null;
  private lastError: string | null = null;
  private disposed = false;
  private repairTimer: ReturnType<typeof setTimeout> | null = null;
  private bgReindexTimer: ReturnType<typeof setTimeout> | null = null;
  private repairAttempts: number[] = [];
  /** Bounded cache of indexed agent_meta fingerprints so state/unread flips skip 4+ SQLite queries. */
  private readonly agentMetaFingerprints = new Map<string, string>();
  private static readonly MAX_META_FINGERPRINTS = 2_000;

  private agentMetaFingerprint(agent: Agent): string {
    return `${agent.workspaceId}\0${agent.title}\0${agent.executor}\0${agent.model ?? ""}\0${agent.profile ?? ""}\0${agent.assignmentId ?? ""}`;
  }

  private rememberAgentMetaFingerprint(agent: Agent): void {
    if (
      !this.agentMetaFingerprints.has(agent.id) &&
      this.agentMetaFingerprints.size >= ConversationSearchIndexer.MAX_META_FINGERPRINTS
    ) {
      const oldest = this.agentMetaFingerprints.keys().next().value;
      if (oldest !== undefined) this.agentMetaFingerprints.delete(oldest);
    }
    this.agentMetaFingerprints.set(agent.id, this.agentMetaFingerprint(agent));
  }

  constructor(options: ConversationSearchIndexerOptions) {
    this.db = options.db;
    this.repo = options.repo;
    this.now = options.now ?? Date.now;
    this.fts = options.fts;
    this.hasInteractiveWork = options.hasInteractiveWork ?? (() => false);
    this.withBlockingCall = options.withBlockingCall ?? ((_, fn) => fn());
    this.onIndexHealth = options.onIndexHealth;
    try {
      this.purgePermissionRequestDocs();
    } catch (error) {
      this.handleIndexHookError("startup_purge", error);
    }
  }

  /**
   * Executes an incremental FTS5 write behind a SQLite SAVEPOINT so a corrupted derived FTS5
   * virtual table NEVER rolls back primary `saveAgent`/`saveItem` writes.
   */
  private runIsolatedHook(label: string, affected: string | readonly Item[], fn: () => void): void {
    if (this.disposed) return;
    if (this.db.inTransaction) {
      this.db.exec("SAVEPOINT ramulus_conv_fts_hook");
      try {
        fn();
        this.db.exec("RELEASE SAVEPOINT ramulus_conv_fts_hook");
      } catch (error) {
        try {
          this.db.exec("ROLLBACK TO SAVEPOINT ramulus_conv_fts_hook");
          this.db.exec("RELEASE SAVEPOINT ramulus_conv_fts_hook");
        } catch {
          // Ignore secondary savepoint cleanup errors
        }
        this.handleIndexHookError(label, error, affected);
      }
      return;
    }
    try {
      fn();
    } catch (error) {
      this.handleIndexHookError(label, error, affected);
    }
  }

  /** Ignore user query syntax and transient read failures. A broken index can fail before its next write. */
  reportSearchError(error: unknown): void {
    if (!(error instanceof Error) || this.disposed || this.repairTimer) return;
    const code = (error as { code?: string }).code;
    if (
      code === "SQLITE_CORRUPT_VTAB" ||
      code === "SQLITE_CORRUPT" ||
      (code === "SQLITE_ERROR" && /^no such table: (?:main\.)?conv_fts(?:_aux)?$/.test(error.message))
    ) {
      this.handleIndexHookError("search", error);
    }
  }

  private handleIndexHookError(label: string, error: unknown, affected?: string | readonly Item[]): void {
    const detail = `${label}: ${error instanceof Error ? error.message : String(error)}`;
    try {
      this.repo.deleteKv(FTS_VERIFIED_AT);
      // A rolled-back hook leaves both the metadata and the postings unchanged,
      // so a structural check alone cannot find the missed edit. Keep only IDs
      // in the original transaction and replay from the latest committed rows.
      if (affected !== undefined) {
        const prior = this.repo.getKv<MissedWrites>(FTS_MISSED_WRITES);
        if (prior !== "rebuild") {
          const keys = new Set(prior);
          if (typeof affected === "string") keys.add(affected);
          else {
            for (const item of affected) {
              keys.add(`item:${item.id}`);
              if (keys.size > MAX_REPLAY_DOCS) break;
            }
          }
          this.repo.setKv(FTS_MISSED_WRITES, keys.size > MAX_REPLAY_DOCS ? "rebuild" : [...keys]);
        }
      }
    } catch {
      // The enclosing transaction must still be able to commit the original item.
    }
    this.lastError = detail;
    this.onIndexHealth?.({ code: "fts_error", detail });
    this.scheduleAutoRepair();
  }

  private replayMissedWrites(keys: string[]): void {
    this.db.transaction(() => {
      for (const key of keys) {
        if (key.startsWith("agent:")) {
          const agent = this.repo.agent(key.slice(6));
          if (agent) this.indexAgentMeta(agent);
          else this.deleteDocByKey(key);
        } else if (key.startsWith("item:")) {
          const item = this.repo.item(key.slice(5));
          if (item) this.indexItem(item);
          else this.deleteDocByKey(key);
        }
      }
      this.repo.deleteKv(FTS_MISSED_WRITES);
    })();
  }

  private hasRepairBudget(): boolean {
    const now = this.now();
    this.repairAttempts = this.repairAttempts.filter((ts) => ts <= now && now - ts < FTS_AUTO_REPAIR_WINDOW_MS);
    return this.repairAttempts.length < FTS_AUTO_REPAIR_MAX_PER_WINDOW;
  }

  private scheduleAutoRepair(): void {
    if (this.disposed || !this.fts || this.repairTimer || this.reindexing || this.bgReindexTimer) return;
    // A write can fail after the reader opened its snapshot. Coalesce those
    // failures into one bounded follow-up unless this scan rebuilds the index.
    if (this.integrityCheck) {
      this.integrityCheck.retry = true;
      return;
    }
    if (!this.hasRepairBudget()) return;
    this.repairTimer = setTimeout(() => {
      this.repairTimer = null;
      if (this.disposed) return;
      void this.checkIntegrity("fault");
    }, 50);
    this.repairTimer.unref?.();
  }

  private needsMaintenance(): boolean {
    const hint = this.fts?.hint();
    if (hint === "suspect") return true;
    if (hint === "empty" || this.hasInteractiveWork()) return false;
    const verified = this.repo.getKv<number>(FTS_VERIFIED_AT);
    const now = this.now();
    return typeof verified !== "number" || verified <= 0 || verified > now || now - verified >= FTS_CHECK_INTERVAL_MS;
  }

  /** Startup and the ten-minute maintenance loop share the same gate. */
  async checkIntegrity(trigger: "maintenance" | "fault"): Promise<void> {
    if (!this.fts || this.disposed || this.reindexing || this.integrityCheck || this.bgReindexTimer) return;
    if (this.repairTimer || !this.hasRepairBudget()) return;
    const check = { controller: new AbortController(), retry: false };
    const { signal } = check.controller;
    this.integrityCheck = check;
    try {
      const missed = this.repo.getKv<MissedWrites>(FTS_MISSED_WRITES);
      const interrupted = this.repo.getKv("history_reindex_needed") === 1;
      if (trigger === "maintenance" && !interrupted && !missed && !this.needsMaintenance()) return;
      if (trigger === "fault" || this.lastError || missed || interrupted) this.repairAttempts.push(this.now());
      const repair = await this.fts.probe(signal);
      if (signal.aborted) return;
      this.integrityCheck = null;
      if (repair || missed === "rebuild" || interrupted) {
        check.retry = false;
        await this.reindexAll(repair ?? undefined);
        if (this.lastError) return;
      } else {
        if (check.retry) return;
        if (missed) this.replayMissedWrites(missed);
        this.repo.setKv(FTS_VERIFIED_AT, this.now());
      }
      if (this.disposed || (trigger === "maintenance" && !repair && !missed && !interrupted && !this.lastError)) return;
      this.lastError = null;
      this.onIndexHealth?.({
        code: "fts_repaired",
        detail:
          repair?.detail ?? (missed || interrupted ? "Recovered missed history writes" : "History indexes verified"),
      });
    } catch (err) {
      if (signal.aborted || this.disposed) return;
      const detail = err instanceof Error ? err.message : String(err);
      this.lastError = detail;
      this.onIndexHealth?.({ code: "fts_repair_failed", detail });
    } finally {
      if (this.integrityCheck === check) this.integrityCheck = null;
      if (check.retry && !signal.aborted) this.scheduleAutoRepair();
    }
  }

  /** A crash invalidates the last successful check even if this boot is too busy to run another. */
  startMaintenance(wasCleanShutdown: boolean, delayMs = 1_500): void {
    if (this.disposed || this.reindexing || this.reindexPromise || this.bgReindexTimer) return;
    if (!wasCleanShutdown) this.repo.deleteKv(FTS_VERIFIED_AT);
    if (this.repo.getKv("history_reindex_needed") !== 1) return;
    this.bgReindexTimer = setTimeout(() => {
      this.bgReindexTimer = null;
      if (this.disposed) return;
      void this.reindexAll().catch((err) => {
        console.error("[history:fts] background reindex failed:", err);
      });
    }, delayMs);
    this.bgReindexTimer.unref?.();
  }

  /** Removes any legacy indexed `permission_request` rows so approval prompts leave no search trace. */
  purgePermissionRequestDocs(): number {
    const rows = this.db
      .stmt<[], { rowid: number; has_primary: number; has_aux: number }>(
        "SELECT rowid, has_primary, has_aux FROM conv_fts_docs WHERE kind = 'permission_request'",
      )
      .all();
    if (rows.length === 0) return 0;
    const remove = () => {
      const delPrimary = this.db.stmt<[number]>("DELETE FROM conv_fts WHERE rowid = ?");
      const delAux = this.db.stmt<[number]>("DELETE FROM conv_fts_aux WHERE rowid = ?");
      const delDoc = this.db.stmt<[number]>("DELETE FROM conv_fts_docs WHERE rowid = ?");
      for (const row of rows) {
        if (row.has_primary) delPrimary.run(row.rowid);
        if (row.has_aux) delAux.run(row.rowid);
        delDoc.run(row.rowid);
      }
    };
    if (this.db.inTransaction) remove();
    else this.db.transaction(remove)();
    return rows.length;
  }

  /** Creates a `Repo` hook that incrementally indexes finalized items and agents. */
  createRepoHook(): HistoryIndexerHook {
    return {
      onAgentSaved: (agent) => {
        if (this.agentMetaFingerprints.get(agent.id) === this.agentMetaFingerprint(agent)) {
          return;
        }
        this.runIsolatedHook("onAgentSaved", `agent:${agent.id}`, () => this.indexAgentMeta(agent));
      },
      onItemSaved: (item) => {
        // Fast skip BEFORE opening a SQLite SAVEPOINT on high-frequency streaming/running writes.
        if ((item.kind === "agent_message" || item.kind === "reasoning") && item.streaming) {
          return;
        }
        if (item.kind === "tool_call" && item.status === "running") {
          return;
        }
        this.runIsolatedHook("onItemSaved", `item:${item.id}`, () => this.indexItem(item));
      },
      onItemsSaved: (items) => {
        const indexable = items.filter((item) => {
          if ((item.kind === "agent_message" || item.kind === "reasoning") && item.streaming) return false;
          if (item.kind === "tool_call" && item.status === "running") return false;
          return true;
        });
        if (indexable.length === 0) return;
        this.runIsolatedHook("onItemsSaved", indexable, () => {
          for (const item of indexable) this.indexItem(item);
        });
      },
      onItemDeleted: (_agentId, itemId) => {
        this.runIsolatedHook("onItemDeleted", `item:${itemId}`, () => {
          const docKey = `item:${itemId}`;
          if (this.db.inTransaction) this.deleteDocByKey(docKey);
          else this.db.transaction(() => this.deleteDocByKey(docKey))();
        });
      },
    };
  }

  /** Deletes an existing contentless FTS5 row cleanly before removal/re-insertion. */
  private deleteDocByKey(docKey: string): void {
    const prev = this.db
      .stmt<[string], { rowid: number; has_primary: number; has_aux: number }>(
        "SELECT rowid, has_primary, has_aux FROM conv_fts_docs WHERE doc_key = ?",
      )
      .get(docKey);
    if (!prev) return;
    if (prev.has_primary) {
      this.db.stmt<[number]>("DELETE FROM conv_fts WHERE rowid = ?").run(prev.rowid);
    }
    if (prev.has_aux) {
      this.db.stmt<[number]>("DELETE FROM conv_fts_aux WHERE rowid = ?").run(prev.rowid);
    }
    this.db.stmt<[number]>("DELETE FROM conv_fts_docs WHERE rowid = ?").run(prev.rowid);
  }

  private upsertDoc(doc: ConvFtsDocRow): void {
    const storedTitle = capChars(doc.title, 256);
    const storedMeta = capChars(doc.meta, 1024);
    const hasPrimary = storedTitle.length > 0 || storedMeta.length > 0 || doc.content.length > 0 ? 1 : 0;
    const hasAux = doc.aux.length > 0 ? 1 : 0;
    const textHash = hashIndexedText(storedTitle, storedMeta, doc.content, doc.aux);

    const apply = () => {
      const prev = this.db
        .stmt<
          [string],
          {
            rowid: number;
            workspace_id: string;
            field_hint: string;
            context_label: string | null;
            created_at: number;
            text_hash: string;
            has_primary: number;
            has_aux: number;
          }
        >(
          "SELECT rowid, workspace_id, field_hint, context_label, created_at, text_hash, has_primary, has_aux FROM conv_fts_docs WHERE doc_key = ?",
        )
        .get(doc.docKey);
      if (
        prev &&
        prev.workspace_id === doc.workspaceId &&
        prev.field_hint === doc.fieldHint &&
        prev.context_label === doc.contextLabel &&
        prev.text_hash === textHash &&
        prev.has_primary === hasPrimary &&
        prev.has_aux === hasAux
      ) {
        if (prev.created_at !== doc.createdAt) {
          this.db
            .stmt<[number, number]>("UPDATE conv_fts_docs SET created_at = ? WHERE rowid = ?")
            .run(doc.createdAt, prev.rowid);
        }
        return;
      }
      if (prev) {
        if (prev.has_primary) {
          this.db.stmt<[number]>("DELETE FROM conv_fts WHERE rowid = ?").run(prev.rowid);
        }
        if (prev.has_aux) {
          this.db.stmt<[number]>("DELETE FROM conv_fts_aux WHERE rowid = ?").run(prev.rowid);
        }
        this.db.stmt<[number]>("DELETE FROM conv_fts_docs WHERE rowid = ?").run(prev.rowid);
      }
      const inserted = this.db
        .stmt<
          [
            string,
            string,
            string,
            string | null,
            number | null,
            string | null,
            string,
            string,
            string | null,
            number,
            string,
            string,
            string,
            number,
            number,
          ]
        >(
          `INSERT INTO conv_fts_docs
             (doc_key, agent_id, workspace_id, turn_id, turn_idx, item_id, kind, field_hint, context_label, created_at, title, meta, text_hash, has_primary, has_aux)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          doc.docKey,
          doc.agentId,
          doc.workspaceId,
          doc.turnId,
          doc.turnIdx,
          doc.itemId,
          doc.kind,
          doc.fieldHint,
          doc.contextLabel,
          doc.createdAt,
          storedTitle,
          storedMeta,
          textHash,
          hasPrimary,
          hasAux,
        );
      const rowid = Number(inserted.lastInsertRowid);
      if (hasPrimary) {
        this.db
          .stmt<[number, string, string, string]>(
            "INSERT INTO conv_fts(rowid, title, meta, content) VALUES (?, ?, ?, ?)",
          )
          .run(rowid, storedTitle, storedMeta, doc.content);
      }
      if (hasAux) {
        this.db.stmt<[number, string]>("INSERT INTO conv_fts_aux(rowid, aux) VALUES (?, ?)").run(rowid, doc.aux);
      }
    };
    if (this.db.inTransaction) apply();
    else this.db.transaction(apply)();
  }

  /** Indexes (or updates) the virtual `agent_meta` document for an Agent. */
  indexAgentMeta(agent: Agent): void {
    const ws = this.repo.workspace(agent.workspaceId);
    const project = ws ? this.repo.project(ws.projectId) : null;
    const assignment = agent.assignmentId ? this.repo.assignment(agent.assignmentId) : null;

    const title = capChars(sanitizeHistoryText(agent.title), 512);
    const meta = capChars(
      sanitizeHistoryText(
        joinParts([
          project?.name,
          ws?.name,
          ws?.branch,
          agent.executor,
          agent.model,
          agent.profile,
          assignment?.context.objective,
        ]),
      ),
      4096,
    );

    this.upsertDoc({
      docKey: `agent:${agent.id}`,
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      turnId: null,
      turnIdx: null,
      itemId: null,
      kind: "agent_meta",
      fieldHint: "title",
      contextLabel: ws?.branch ?? null,
      createdAt: agent.updatedAt || agent.createdAt,
      title,
      meta,
      content: "",
      aux: "",
    });
    this.rememberAgentMetaFingerprint(agent);
  }

  /** Indexes (or deletes if withdrawn) a single finalized conversation `Item`. */
  indexItem(item: Item, turnIndex?: number | null, workspaceIdOverride?: string | null): void {
    const extracted = extractItemSearchDoc(item);
    const docKey = `item:${item.id}`;
    if (extracted.action === "skip") return;
    if (extracted.action === "delete") {
      if (this.db.inTransaction) this.deleteDocByKey(docKey);
      else this.db.transaction(() => this.deleteDocByKey(docKey))();
      return;
    }

    const workspaceId =
      workspaceIdOverride ??
      this.db.stmt<[string], { workspace_id: string }>("SELECT workspace_id FROM agents WHERE id = ?").get(item.agentId)
        ?.workspace_id ??
      null;
    if (!workspaceId) return;
    const resolvedTurnIdx =
      turnIndex !== undefined
        ? turnIndex
        : (this.db.stmt<[string], { idx: number }>("SELECT idx FROM turns WHERE id = ?").get(item.turnId)?.idx ?? null);

    let enrichedMeta = extracted.meta ?? "";
    if (item.kind === "agent_message" && !item.streaming && item.text.includes("::genui{")) {
      const directives = extractGenuiDirectives(item.text);
      if (directives.length > 0) {
        const metaParts: string[] = enrichedMeta ? [enrichedMeta] : [];
        for (const d of directives) {
          const row = this.db
            .stmt<[string], { title: string; summary: string | null }>(
              "SELECT title, summary FROM genui_surfaces WHERE id = ? LIMIT 1",
            )
            .get(d.id);
          if (row?.title) metaParts.push(row.title);
          else if (d.title) metaParts.push(d.title);
          if (row?.summary) metaParts.push(row.summary);
        }
        enrichedMeta = capChars(sanitizeHistoryText(joinParts(metaParts)), 4096);
      }
    }

    this.upsertDoc({
      docKey,
      agentId: item.agentId,
      workspaceId,
      turnId: item.turnId,
      turnIdx: resolvedTurnIdx,
      itemId: item.id,
      kind: item.kind,
      fieldHint: extracted.fieldHint ?? "note",
      contextLabel: extracted.contextLabel ?? null,
      createdAt: item.createdAt,
      title: extracted.title ?? "",
      meta: enrichedMeta,
      content: extracted.content ?? "",
      aux: extracted.aux ?? "",
    });
  }

  /** Rebuild the derived indexes and promoted counters in short, resumable transactions. */
  reindexAll(repair?: FtsRepair): Promise<number> {
    if (this.reindexPromise) return this.reindexPromise;
    // A manual or post-migration rebuild supersedes any older read snapshot.
    this.integrityCheck?.controller.abort();
    this.cancelScheduledRepairs();
    this.reindexing = true;
    this.lastError = null;
    this.repo.delta({
      type: "history.index.updated",
      scope: "ramulus",
      indexedCount: this.docCount(),
      scanning: true,
      updatedAt: this.now(),
    });

    const run = async (): Promise<number> => {
      try {
        let indexedCount = 0;
        this.agentMetaFingerprints.clear();

        // Reset FTS index and rebuild promoted agent summary columns atomically.
        this.withBlockingCall(
          "history.reindex.reset",
          this.db.transaction(() => {
            // A restart between batches must resume even if all remaining row counts agree.
            this.repo.setKv("history_reindex_needed", 1, this.now());
            this.repo.deleteKv(FTS_VERIFIED_AT);
            this.repo.deleteKv(FTS_MISSED_WRITES);
            repair?.prepare();
            this.db.stmt("INSERT INTO conv_fts(conv_fts) VALUES('delete-all')").run();
            this.db.stmt("INSERT INTO conv_fts_aux(conv_fts_aux) VALUES('delete-all')").run();
            this.db.stmt("DELETE FROM conv_fts_docs").run();
            this.db
              .stmt(
                `UPDATE agents SET
                 turn_count = COALESCE((SELECT MAX(idx) FROM turns WHERE turns.agent_id = agents.id AND turns.idx > 0), 0),
                 has_diff = 0,
                 has_error = 0,
                 modified_files = NULL`,
              )
              .run();
          }),
        );

        const agents = this.db.stmt<[number, number], { rowid: number; id: string }>(
          "SELECT rowid, id FROM agents WHERE rowid > ? ORDER BY rowid LIMIT ?",
        );
        await this.indexBatches(
          (after, limit) => agents.all(after, limit),
          ({ id }) => {
            const agent = this.repo.agent(id);
            if (agent) {
              this.indexAgentMeta(agent);
              indexedCount++;
            }
          },
        );
        if (this.disposed) return indexedCount;
        const setDiffStmt = this.db.stmt<[string]>("UPDATE agents SET has_diff = 1 WHERE id = ? AND has_diff = 0");
        const setErrorStmt = this.db.stmt<[string]>("UPDATE agents SET has_error = 1 WHERE id = ? AND has_error = 0");
        const modifiedFilesByAgent = new Map<string, string[]>();

        // Bound turn and workspace lookups to this page, including edits made between batches.
        const items = this.db.stmt<
          [number, number],
          { rowid: number; data: string; turn_idx: number | null; workspace_id: string }
        >(
          `SELECT i.rowid, i.data, t.idx AS turn_idx, a.workspace_id
           FROM items i JOIN agents a ON a.id = i.agent_id LEFT JOIN turns t ON t.id = i.turn_id
           WHERE i.rowid > ? ORDER BY i.rowid LIMIT ?`,
        );
        await this.indexBatches(
          (after, limit) => items.all(after, limit),
          (row) => {
            let item: Item;
            try {
              item = JSON.parse(row.data) as Item;
            } catch {
              return;
            }
            if (item.kind === "tool_call" && item.diffs.length > 0) {
              setDiffStmt.run(item.agentId);
              let files = modifiedFilesByAgent.get(item.agentId);
              if (!files) {
                files = [];
                modifiedFilesByAgent.set(item.agentId, files);
              }
              if (files.length < 32) {
                for (const d of item.diffs) {
                  if (d.path && !files.includes(d.path) && files.length < 32) {
                    files.push(d.path);
                  }
                }
              }
            }
            if (item.kind === "error" || (item.kind === "tool_call" && item.status === "failed")) {
              setErrorStmt.run(item.agentId);
            }
            const extracted = extractItemSearchDoc(item);
            if (extracted.action !== "upsert") return;
            this.upsertDoc({
              docKey: `item:${item.id}`,
              agentId: item.agentId,
              workspaceId: row.workspace_id,
              turnId: item.turnId,
              turnIdx: row.turn_idx,
              itemId: item.id,
              kind: item.kind,
              fieldHint: extracted.fieldHint ?? "note",
              contextLabel: extracted.contextLabel ?? null,
              createdAt: item.createdAt,
              title: extracted.title ?? "",
              meta: extracted.meta ?? "",
              content: extracted.content ?? "",
              aux: extracted.aux ?? "",
            });
            indexedCount += 1;
          },
        );

        if (!this.disposed) {
          this.withBlockingCall(
            "history.reindex.finish",
            this.db.transaction(() => {
              const setFilesStmt = this.db.stmt<[string, string]>("UPDATE agents SET modified_files = ? WHERE id = ?");
              for (const [aid, files] of modifiedFilesByAgent) {
                if (files.length > 0) setFilesStmt.run(JSON.stringify(files), aid);
              }
              this.repo.deleteKv("history_reindex_needed");
              if (!this.lastError) this.repo.setKv(FTS_VERIFIED_AT, this.now());
            }),
          );
          this.lastReindexAt = this.now();
        }
        return indexedCount;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
    };

    // Even an empty rebuild or an error before the first yield must release this slot.
    this.reindexPromise = run().finally(() => {
      this.reindexing = false;
      this.reindexPromise = null;
      if (!this.disposed) {
        if (this.lastError) this.scheduleAutoRepair();
        this.repo.delta({
          type: "history.index.updated",
          scope: "ramulus",
          indexedCount: this.docCount(),
          scanning: false,
          updatedAt: this.now(),
        });
      }
    });
    return this.reindexPromise;
  }

  private async indexBatches<Row extends { rowid: number }>(
    read: (after: number, limit: number) => Row[],
    index: (row: Row) => void,
  ): Promise<void> {
    let after = 0;
    let limit = 32;
    const write = this.db.transaction((rows: Row[], deadline: number) => {
      let processed = 0;
      for (const row of rows) {
        index(row);
        after = row.rowid;
        processed++;
        if (performance.now() >= deadline) break;
      }
      return processed;
    });
    while (!this.disposed) {
      const busy = this.hasInteractiveWork();
      const deadline = performance.now() + (busy ? BUSY_REINDEX_SLICE_MS : REINDEX_SLICE_MS);
      const pageSize = busy ? Math.min(limit, BUSY_REINDEX_ROWS) : limit;
      const rows = this.withBlockingCall("history.reindex.read", () => read(after, pageSize));
      if (!rows.length) break;
      const processed = this.withBlockingCall("history.reindex.write", () => write(rows, deadline));
      // Resume from the last committed row. Re-read the tail after yielding so
      // an edit or deletion during the yield cannot be overwritten by stale data.
      if (processed === rows.length && rows.length < pageSize) break;
      limit = Math.min(REINDEX_CHUNK_SIZE, processed * 2);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  docCount(): number {
    return this.db.stmt<[], { n: number }>("SELECT count(*) AS n FROM conv_fts_docs").get()?.n ?? 0;
  }

  indexedAgentCount(): number {
    return this.db.stmt<[], { n: number }>("SELECT count(DISTINCT agent_id) AS n FROM conv_fts_docs").get()?.n ?? 0;
  }

  isReindexing(): boolean {
    return this.reindexing;
  }

  getLastReindexAt(): number | null {
    return this.lastReindexAt;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  dispose(): void {
    this.disposed = true;
    this.integrityCheck?.controller.abort();
    this.agentMetaFingerprints.clear();
    this.cancelScheduledRepairs();
  }

  private cancelScheduledRepairs(): void {
    if (this.repairTimer) {
      clearTimeout(this.repairTimer);
      this.repairTimer = null;
    }
    if (this.bgReindexTimer) {
      clearTimeout(this.bgReindexTimer);
      this.bgReindexTimer = null;
    }
  }
}
