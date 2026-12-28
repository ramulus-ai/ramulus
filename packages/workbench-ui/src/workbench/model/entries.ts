// Maps core conversation Items to a flat, unified 2-level thread model:
// user · prose · think · tool · process · plan · approval · question · fail · note · unknownTurn · live,
// where contiguous reasoning/tool runs of 2+ steps group into one chronological ProcessGroup (both
// live and settled, with zero second-level cluster nesting), single steps stay flat without wrappers,
// final summaries can include intermediate prose but keep first-class cards visible, and optimistic sends
// maintain seamless key & timer continuity from the instant the user hits Send.
import { conversationItemEdits } from "@ramulus/client";
import {
  type Agent,
  type Assignment,
  type AttachmentRef,
  approvalCommandSummary,
  type FileDiff,
  type Item,
  type ItemOf,
  inferTurnInterruptionKind,
  isBlockingQuestion,
  type Mention,
  redactApprovalText,
  type ToolKind,
  type Turn,
  type TurnOrigin,
} from "@ramulus/core";
import { stripMarkdownLine } from "../../markdown-extensions.ts";
import { workbenchPerfEnd, workbenchPerfStart } from "../../perf-instrumentation.ts";
import { effectiveSubagentStatus, resolveDelegationStatus } from "./child-status.ts";
import {
  extractCodemodeInput,
  extractScriptSummary,
  isCodemodeToolCall,
  summarizeNestedCallsForHeader,
} from "./codemode.ts";

const HIDDEN_SYSTEM_NOTES = new Set(["Stop requested"]);

/** Historical or transient system notes that should not be rendered in conversation timelines. */
export function isHiddenSystemNote(item: Pick<ItemOf<"note">, "text">): boolean {
  return HIDDEN_SYSTEM_NOTES.has(item.text.trim());
}

/** Compaction is stored as a system note. Match the Host's envelopes only, never prose about compaction. */
export function parseCompactionNote(text: string) {
  const match =
    /^(?:Context compacted|\u4e0a\u4e0b\u6587\u5df2\u538b\u7f29)(?:\s*[(（]([^()（）\n]+)[)）])?(?:\s*[:\uff1a]([\s\S]*))?$/i.exec(
      text.trim(),
    );
  if (!match) return null;
  const metadata = match[1]?.trim();
  const summary = match[2]?.trim() ?? "";
  if (!metadata) return { before: null, after: null, summary };
  const range = /^(?:(from|to)\s+)?(\d+(?:\.\d+)?k?)(?:\s*→\s*(\d+(?:\.\d+)?k?))?\s+tokens$/i.exec(metadata);
  if (!range?.[2] || (range[1] && range[3])) return null;
  const afterOnly = range[1]?.toLowerCase() === "to";
  return { before: afterOnly ? null : range[2], after: afterOnly ? range[2] : (range[3] ?? null), summary };
}

/**
 * Whether a settled turn should display a closing status badge (`turnEnd` pill or prose footer `TurnStatus`).
 * Manual/archive stops settle quietly without a thread badge; failures and unexpected interruptions remain visible.
 */
export function shouldShowTurnStatus(turn: {
  status: Turn["status"];
  message: string | null;
  interruptionKind?: Turn["interruptionKind"];
}): boolean {
  if (turn.status === "failed") return true;
  if (turn.status !== "interrupted") return false;
  const kind = inferTurnInterruptionKind(turn);
  if (kind === "user_stop" || kind === "archive") return false;
  if (kind === "host_restart" || kind === "host_crash" || kind === "transport_lost" || kind === "timeout") {
    return true;
  }
  return Boolean(turn.message?.startsWith("Confirmed interrupted from native session"));
}

export type ToolCallItem = ItemOf<"tool_call">;

export interface DiffStats {
  add: number;
  del: number;
}

type VerbCount = { kind: ToolKind; n: number };

export interface WorkStats {
  counts: VerbCount[];
  stepCount: number;
  diffStats: DiffStats;
}

export type Activity =
  | { kind: "sending" }
  | { kind: "thinking"; preview: string | null }
  | { kind: "replying" }
  | { kind: "tool"; title: string; toolKind: ToolKind; detail: string | null }
  | { kind: "approval"; title: string | null }
  | { kind: "question"; prompt: string | null }
  | { kind: "retrying"; message: string; attempt?: number | null; maxAttempts?: number | null }
  | { kind: "working" };

interface TurnFoot {
  /** The last answer of the conversation (carries the turn's closing actions). */
  latest: boolean;
  status: Turn["status"];
  message: string | null;
  interruptionKind?: Turn["interruptionKind"];
  usage?: Turn["usage"];
  computerLive?: boolean;
  /** True when the turn already carries a first-class `.card.fail` error card, suppressing duplicate failed pills. */
  suppressStatus?: boolean;
}

export interface OptimisticSend {
  commandId: string;
  agentId: string;
  text: string;
  mentions: Mention[];
  attachments?: AttachmentRef[];
  startedAt: number;
  /** True when steering an already-running turn (insert user bubble before the active live strip without duplicating live). */
  steer?: boolean;
}

/** A final summary can also include progress messages between steps. */
export type ProcessStep =
  | { k: "prose"; id: string; item: ItemOf<"agent_message">; foot: null }
  | { k: "think"; id: string; item: ItemOf<"reasoning">; seconds: number | null; preview: string | null }
  | { k: "tool"; id: string; item: ToolCallItem }
  | { k: "plan"; id: string; item: ItemOf<"plan"> };

export type Entry =
  | {
      k: "user";
      id: string;
      reconciledKey?: string;
      item: ItemOf<"user_message">;
      optimistic?: boolean;
      turnOrigin?: TurnOrigin | undefined;
      autoResumeAttempt?: number | null | undefined;
    }
  | {
      k: "prose";
      id: string;
      item: ItemOf<"agent_message">;
      foot: TurnFoot | null;
      /** Cached with the turn. Only the conversation view applies the user's folding preference. */
      completedWork?: { count: number; group: Extract<Entry, { k: "process" }> };
    }
  | { k: "think"; id: string; item: ItemOf<"reasoning">; seconds: number | null; preview: string | null }
  | { k: "tool"; id: string; item: ToolCallItem; live: boolean }
  | {
      k: "process";
      computerLive?: boolean;
      id: string;
      turnId: string;
      steps: ProcessStep[];
      stats: WorkStats;
      reasoningCount: number;
      /** True while this segment is the active frontier of a running turn. */
      active: boolean;
      /** True while at least one step inside this segment is actively running/streaming. */
      live: boolean;
      /** Wall-clock seconds scoped strictly to this segment once settled (null while active or indeterminate). */
      seconds: number | null;
    }
  | { k: "plan"; id: string; item: ItemOf<"plan"> }
  | { k: "approval"; id: string; item: ItemOf<"permission_request"> }
  | { k: "question"; id: string; item: ItemOf<"question"> }
  | { k: "fail"; id: string; item: ItemOf<"error">; hasToolOutput?: boolean }
  | { k: "note"; id: string; item: ItemOf<"note">; compaction?: ReturnType<typeof parseCompactionNote> }
  | { k: "delegation"; id: string; items: ItemOf<"delegation">[] }
  | { k: "agentReport"; id: string; item: ItemOf<"agent_report"> }
  | { k: "crossQuestion"; id: string; item: ItemOf<"cross_question"> }
  | { k: "worktreeOp"; id: string; item: ItemOf<"worktree_op"> }
  | { k: "computerActivity"; id: string; item: ItemOf<"computer_activity">; computerLive?: boolean }
  | { k: "subagent"; id: string; items: ItemOf<"subagent">[] }
  | { k: "forkMarker"; id: string; item: ItemOf<"fork_marker"> }
  | { k: "carriedContext"; id: string; item: ItemOf<"carried_context"> }
  | { k: "turnEnd"; id: string; turn: Turn }
  | { k: "unknownTurn"; id: string; turn: Turn }
  | {
      k: "live";
      id: string;
      reconciledKey?: string;
      turn: Turn;
      activity: Activity;
      reasoning?: ItemOf<"reasoning">;
      startedAt: number;
      stats: WorkStats;
      /** A standalone row always shows the detail. A group only shows it when expanded. */
      detailVisibleAbove?: boolean;
      detailProcessId?: string;
      optimistic?: boolean;
    };

/** Stable React key preserving component identity across optimistic → confirmed handoff. */
export function entryKey(e: Entry): string {
  return (e.k === "user" || e.k === "live") && e.reconciledKey ? e.reconciledKey : e.id;
}

export interface BuildEntriesChangeHint {
  kind: "stream" | "append" | "replace" | "remove" | "prepend" | "replay" | "refresh";
  turnId?: string;
  itemId?: string;
  itemIndex?: number;
  itemIds?: readonly string[];
}

export interface BuildEntriesOptions {
  /** Replay and window changes bypass the incremental process projection. */
  changeHint?: BuildEntriesChangeHint;
  /** Optimistic start timestamps captured when the user hit Send, keyed by turnId. */
  turnStartOverrides?: ReadonlyMap<string, number>;
  /** Pending optimistic send shown immediately before the Host turn/user_message arrives. */
  optimisticSend?: OptimisticSend | null;
  /** Additional optimistic sends (e.g. queued follow-ups launched immediately via ↑). */
  extraOptimisticSends?: readonly OptimisticSend[];
  /** Keep the pending message during receipt recovery without showing an active send. */
  showOptimisticLive?: boolean;
  /** A projected turn whose user message has yet to arrive. Its optimistic echo provides the live row. */
  awaitingInputTurnId?: string | null;
  /** Maps confirmed turnId → originating optimistic commandId to keep React keys continuous across handoff. */
  reconciledTurnCommands?: ReadonlyMap<string, string>;
  /** Maps confirmed user_message itemId → originating optimistic commandId (for mid-turn steered handoffs). */
  reconciledItemCommands?: ReadonlyMap<string, string>;
}

const EMPTY_STATS: WorkStats = {
  counts: [],
  stepCount: 0,
  diffStats: { add: 0, del: 0 },
};

const TOOL_ORDER: readonly ToolKind[] = [
  "read",
  "search",
  "edit",
  "write",
  "execute",
  "fetch",
  "mcp",
  "agent",
  "other",
];

// Bounded session registries keep the first send visible across NewAgent → Conversation handoffs.
const MAX_OPTIMISTIC_STARTS = 200;
const optimisticStartsByTurn = new Map<string, number>();
const optimisticStartsByAgent = new Map<string, number>();
type FirstPrompt = OptimisticSend & { workspaceId: string; turnId: string | null };
const firstPrompts = new Map<string, FirstPrompt>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_OPTIMISTIC_STARTS): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function recordOptimisticTurnStart(turnId: string, startedAt: number): void {
  const prev = optimisticStartsByTurn.get(turnId);
  setBounded(optimisticStartsByTurn, turnId, prev !== undefined ? Math.min(prev, startedAt) : startedAt);
}

export function recordFirstPrompt(prompt: FirstPrompt): void {
  setBounded(optimisticStartsByAgent, prompt.agentId, prompt.startedAt);
  setBounded(firstPrompts, prompt.agentId, prompt);
}

export function pendingFirstPrompt(agentId: string): FirstPrompt | undefined {
  return firstPrompts.get(agentId);
}

export function clearFirstPrompt(agentId: string, commandId: string): void {
  if (firstPrompts.get(agentId)?.commandId === commandId) firstPrompts.delete(agentId);
}

function resolveEffectiveTurnStart(turn: Turn, overrides?: ReadonlyMap<string, number>): number {
  let start = turn.startedAt;
  const fromOverride = overrides?.get(turn.id);
  if (fromOverride !== undefined) start = Math.min(start, fromOverride);
  const fromTurnRegistry = optimisticStartsByTurn.get(turn.id);
  if (fromTurnRegistry !== undefined) start = Math.min(start, fromTurnRegistry);
  if (turn.index === 1) {
    const fromAgent = optimisticStartsByAgent.get(turn.agentId);
    if (fromAgent !== undefined && Math.abs(turn.startedAt - fromAgent) < 60_000) {
      start = Math.min(start, fromAgent);
      setBounded(optimisticStartsByTurn, turn.id, start);
    }
  }
  return start;
}

/** Single-line trimmed excerpt for reasoning previews and live thinking whispers. */
export function textExcerpt(text: string, fromEnd = false, maxLen = 96): string | null {
  let cursor = fromEnd ? text.length : 0;
  while (fromEnd ? cursor > 0 : cursor < text.length) {
    const next = fromEnd ? text.lastIndexOf("\n", cursor - 1) : text.indexOf("\n", cursor);
    const line = fromEnd ? text.slice(next + 1, cursor) : text.slice(cursor, next < 0 ? text.length : next);
    const clean = stripMarkdownLine(line);
    if (clean) return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
    if (next < 0) break;
    cursor = fromEnd ? next : next + 1;
  }
  return null;
}

/** Extracts a concise human-readable argument preview for a tool call. */
export function toolInputPreview(item: ToolCallItem): string | null {
  if (isCodemodeToolCall(item)) {
    if (item.nestedCalls?.length) {
      const summary = summarizeNestedCallsForHeader(item.nestedCalls, item.status === "running");
      return summary.secondary ? `${summary.primary} · ${summary.secondary}` : summary.primary;
    }
    const { code } = extractCodemodeInput(item.input);
    return extractScriptSummary(code);
  }
  if (item.input == null) return null;
  if (typeof item.input === "string") {
    const clean = item.input.trim().replace(/\s+/g, " ");
    if (!clean) return null;
    if (item.title.includes(clean) || clean === item.title.trim()) return null;
    return clean.length > 90 ? `${clean.slice(0, 89)}…` : clean;
  }
  if (typeof item.input === "object" && !Array.isArray(item.input)) {
    const rec = item.input as Record<string, unknown>;
    const preferred = rec.command ?? rec.path ?? rec.file_path ?? rec.query ?? rec.url ?? rec.pattern;
    if (typeof preferred === "string" && preferred.trim()) {
      const clean = preferred.trim().replace(/\s+/g, " ");
      if (item.title.includes(clean)) return null;
      return clean.length > 90 ? `${clean.slice(0, 89)}…` : clean;
    }
  }
  return null;
}

/** Formats structured tool input for Level-3 expansion. */
export function formatToolInput(input: unknown): string | null {
  if (input == null) return null;
  if (typeof input === "string") return input.trim() || null;
  try {
    const str = JSON.stringify(input, null, 2);
    return str === "{}" || str === "[]" ? null : str;
  } catch {
    return String(input);
  }
}

const diffStatsCache = new WeakMap<FileDiff, DiffStats>();

/** Changed-line counts of a file diff, supporting both unified `patch` and before/after snapshots (WeakMap cached). */
export function diffCounts(d: FileDiff): DiffStats {
  const cached = diffStatsCache.get(d);
  if (cached) return cached;
  let result: DiffStats;
  if (typeof d.addedLines === "number" && typeof d.removedLines === "number") {
    result = { add: d.addedLines, del: d.removedLines };
  } else if (d.patch) {
    let add = 0;
    let del = 0;
    for (const line of d.patch.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) add++;
      else if (line.startsWith("-")) del++;
    }
    result = { add, del };
  } else if (d.oldText === null && d.newText === "") {
    result = { add: 0, del: 0 };
  } else {
    const before = d.oldText === null ? [] : d.oldText.split("\n");
    const after = d.newText === "" ? [] : d.newText.split("\n");
    const pool = new Map<string, number>();
    for (const l of before) pool.set(l, (pool.get(l) ?? 0) + 1);
    let add = 0;
    for (const l of after) {
      const n = pool.get(l) ?? 0;
      if (n > 0) pool.set(l, n - 1);
      else add++;
    }
    let del = 0;
    for (const n of pool.values()) del += n;
    result = { add, del };
  }
  diffStatsCache.set(d, result);
  return result;
}

export function summarizeToolCalls(items: readonly ToolCallItem[]): WorkStats {
  return updateToolStats(EMPTY_STATS, items);
}

function updateToolStats(base: WorkStats, items: readonly ToolCallItem[], replaced?: ToolCallItem): WorkStats {
  if (!replaced && !items.length) return base;
  const counts = new Map<ToolKind, number>(base.counts.map(({ kind, n }) => [kind, n]));
  let { add, del } = base.diffStats;
  function account(t: ToolCallItem, sign: 1 | -1) {
    const kind: ToolKind = t.diffs.length && (t.toolKind === "other" || t.toolKind === "write") ? "edit" : t.toolKind;
    counts.set(kind, (counts.get(kind) ?? 0) + sign);
    for (const d of t.diffs) {
      const c = diffCounts(d);
      add += sign * c.add;
      del += sign * c.del;
    }
  }
  if (replaced) account(replaced, -1);
  for (const t of items) account(t, 1);
  const ordered: VerbCount[] = [];
  for (const k of TOOL_ORDER) {
    const n = counts.get(k);
    if (n) ordered.push({ kind: k, n });
  }
  return { counts: ordered, stepCount: base.stepCount + items.length - (replaced ? 1 : 0), diffStats: { add, del } };
}

function statsOfSteps(steps: readonly ProcessStep[]): WorkStats {
  const tools: ToolCallItem[] = [];
  for (const s of steps) {
    if (s.k === "tool") tools.push(s.item);
  }
  if (!tools.length) return EMPTY_STATS;
  return summarizeToolCalls(tools);
}

function statsOfItems(items: readonly Item[]): WorkStats {
  const tools = items.filter((it): it is ToolCallItem => it.kind === "tool_call");
  if (!tools.length) return EMPTY_STATS;
  return summarizeToolCalls(tools);
}

function activeToolActivity(item: ToolCallItem): Activity {
  if (isCodemodeToolCall(item) && item.nestedCalls?.length) {
    const runningNested = item.nestedCalls.findLast((c) => c.status === "running");
    if (runningNested) {
      return {
        kind: "tool",
        title: runningNested.name,
        toolKind: runningNested.toolKind ?? item.toolKind,
        detail: runningNested.summary ?? null,
      };
    }
  }
  return { kind: "tool", title: item.title, toolKind: item.toolKind, detail: toolInputPreview(item) };
}

export function activityOf(items: readonly Item[], turn?: Pick<Turn, "retryNotice">): Activity {
  let last: Item | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i] as Item;
    if (!last && it.kind !== "follow_up") last = it;
    if (it.kind === "permission_request" && it.status === "pending") {
      return {
        kind: "approval",
        title: it.riskView?.command ? approvalCommandSummary(it.riskView.command) : redactApprovalText(it.title),
      };
    }
    if (it.kind === "question" && it.status === "pending" && isBlockingQuestion(it)) {
      return { kind: "question", prompt: it.questions[0]?.prompt ?? null };
    }
  }
  if (turn?.retryNotice) {
    return {
      kind: "retrying",
      message: turn.retryNotice.message,
      ...(turn.retryNotice.attempt !== undefined ? { attempt: turn.retryNotice.attempt } : {}),
      ...(turn.retryNotice.maxAttempts !== undefined ? { maxAttempts: turn.retryNotice.maxAttempts } : {}),
    };
  }
  // Prefer an actively running tool call or streaming prose/reasoning (latest wins).
  if (!last) return { kind: "working" };
  if (last.kind === "reasoning" && last.streaming) {
    return { kind: "thinking", preview: textExcerpt(last.text, true, 72) };
  }
  if (last.kind === "agent_message" && last.streaming) {
    return { kind: "replying" };
  }
  if (last.kind === "tool_call" && last.status === "running") {
    return activeToolActivity(last);
  }
  if (last.kind === "subagent" && last.status === "running") {
    return { kind: "tool", title: last.title, toolKind: "agent", detail: last.role ?? null };
  }
  // If another tool call or native subagent earlier in the turn is still running, surface it.
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i] as Item;
    if (it.kind === "tool_call" && it.status === "running") {
      return activeToolActivity(it);
    }
    if (it.kind === "subagent" && it.status === "running") {
      return { kind: "tool", title: it.title, toolKind: "agent", detail: it.role ?? null };
    }
  }
  return { kind: "working" };
}

/** Next non-human item timestamp after `fromIndex`; returns `{ at, blockedBySteer }` so human pauses never inflate durations. */
function nextAgentBoundary(items: readonly Item[], fromIndex: number): { at: number | null; blockedBySteer: boolean } {
  for (let j = fromIndex + 1; j < items.length; j++) {
    const cand = items[j];
    if (!cand) continue;
    if (cand.kind === "user_message" || (cand.kind === "follow_up" && cand.status === "admitted")) {
      return { at: null, blockedBySteer: true };
    }
    if (cand.kind === "follow_up") continue;
    if (cand.kind === "note" && isHiddenSystemNote(cand)) continue;
    return { at: cand.createdAt, blockedBySteer: false };
  }
  return { at: null, blockedBySteer: false };
}

function entryCreatedAt(entry: Entry): number | null {
  switch (entry.k) {
    case "user":
    case "prose":
    case "think":
    case "tool":
    case "plan":
    case "approval":
    case "question":
    case "fail":
    case "note":
    case "agentReport":
    case "crossQuestion":
    case "worktreeOp":
    case "computerActivity":
    case "forkMarker":
    case "carriedContext":
      return entry.item.createdAt;
    case "delegation":
    case "subagent":
      return entry.items[0]?.createdAt ?? null;
    case "process":
      return entry.steps[0]?.item.createdAt ?? null;
    case "turnEnd":
    case "unknownTurn":
    case "live":
      return entry.turn.endedAt ?? entry.turn.startedAt;
  }
}

function hasWorkEntryAfterAnswer(entries: readonly Entry[], answerIndex: number): boolean {
  for (let i = answerIndex + 1; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    switch (e.k) {
      case "user":
      case "think":
      case "tool":
      case "process":
      case "plan":
      case "delegation":
      case "subagent":
      case "worktreeOp":
      case "computerActivity":
      case "agentReport":
      case "crossQuestion":
        return true;
      case "approval":
      case "question":
        if (e.item.status === "pending") return true;
        break;
      default:
        break;
    }
  }
  return false;
}

function liveDetailLocation(prev: Entry | undefined, activity: Activity) {
  if (activity.kind === "thinking") {
    if (prev?.k === "think" && prev.item.streaming) return { detailVisibleAbove: true };
    if (prev?.k === "process" && prev.active && prev.steps.some((s) => s.k === "think" && s.item.streaming)) {
      return { detailProcessId: prev.id };
    }
  } else if (activity.kind === "tool") {
    if (prev?.k === "tool" && prev.live) return { detailVisibleAbove: true };
    if (prev?.k === "process" && prev.active && prev.steps.some((s) => s.k === "tool" && s.item.status === "running")) {
      return { detailProcessId: prev.id };
    }
    if (prev?.k === "subagent" && prev.items.some((s) => s.status === "running")) {
      return { detailVisibleAbove: true };
    }
  }
  return {};
}

const RAMULUS_CLI_PREFIX =
  /^(?:env\s+[^\s=]+=\S+\s+)*(?:["']?\$RAMULUS_CLI_BIN["']?|(?:[^\s"'`]+\/)?ramulus(?:\.js)?["']?)\s+/i;
const SHELL_CHAIN_RE = /&&|\|\||[;\n|]/;

function extractExecutedCommand(item: ItemOf<"tool_call">): string | null {
  if (item.toolKind !== "execute") return null;
  if (item.input && typeof item.input === "object") {
    const obj = item.input as Record<string, unknown>;
    for (const key of ["command", "cmd", "script"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return item.title.trim() || null;
}

function unwrapShellCommand(raw: string): string {
  const m = raw.match(/^(?:\/bin\/)?(?:ba|z|da)?sh\s+-l?c\s+(["'])([\s\S]+)\1$/);
  return (m?.[2] ?? raw).trim();
}

function isRedundantRamulusCliCall(
  item: ItemOf<"tool_call">,
  turnWorktreeOps: ReadonlySet<string>,
  hasDelegation: boolean,
): boolean {
  if (item.status !== "completed") return false;
  if (item.exitCode != null && item.exitCode !== 0) return false;
  const raw = extractExecutedCommand(item);
  if (!raw) return false;
  const cmd = unwrapShellCommand(raw);
  if (SHELL_CHAIN_RE.test(cmd)) return false;
  const rest = cmd.replace(RAMULUS_CLI_PREFIX, "");
  if (rest === cmd) return false;
  if (hasDelegation && /^(?:agent\s+delegate|assignment\s+apply)(?:\s|$)/.test(rest)) {
    return true;
  }
  if (turnWorktreeOps.size > 0) {
    const wt = rest.match(/^worktree\s+(create|adopt|sync|merge|remove|transfer|push|pr|check-conflicts)(?:\s|$)/);
    if (wt?.[1] && turnWorktreeOps.has(wt[1])) return true;
    if (/^workspace\s+create(?:\s|$)/.test(rest) && turnWorktreeOps.has("workspace_create")) return true;
  }
  return false;
}

// A provider may send the answer before its last tool, child or permission update.
// Re-evaluate on every corrected turn snapshot, independently of the agent's next turn.
function pendingWork(item: Item): boolean {
  switch (item.kind) {
    case "agent_message":
    case "reasoning":
      return item.streaming;
    case "tool_call":
      return item.status === "running" || !!item.nestedCalls?.some((call) => call.status === "running");
    case "question":
      return item.status === "pending" || !!item.replyPending;
    case "permission_request":
      return item.status === "pending";
    case "cross_question":
      return item.status === "open";
    case "worktree_op":
      return item.status === "pending" || item.bootstrapStatus === "pending" || item.bootstrapStatus === "running";
    case "computer_activity":
      return item.status === "agent_acting" || item.status === "handoff_waiting";
    default:
      return false;
  }
}

function prepareCompletedWork(entries: Entry[], answer: number, turn: Turn, startedAt: number, computerLive: boolean) {
  // Keep every part of a split final response visible. Only prose followed by more
  // execution can be a progress update. Never cross a steer, card, note or question.
  while (answer > 0 && entries[answer - 1]?.k === "prose") answer--;
  const reply = entries[answer];
  if (reply?.k !== "prose") return;
  let start = answer;
  while (start > 0) {
    const entry = entries[start - 1];
    if (
      entry?.k !== "process" &&
      entry?.k !== "think" &&
      entry?.k !== "tool" &&
      entry?.k !== "plan" &&
      entry?.k !== "prose"
    )
      break;
    start--;
  }
  if (start === answer || (start + 1 === answer && entries[start]?.k === "think")) return;
  const steps: ProcessStep[] = [];
  for (let i = start; i < answer; i++) {
    const entry = entries[i];
    if (entry?.k === "process") steps.push(...entry.steps);
    else if (entry?.k === "prose") steps.push({ k: "prose", id: entry.id, item: entry.item, foot: null });
    else if (entry?.k === "think" || entry?.k === "plan" || entry?.k === "tool") steps.push(entry);
  }
  reply.completedWork = {
    count: answer - start,
    group: {
      k: "process",
      id: `work:${turn.id}`,
      turnId: turn.id,
      ...(computerLive ? { computerLive: true } : {}),
      steps,
      stats: statsOfSteps(steps),
      reasoningCount: steps.filter((step) => step.k === "think").length,
      seconds: Math.max(1, Math.round(((turn.endedAt ?? reply.item.createdAt) - startedAt) / 1000)),
      active: false,
      live: false,
    },
  };
}

export interface WorkActivity {
  busyItems?: ReadonlyMap<string, number> | undefined;
  busyTurnId?: string | undefined;
  agents?: readonly Agent[];
  assignments?: readonly Assignment[];
  followUps?: readonly ItemOf<"follow_up">[];
}

function busyWorkTurns(cards: readonly Entry[], activity: WorkActivity) {
  const busy = new Set<string>();
  if (activity.busyTurnId) busy.add(activity.busyTurnId);
  if (!cards.length) return busy;
  const { agents, assignments, followUps } = activity;
  const queued = new Set(followUps?.flatMap((f) => f.delegationUpdates?.map((d) => d.assignmentId) ?? []));
  let byAgent: Map<string, Agent> | undefined;
  let byAssignment: Map<string, Assignment> | undefined;
  const child = (id: string | null | undefined) => {
    if (!id || !agents?.length) return;
    byAgent ??= new Map(agents.map((agent) => [agent.id, agent]));
    return byAgent.get(id);
  };

  for (const entry of cards) {
    if (entry.k === "delegation") {
      byAssignment ??= new Map(assignments?.map((assignment) => [assignment.id, assignment]));
      for (const item of entry.items) {
        const live = byAssignment.get(item.assignmentId);
        const target = child(live?.toAgent?.agentId ?? item.targetAgentId);
        const { status } = resolveDelegationStatus(item, live, target);
        if (
          live?.parentWake === "pending" ||
          queued.has(item.assignmentId) ||
          !["completed", "partial", "failed", "cancelled"].includes(status)
        )
          busy.add(item.turnId);
      }
    } else if (entry.k === "subagent") {
      for (const item of entry.items) {
        if (effectiveSubagentStatus(item, child(item.childAgentId)) === "running") busy.add(item.turnId);
      }
    }
  }
  return busy;
}

// Each view owns a single projection for its current immutable timeline. An
// unrelated Host snapshot only needs to recheck the child and delegation cards.
export function createCompletedWorkProjection(entries: readonly Entry[]) {
  const cards = entries.filter((entry) => entry.k === "delegation" || entry.k === "subagent");
  let previous: { busy: Set<string>; items: WorkActivity["busyItems"]; result: Entry[] } | undefined;
  return (activity: WorkActivity = {}) => {
    const busy = busyWorkTurns(cards, activity);
    const items = activity.busyItems?.size ? activity.busyItems : undefined;
    if (previous && previous.items === items && previous.busy.size === busy.size) {
      const last = previous;
      if (Array.from(busy).every((id) => last.busy.has(id))) return last.result;
    }
    const result = projectWork(entries, busy, items);
    previous = { busy, items, result };
    return result;
  };
}

export function collapseCompletedWork(entries: readonly Entry[], activity: WorkActivity = {}): Entry[] {
  return createCompletedWorkProjection(entries)(activity);
}

function projectWork(entries: readonly Entry[], blocked: ReadonlySet<string>, busyItems: WorkActivity["busyItems"]) {
  const result: Entry[] = [];
  const busy = busyItems ? new Set(blocked) : undefined;
  // All execution entries must precede a closing answer. A late step invalidates
  // that answer in buildTurnEntries and restores the original timeline.
  for (const entry of entries) {
    if (busy && busyItems) {
      if (entry.k === "tool" && busyItems.has(entry.id)) busy.add(entry.item.turnId);
      if (entry.k === "process" && entry.steps.some((step) => busyItems.has(step.id))) busy.add(entry.turnId);
    }
    const work = entry.k === "prose" && entry.completedWork;
    if (work && work.count <= result.length && !(busy ?? blocked).has(work.group.turnId)) {
      result.length -= work.count;
      result.push(work.group);
    }
    result.push(entry);
  }
  return result;
}

// An append hint can follow a skipped correction, and a new card may hide
// earlier tools. Prove continuity while grouping the actual visible steps.
// Keep only the last pair weakly so neither a turn nor its first item pins
// obsolete layouts. Another pane can replace the pair at any time.
const runningGroups = new WeakMap<
  Item,
  {
    current: WeakRef<ProcessStep[]>;
    previous: WeakRef<ProcessStep[]> | undefined;
    unchanged: boolean;
    replacedLast?: boolean;
  }
>();

/** Compare search inputs only. A reasoning step can gain a duration on append. */
export function sharedProcessSteps(steps: readonly ProcessStep[], prefix: readonly ProcessStep[]): number {
  if (prefix.length > steps.length) return 0;
  if (prefix === steps) return prefix.length;
  const first = steps[0];
  const pair = first && runningGroups.get(first.item);
  if (pair?.current.deref() === steps && pair.previous?.deref() === prefix) {
    if (pair.replacedLast) return prefix.length - 1;
    return pair.unchanged ? prefix.length : 0;
  }
  for (let i = 0; i < prefix.length; ++i) {
    const step = prefix[i],
      next = steps[i];
    if (!step || !next || step.k !== next.k || step.id !== next.id || step.item !== next.item) return 0;
  }
  return prefix.length;
}

export function buildTurnEntries(
  turn: Turn,
  items: Item[],
  latestTurn: boolean,
  overrides?: ReadonlyMap<string, number>,
  reconciledCommandId?: string,
  reconciledItemCommands?: ReadonlyMap<string, string>,
): Entry[] {
  const effectiveStart = resolveEffectiveTurnStart(turn, overrides);
  const raw: Entry[] = [];
  const postTurnMarkers: Entry[] = [];
  let firstStepSeen = false;
  let reconciledUserAssigned = false;

  // Deduplicate raw spawn tool_call items and succeeded Ramulus CLI bash calls already projected as
  // first-class SubagentCard, WorktreeOpCard, or DelegationCard items in this turn.
  const subagentToolCallIds = new Set<string>();
  const turnWorktreeOps = new Set<string>();
  let turnHasDelegation = false;
  for (const it of items) {
    if (it.kind === "subagent" && it.parentToolCallId) {
      subagentToolCallIds.add(it.parentToolCallId);
    } else if (it.kind === "worktree_op") {
      turnWorktreeOps.add(it.opKind);
    } else if (it.kind === "delegation") {
      turnHasDelegation = true;
    }
  }

  for (let i = 0; i < items.length; i++) {
    const it = items[i] as Item;
    switch (it.kind) {
      case "user_message": {
        // The Host reserves order 0 for the turn's input. Later messages are manual steers.
        const isTurnInput = it.order === 0;
        const reconciledItemCmd = reconciledItemCommands?.get(it.id);
        const reconciledKey = reconciledItemCmd
          ? `opt-user:${reconciledItemCmd}`
          : !reconciledUserAssigned && reconciledCommandId
            ? `opt-user:${reconciledCommandId}`
            : undefined;
        if (reconciledKey && !reconciledItemCmd) reconciledUserAssigned = true;
        raw.push({
          k: "user",
          id: it.id,
          ...(reconciledKey ? { reconciledKey } : {}),
          item: it,
          ...(isTurnInput && turn.origin ? { turnOrigin: turn.origin } : {}),
          ...(isTurnInput && turn.autoResumeAttempt ? { autoResumeAttempt: turn.autoResumeAttempt } : {}),
        });
        break;
      }
      case "agent_message":
        firstStepSeen = true;
        raw.push({ k: "prose", id: it.id, item: it, foot: null });
        break;
      case "reasoning": {
        const boundary = nextAgentBoundary(items, i);
        const endAt = boundary.at ?? (!it.streaming && !boundary.blockedBySteer ? turn.endedAt : null);
        const startAt = !firstStepSeen ? Math.min(it.createdAt, effectiveStart) : it.createdAt;
        const seconds =
          !it.streaming && endAt !== null && endAt >= startAt
            ? Math.max(1, Math.round((endAt - startAt) / 1000))
            : null;
        firstStepSeen = true;
        raw.push({ k: "think", id: it.id, item: it, seconds, preview: textExcerpt(it.text, false, 96) });
        break;
      }
      case "tool_call": {
        if (subagentToolCallIds.has(it.callId) || isRedundantRamulusCliCall(it, turnWorktreeOps, turnHasDelegation)) {
          break;
        }
        firstStepSeen = true;
        raw.push({
          k: "tool",
          id: it.id,
          item: it,
          live: it.status === "running",
        });
        break;
      }
      case "plan":
        if (it.entries.length === 0) break;
        firstStepSeen = true;
        // Live running-turn plans stay pinned in PlanDock above the composer so they do not
        // scroll away with the stream or split the live ProcessGroup; once settled, they archive
        // into the turn's timeline (`ProcessGroup` / `Worked for …`).
        if (turn.status === "running" && latestTurn) break;
        raw.push({ k: "plan", id: it.id, item: it });
        break;
      case "permission_request":
        if (it.status === "pending") {
          firstStepSeen = true;
          raw.push({ k: "approval", id: it.id, item: it });
        }
        break;
      case "question":
        firstStepSeen = true;
        raw.push({ k: "question", id: it.id, item: it });
        break;
      case "error":
        firstStepSeen = true;
        raw.push({
          k: "fail",
          id: it.id,
          item: it,
          hasToolOutput: items.some((candidate) => candidate.kind === "tool_call"),
        });
        break;
      case "note":
        if (isHiddenSystemNote(it)) break;
        raw.push({ k: "note", id: it.id, item: it, compaction: parseCompactionNote(it.text) });
        break;
      case "delegation": {
        firstStepSeen = true;
        // Coalesce sibling delegations of the same coordinationId within a turn even when
        // separated by silent work steps (tool/think/worktreeOp), while never merging across
        // prose, notes (e.g. Context compacted), reports, questions, approvals, or errors.
        let matchIdx = -1;
        for (let j = raw.length - 1; j >= 0; j--) {
          const candidate = raw[j];
          if (!candidate) continue;
          if (candidate.k === "delegation" && candidate.items[0]?.coordinationId === it.coordinationId) {
            matchIdx = j;
            break;
          }
          if (candidate.k !== "tool" && candidate.k !== "think" && candidate.k !== "worktreeOp") {
            break;
          }
        }
        if (matchIdx >= 0) {
          const existing = raw[matchIdx] as Extract<Entry, { k: "delegation" }>;
          existing.items.push(it);
          if (matchIdx < raw.length - 1) {
            raw.splice(matchIdx, 1);
            raw.push(existing);
          }
        } else {
          raw.push({ k: "delegation", id: it.id, items: [it] });
        }
        break;
      }
      case "agent_report":
        firstStepSeen = true;
        raw.push({ k: "agentReport", id: it.id, item: it });
        break;
      case "cross_question":
        firstStepSeen = true;
        raw.push({ k: "crossQuestion", id: it.id, item: it });
        break;
      case "worktree_op":
        firstStepSeen = true;
        raw.push({ k: "worktreeOp", id: it.id, item: it });
        break;
      case "computer_activity":
        firstStepSeen = true;
        raw.push({ k: "computerActivity", id: it.id, item: it });
        break;
      case "subagent": {
        firstStepSeen = true;
        const prev = raw[raw.length - 1];
        if (prev?.k === "subagent") {
          prev.items.push(it);
        } else {
          raw.push({ k: "subagent", id: it.id, items: [it] });
        }
        break;
      }
      case "fork_marker":
        postTurnMarkers.push({ k: "forkMarker", id: it.id, item: it });
        break;
      case "carried_context":
        if (it.switchMeta) {
          postTurnMarkers.push({ k: "carriedContext", id: it.id, item: it });
        } else {
          raw.push({ k: "carriedContext", id: it.id, item: it });
        }
        break;
      case "follow_up":
        break;
      default: {
        const _exhaustive: never = it;
        void _exhaustive;
      }
    }
  }

  // Pass 2: group every contiguous run of 2+ reasoning/tool/archived-plan steps into one flat
  // ProcessGroup (identical structure while running and once settled); leave single steps flat.
  const out: Entry[] = [];
  let hadWorkBefore = false;
  // A steer can switch a single turn between the Live viewer and ordinary chat.
  let computerLive = false;
  let answerFromLive = false;
  for (let i = 0; i < raw.length; ) {
    const cur = raw[i] as Entry;
    if (cur.k === "user") computerLive = Boolean(cur.item.computerLiveInput);
    if (cur.k === "prose") answerFromLive = computerLive;
    if (cur.k === "computerActivity" && computerLive) cur.computerLive = true;
    if (cur.k !== "think" && cur.k !== "tool" && cur.k !== "plan") {
      if (cur.k !== "user" && cur.k !== "carriedContext" && cur.k !== "forkMarker") {
        hadWorkBefore = true;
      }
      out.push(cur);
      i++;
      continue;
    }
    const runStart = i;
    const steps: ProcessStep[] = [];
    const previousRef = turn.status === "running" ? runningGroups.get(cur.item)?.current : undefined;
    const previous = previousRef?.deref();
    let unchanged = !!previous;
    let reasoningCount = 0;
    let live = false;
    while (i < raw.length) {
      const cand = raw[i];
      if (!cand || (cand.k !== "think" && cand.k !== "tool" && cand.k !== "plan")) break;
      // The builder derives both kind and id from the immutable item.
      const old = previous?.[steps.length];
      const reusable = old?.item === cand.item ? old : undefined;
      if (old && !reusable) unchanged = false;
      if (cand.k === "tool") {
        live ||= cand.live;
        steps.push(reusable ?? { k: "tool", id: cand.id, item: cand.item });
      } else {
        if (cand.k === "think") {
          reasoningCount++;
          live ||= cand.item.streaming;
        }
        steps.push(cand);
      }
      i++;
    }
    const isFirstWorkSegment = !hadWorkBefore;
    hadWorkBefore = true;
    if (steps.length === 1) {
      out.push(raw[runStart] as Entry);
      continue;
    }
    const firstStep = steps[0] as ProcessStep;
    const lastStep = steps[steps.length - 1] as ProcessStep;
    if (turn.status === "running") {
      runningGroups.set(cur.item, { current: new WeakRef(steps), previous: previousRef, unchanged });
    }
    const stats = statsOfSteps(steps);
    const isTrailing = i === raw.length;
    const active = turn.status === "running" && (live || isTrailing);

    let seconds: number | null = null;
    if (!active) {
      const segStart = isFirstWorkSegment
        ? Math.min(firstStep.item.createdAt, effectiveStart)
        : firstStep.item.createdAt;
      let maxToolCompletedAt: number | null = null;
      for (const step of steps) {
        if (step.k === "tool" && step.item.completedAt != null) {
          maxToolCompletedAt =
            maxToolCompletedAt === null ? step.item.completedAt : Math.max(maxToolCompletedAt, step.item.completedAt);
        }
      }
      const nextEntry = raw[i];
      const nextBoundaryAt =
        nextEntry && nextEntry.k !== "user" ? entryCreatedAt(nextEntry) : !nextEntry ? turn.endedAt : null;
      const lastCompleted = lastStep.k === "tool" ? (lastStep.item.completedAt ?? null) : null;
      const endAt =
        lastCompleted !== null
          ? Math.max(maxToolCompletedAt ?? lastCompleted, lastCompleted)
          : (nextBoundaryAt ?? maxToolCompletedAt ?? lastStep.item.createdAt);
      if (
        endAt !== null &&
        endAt >= segStart &&
        (endAt > segStart || nextBoundaryAt !== null || maxToolCompletedAt !== null)
      ) {
        seconds = Math.max(1, Math.round((endAt - segStart) / 1000));
      }
    }

    out.push({
      k: "process",
      ...(computerLive ? { computerLive } : {}),
      id: `proc:${firstStep.id}`,
      turnId: turn.id,
      steps,
      stats,
      reasoningCount,
      active,
      live,
      seconds,
    });
  }

  if (turn.status === "running") {
    const reconciledKey = reconciledCommandId ? `opt-live:${reconciledCommandId}` : undefined;
    const activity = activityOf(items, turn);
    const reasoning = activity.kind === "thinking" ? items.findLast((item) => item.kind === "reasoning") : undefined;
    const detailLocation = liveDetailLocation(out.at(-1), activity);
    out.push({
      k: "live",
      id: `live:${turn.id}`,
      ...(reconciledKey ? { reconciledKey } : {}),
      turn,
      activity,
      ...(reasoning ? { reasoning } : {}),
      startedAt: effectiveStart,
      stats: statsOfItems(items),
      ...detailLocation,
    });
    if (postTurnMarkers.length > 0) out.push(...postTurnMarkers);
    return out;
  }
  if (turn.status === "unknown") {
    out.push({ k: "unknownTurn", id: `unknown:${turn.id}`, turn });
    if (postTurnMarkers.length > 0) out.push(...postTurnMarkers);
    return out;
  }

  // The turn's closing answer: its last prose with no substantive execution work after it carries the foot.
  let answer = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i] as Entry;
    if (e.k === "prose") {
      answer = i;
      break;
    }
  }
  const hasFailCard = out.some((entry) => entry.k === "fail");
  const hideDuplicateFailStatus = turn.status === "failed" && hasFailCard;
  const workAfterAnswer = answer >= 0 && hasWorkEntryAfterAnswer(out, answer);
  if (answer >= 0 && !workAfterAnswer) {
    const e = out[answer] as Extract<Entry, { k: "prose" }>;
    e.foot = {
      latest: latestTurn,
      status: turn.status,
      message: turn.message,
      ...(turn.interruptionKind !== undefined ? { interruptionKind: turn.interruptionKind } : {}),
      ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
      ...(answerFromLive ? { computerLive: true } : {}),
      ...(hideDuplicateFailStatus ? { suppressStatus: true } : {}),
    };
    if (turn.status === "completed" && !hasFailCard && e.item.text.trim() && !items.some(pendingWork)) {
      prepareCompletedWork(out, answer, turn, effectiveStart, answerFromLive);
    }
  } else if (shouldShowTurnStatus(turn) && !hideDuplicateFailStatus) {
    out.push({ k: "turnEnd", id: `end:${turn.id}`, turn });
  }

  if (postTurnMarkers.length > 0) out.push(...postTurnMarkers);
  return out;
}

interface CompletedProjection {
  turn: Turn;
  items: Item[];
  latestTurn: boolean;
  start: number;
  reconciledCommandId: string | undefined;
  itemCommandsSig: string;
  entries: Entry[];
}

// Replay and pagination can share a Turn while showing different revisions.
// Keep each projection alive with its displayed rows, never with an item that
// might remain in the middle of every future page after repeated prepends.
const completedTurnCache = new WeakMap<Item | Turn, WeakRef<CompletedProjection>>();
const displayedProjections = new WeakMap<Entry, CompletedProjection>();

function itemCommandsSignature(items: readonly Item[], map: ReadonlyMap<string, string> | undefined): string {
  if (!map?.size) return "";
  let sig = "";
  for (const it of items) {
    if (it.kind !== "user_message") continue;
    const cmdId = map.get(it.id);
    if (cmdId) sig += `${it.id}:${cmdId};`;
  }
  return sig;
}

function sameItemRefs(a: readonly Item[], b: readonly Item[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface RunningProcess {
  source: WeakRef<readonly Item[]>;
  last: Extract<ProcessStep, { k: "tool" | "think" }>;
  before: Entry[];
  group: Extract<Entry, { k: "process" }>;
  live: Extract<Entry, { k: "live" }>;
}

interface TurnIndex {
  running?: RunningProcess;
  source?: WeakRef<readonly Item[]>;
  ordered: Turn[];
  ids: Set<string>;
  history: readonly Item[];
  byTurn: Map<string, Item[]>;
  markers: Entry[];
  prefix?: {
    entries: Entry[];
    starts: ReadonlyMap<string, number> | undefined;
    commands: ReadonlyMap<string, string> | undefined;
    itemCommands: ReadonlyMap<string, string> | undefined;
    awaiting: string | null | undefined;
  };
}

// SDK snapshots retain immutable turn rows and earlier items during a delta.
// Compare the actual history prefix so pagination, corrections, and removals all invalidate it.
const turnIndices = new WeakMap<readonly Turn[], TurnIndex>();
function indexTurns(turns: readonly Turn[], items: readonly Item[]) {
  let index = turnIndices.get(turns);
  if (!index) {
    const ordered = [...turns].sort((a, b) => a.index - b.index);
    index = { ordered, ids: new Set(ordered.map((t) => t.id)), history: [], byTurn: new Map(), markers: [] };
    turnIndices.set(turns, index);
  }
  const latest = index.ordered.at(-1);
  const prior = index.source?.deref();
  if (prior === items) return { index, tail: index.history.length };
  const edits = prior && conversationItemEdits(items, prior);
  index.source = new WeakRef(items);
  let tail = items.length;
  if (latest?.status === "running") {
    // Replacement proofs preserve order and turn IDs. A sorted append to
    // the active turn cannot move the history boundary either.
    if (edits && (prior?.length === items.length || items.at(-1)?.turnId === latest.id)) {
      tail = index.history.length;
    } else {
      while (tail > 0 && items[tail - 1]?.turnId === latest.id) tail--;
    }
  }
  // A public update hint can describe only the final event in a batch. Do
  // not let a later append conceal earlier corrections or inserted history.
  const limit = Math.min(index.history.length, tail);
  let common = 0;
  if (edits) {
    common = limit;
    for (const pos of edits) common = Math.min(common, pos);
  } else {
    while (common < limit && index.history[common] === items[common]) ++common;
  }
  if (common !== tail || tail !== index.history.length) {
    const latestId = latest?.id;
    // Only replace a complete suffix of the newest turn. Both boundaries
    // must agree, including when an old message was inserted or removed.
    let latestStart = tail,
      oldStart = index.history.length;
    if (latestId) {
      while (latestStart > 0 && items[latestStart - 1]?.turnId === latestId) --latestStart;
      while (oldStart > 0 && index.history[oldStart - 1]?.turnId === latestId) --oldStart;
    }
    const first = latestId ? index.byTurn.get(latestId)?.[0] : undefined;
    const patchLatest =
      latestId && latestStart === oldStart && common >= latestStart && (!first || first === index.history[oldStart]);
    index.history = tail === items.length ? items : items.slice(0, tail);
    if (patchLatest && latestId) {
      const changed = index.history.slice(latestStart).filter((item) => item.kind !== "follow_up");
      if (changed.length) index.byTurn.set(latestId, changed);
      else index.byTurn.delete(latestId);
      return { index, tail };
    }
    index.byTurn = new Map();
    index.markers = [];
    delete index.prefix;
    for (const it of index.history) {
      if (!index.ids.has(it.turnId)) {
        if (it.kind === "carried_context") index.markers.push({ k: "carriedContext", id: it.id, item: it });
        else if (it.kind === "fork_marker") index.markers.push({ k: "forkMarker", id: it.id, item: it });
      } else if (it.kind !== "follow_up") {
        const group = index.byTurn.get(it.turnId);
        if (group) group.push(it);
        else index.byTurn.set(it.turnId, [it]);
      }
    }
  }
  return { index, tail };
}

function sameOverrides<T>(snapshot: ReadonlyMap<string, T> | undefined, value: ReadonlyMap<string, T> | undefined) {
  if (!snapshot?.size && !value?.size) return true;
  if (!snapshot || snapshot.size !== value?.size) return false;
  for (const [key, item] of snapshot) if (value.get(key) !== item) return false;
  return true;
}

function reusablePrefix(index: TurnIndex | undefined, options: BuildEntriesOptions | undefined) {
  const prefix = index?.prefix;
  return prefix &&
    prefix.awaiting === options?.awaitingInputTurnId &&
    sameOverrides(prefix.starts, options?.turnStartOverrides) &&
    sameOverrides(prefix.commands, options?.reconciledTurnCommands) &&
    sameOverrides(prefix.itemCommands, options?.reconciledItemCommands)
    ? prefix
    : undefined;
}

// A late subagent, worktree card or delegation can remove earlier tool rows.
// A permission, question or parallel tool can override the activity strip.
// Start the incremental path only where the trailing step owns that strip.
function captureProcess(index: TurnIndex, items: readonly Item[], turnItems: readonly Item[], built: Entry[]) {
  const live = built.at(-1);
  const group = built.at(-2);
  // An end timestamp can supply the duration for an otherwise open reasoning
  // step while a replay reconciles the turn. Use the full timing rules then.
  if (
    live?.k !== "live" ||
    live.turn.endedAt != null ||
    group?.k !== "process" ||
    !group.active ||
    index.byTurn.has(live.turn.id)
  )
    return;
  const last = group.steps.at(-1);
  if (!last || (last.k !== "tool" && last.k !== "think") || last.item !== items.at(-1)) return;
  for (let i = 0; i < turnItems.length; ++i) {
    const it = turnItems[i];
    if (it?.kind === "tool_call") {
      if (it.status === "running" && i !== turnItems.length - 1) return;
    } else if (it?.kind === "reasoning") {
      if (it.streaming && i !== turnItems.length - 1) return;
    } else if (
      it?.kind !== "user_message" &&
      it?.kind !== "agent_message" &&
      it?.kind !== "plan" &&
      it?.kind !== "note"
    ) {
      return;
    }
  }
  index.running = { source: new WeakRef(items), last, before: built.slice(0, -2), group, live };
}

function advanceProcess(
  old: RunningProcess,
  items: readonly Item[],
  options: BuildEntriesOptions | undefined,
): RunningProcess | undefined {
  const hint = options?.changeHint?.kind;
  if (hint && hint !== "append" && hint !== "replace" && hint !== "stream") return;
  const source = old.source.deref();
  const { turn, startedAt, reconciledKey } = old.live;
  if (!source || resolveEffectiveTurnStart(turn, options?.turnStartOverrides) !== startedAt) return;
  if (source === items) return old;
  const append = items.length === source.length + 1;
  const item = items.at(-1);
  const prev = old.last;
  if (!item || item.turnId !== turn.id || (item.kind !== "tool_call" && item.kind !== "reasoning")) return;
  if (append) {
    if (old.group.live) return;
  } else if (
    items.length !== source.length ||
    item.kind !== prev.item.kind ||
    item.id !== prev.id ||
    item.order !== prev.item.order ||
    item.createdAt !== prev.item.createdAt
  )
    return;

  // Only trust a proof tied to these exact input arrays. A hint from the last
  // notification cannot vouch for skipped publications or an interior edit.
  const changes = conversationItemEdits(items, source);
  if (changes) {
    if (changes.length !== 1 || changes[0] !== items.length - 1) return;
  } else {
    for (let i = items.length - 2; i >= 0; --i) if (items[i] !== source[i]) return;
  }
  const step: ProcessStep =
    item.kind === "tool_call"
      ? { k: "tool", id: item.id, item }
      : { k: "think", id: item.id, item, seconds: null, preview: textExcerpt(item.text, false, 96) };
  // Published arrays and steps can still be on screen in another pane.
  const steps = append ? old.group.steps.concat(step) : old.group.steps.slice();
  if (!append) steps[steps.length - 1] = step;
  else if (prev.k === "think" && item.createdAt >= prev.item.createdAt) {
    steps[steps.length - 2] = {
      ...prev,
      seconds: Math.max(1, Math.round((item.createdAt - prev.item.createdAt) / 1000)),
    };
  }
  const first = steps[0];
  if (!first) return;
  runningGroups.set(first.item, {
    current: new WeakRef(steps),
    previous: new WeakRef(old.group.steps),
    unchanged: append,
    replacedLast: !append,
  });
  const update = (stats: WorkStats) =>
    item.kind === "tool_call"
      ? updateToolStats(stats, [item], !append && prev.k === "tool" ? prev.item : undefined)
      : stats;
  const group = {
    ...old.group,
    steps,
    stats: update(old.group.stats),
    reasoningCount: old.group.reasoningCount + (append && item.kind === "reasoning" ? 1 : 0),
    live: item.kind === "tool_call" ? item.status === "running" : item.streaming,
  };
  const activity = activityOf([item], turn);
  return {
    source: new WeakRef(items),
    last: step,
    before: old.before,
    group,
    live: {
      k: "live",
      id: old.live.id,
      turn,
      startedAt,
      activity,
      stats: update(old.live.stats),
      ...(reconciledKey ? { reconciledKey } : {}),
      ...(activity.kind === "thinking" && item.kind === "reasoning" ? { reasoning: item } : {}),
      ...(activity.kind === "thinking" || activity.kind === "tool" ? { detailProcessId: group.id } : {}),
    },
  };
}

/** Builds the thread for one conversation. Items are already sorted by turn index and order. */
export function buildEntries(turns: readonly Turn[], items: readonly Item[], options?: BuildEntriesOptions): Entry[] {
  const { history, current } = buildEntrySections(turns, items, options);
  return history.length ? history.concat(current) : current;
}

const EMPTY_HISTORY: readonly Entry[] = [];

// The boundary is always between turns. Consumers may carry the same history
// through filtering and collapsing only while this exact array is unchanged.
export function buildEntrySections(turns: readonly Turn[], items: readonly Item[], options?: BuildEntriesOptions) {
  const startedAt = workbenchPerfStart();
  const prev = turnIndices.get(turns);
  const running =
    prev?.running && reusablePrefix(prev, options) ? advanceProcess(prev.running, items, options) : undefined;
  const { index, tail } = prev && running ? { index: prev, tail: prev.history.length } : indexTurns(turns, items);
  const { ordered, byTurn } = index;
  const reusable = reusablePrefix(index, options);
  if (!running) delete index.running;
  let out: Entry[] = reusable ? [] : index.markers.slice();
  for (let i = reusable ? Math.max(0, ordered.length - 1) : 0; i < ordered.length; i++) {
    const turn = ordered[i];
    if (!turn) continue;
    const isLatest = i === ordered.length - 1;
    if (isLatest && !reusable) {
      index.prefix = {
        entries: out,
        starts: options?.turnStartOverrides ? new Map(options.turnStartOverrides) : undefined,
        commands: options?.reconciledTurnCommands ? new Map(options.reconciledTurnCommands) : undefined,
        itemCommands: options?.reconciledItemCommands ? new Map(options.reconciledItemCommands) : undefined,
        awaiting: options?.awaitingInputTurnId,
      };
      out = [];
    }
    if (isLatest && running) {
      index.running = running;
      index.source = running.source;
      out.push(...running.before, running.group);
      if (turn.id !== options?.awaitingInputTurnId) out.push(running.live);
      continue;
    }
    let turnItems = byTurn.get(turn.id) ?? [];
    if (isLatest && tail < items.length) {
      turnItems = turnItems.slice();
      for (let j = tail; j < items.length; j++) {
        const item = items[j] as Item;
        if (item.kind !== "follow_up") turnItems.push(item);
      }
    }
    const reconciledCommandId = options?.reconciledTurnCommands?.get(turn.id);
    if (turn.status !== "running") {
      const effectiveStart = resolveEffectiveTurnStart(turn, options?.turnStartOverrides);
      const itemCommandsSig = itemCommandsSignature(turnItems, options?.reconciledItemCommands);
      const key = turnItems[0] ?? turn;
      const cached = completedTurnCache.get(key)?.deref();
      if (
        cached?.turn === turn &&
        cached.latestTurn === isLatest &&
        cached.start === effectiveStart &&
        cached.reconciledCommandId === reconciledCommandId &&
        cached.itemCommandsSig === itemCommandsSig &&
        sameItemRefs(cached.items, turnItems)
      ) {
        out.push(...cached.entries);
        continue;
      }
      const built = buildTurnEntries(
        turn,
        turnItems,
        isLatest,
        options?.turnStartOverrides,
        reconciledCommandId,
        options?.reconciledItemCommands,
      );
      const projection: CompletedProjection = {
        turn,
        items: turnItems,
        latestTurn: isLatest,
        start: effectiveStart,
        reconciledCommandId,
        itemCommandsSig,
        entries: built,
      };
      if (built[0]) displayedProjections.set(built[0], projection);
      completedTurnCache.set(key, new WeakRef(projection));
      out.push(...built);
      continue;
    }
    const built = buildTurnEntries(
      turn,
      turnItems,
      isLatest,
      options?.turnStartOverrides,
      reconciledCommandId,
      options?.reconciledItemCommands,
    );
    if (isLatest) captureProcess(index, items, turnItems, built);
    for (const entry of built) {
      if (entry.k !== "live" || turn.id !== options?.awaitingInputTurnId) out.push(entry);
    }
  }

  let history: readonly Entry[] = index.prefix?.entries ?? EMPTY_HISTORY;
  // Optimistic user bubble + immediate 0s live timer shown the instant the user hits Send (or ↑ in FollowUpQueue).
  const optimistics: OptimisticSend[] = [];
  if (options?.optimisticSend) optimistics.push(options.optimisticSend);
  if (options?.extraOptimisticSends?.length) {
    for (const extra of options.extraOptimisticSends) {
      if (!optimistics.some((x) => x.commandId === extra.commandId)) optimistics.push(extra);
    }
  }
  let nextTurnIndex = (ordered.at(-1)?.index ?? 0) + 1;
  for (const opt of optimistics) {
    const turnId = `opt:${opt.commandId}`;
    const syntheticTurn: Turn = {
      id: turnId,
      agentId: opt.agentId,
      index: nextTurnIndex++,
      status: "running",
      startedAt: opt.startedAt,
      endedAt: null,
      message: null,
    };
    const syntheticUser: ItemOf<"user_message"> = {
      id: `opt-user:${opt.commandId}`,
      agentId: opt.agentId,
      turnId,
      order: 0,
      createdAt: opt.startedAt,
      kind: "user_message",
      text: opt.text,
      mentions: opt.mentions,
      ...(opt.attachments?.length ? { attachments: opt.attachments } : {}),
    };
    const userEntry: Entry = {
      k: "user",
      id: syntheticUser.id,
      reconciledKey: syntheticUser.id,
      item: syntheticUser,
      optimistic: true,
    };
    if (opt.steer) {
      // A replay may leave the newest turn empty with a live row just
      // before it. Preserve insertion order without editing shared history.
      if (!out.length && history.at(-1)?.k === "live") {
        out = history.slice();
        history = EMPTY_HISTORY;
      }
      // Insert optimistic steer bubble immediately before the trailing live indicator without duplicating live.
      const last = out[out.length - 1];
      if (last?.k === "live") {
        out.splice(out.length - 1, 0, userEntry);
      } else {
        out.push(userEntry);
      }
    } else {
      out.push(userEntry);
      if (options?.showOptimisticLive !== false) {
        const liveId = `opt-live:${opt.commandId}`;
        out.push({
          k: "live",
          id: liveId,
          reconciledKey: liveId,
          turn: syntheticTurn,
          activity: { kind: "sending" },
          startedAt: opt.startedAt,
          stats: EMPTY_STATS,
          optimistic: true,
        });
      }
    }
  }

  workbenchPerfEnd("buildEntries", startedAt, { count: items.length, changed: history.length + out.length });
  return { history, current: out };
}

/** Blocking prompts first, then live native requests, then messages that also accept a later reply. */
export function pendingQuestions(
  items: readonly Item[],
  selectedMessageId: string | null = null,
): ItemOf<"question">[] {
  const priority = (q: ItemOf<"question">) => {
    if (isBlockingQuestion(q)) return 0;
    if (q.mode !== "message") return 1;
    return q.id === selectedMessageId ? 2 : 3;
  };
  return items
    .filter((i): i is ItemOf<"question"> => i.kind === "question" && i.status === "pending")
    .sort((a, b) => priority(a) - priority(b));
}

export interface PlanProgress {
  total: number;
  done: number;
  ratio: number;
  allDone: boolean;
  currentStep: string | null;
}

/** Computes completion counters and the current focus step text for a plan checklist. */
export function planProgress(entries: readonly ItemOf<"plan">["entries"][number][]): PlanProgress {
  const total = entries.length;
  let done = 0;
  let inProgressText: string | null = null;
  let firstPendingText: string | null = null;
  for (const entry of entries) {
    if (entry.status === "completed") {
      done += 1;
    } else if (entry.status === "in_progress" && inProgressText === null) {
      inProgressText = entry.text;
    } else if (entry.status === "pending" && firstPendingText === null) {
      firstPendingText = entry.text;
    }
  }
  const ratio = total > 0 ? done / total : 0;
  const allDone = total > 0 && done === total;
  const currentStep = allDone ? null : (inProgressText ?? firstPendingText ?? entries[total - 1]?.text ?? null);
  return { total, done, ratio, allDone, currentStep };
}

/**
 * Returns the active running turn's latest non-empty plan item for the above-composer `PlanDock`.
 * Once the turn settles, the plan archives into that turn's timeline (`ProcessGroup` / `Worked for …`).
 */
export function activePlanOf(
  turns: readonly Turn[],
  items: readonly Item[],
): { item: ItemOf<"plan">; turn: Turn } | null {
  if (turns.length === 0 || items.length === 0) return null;
  let latest = turns[0] as Turn;
  for (let i = 1; i < turns.length; i++) {
    const cand = turns[i] as Turn;
    if (cand.index >= latest.index) latest = cand;
  }
  if (latest.status !== "running") return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i] as Item;
    if (it.kind === "plan" && it.turnId === latest.id && it.entries.length > 0) {
      return { item: it, turn: latest };
    }
  }
  return null;
}

/** Character offsets remain stable as lines arrive, even when adjacent lines have identical text. */
export function tailLines(text: string, n: number): { offset: number; text: string }[] {
  const raw = text.trimEnd();
  const rows: { offset: number; text: string }[] = [];
  if (!raw) return rows;
  let end = raw.length;
  while (end >= 0 && rows.length < n) {
    const newline = end > 0 ? raw.lastIndexOf("\n", end - 1) : -1;
    rows.push({ offset: newline + 1, text: raw.slice(newline + 1, end) });
    end = newline;
  }
  return rows.reverse();
}

function sameActivity(a: Activity, b: Activity): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "thinking":
      return a.preview === (b as typeof a).preview;
    case "tool": {
      const o = b as typeof a;
      return a.title === o.title && a.toolKind === o.toolKind && a.detail === o.detail;
    }
    case "approval":
      return a.title === (b as typeof a).title;
    case "question":
      return a.prompt === (b as typeof a).prompt;
    case "retrying": {
      const o = b as typeof a;
      return a.message === o.message && a.attempt === o.attempt && a.maxAttempts === o.maxAttempts;
    }
    default:
      return true;
  }
}

function sameStats(a: WorkStats, b: WorkStats): boolean {
  if (a === b) return true;
  if (
    a.stepCount !== b.stepCount ||
    a.diffStats.add !== b.diffStats.add ||
    a.diffStats.del !== b.diffStats.del ||
    a.counts.length !== b.counts.length
  ) {
    return false;
  }
  return a.counts.every((c, i) => c.kind === b.counts[i]?.kind && c.n === b.counts[i]?.n);
}

/** Structural equality leveraging store item reference stability so streaming only re-renders changed rows. */
export function sameEntry(a: Entry, b: Entry): boolean {
  if (a === b) return true;
  if (a.k !== b.k || a.id !== b.id) return false;
  switch (a.k) {
    case "user": {
      const o = b as typeof a;
      return a.item === o.item && a.optimistic === o.optimistic && a.reconciledKey === o.reconciledKey;
    }
    case "prose": {
      const o = b as typeof a;
      return (
        a.item === o.item &&
        a.foot?.latest === o.foot?.latest &&
        a.foot?.status === o.foot?.status &&
        a.foot?.message === o.foot?.message &&
        a.foot?.interruptionKind === o.foot?.interruptionKind &&
        a.foot?.usage === o.foot?.usage &&
        a.foot?.computerLive === o.foot?.computerLive &&
        a.foot?.suppressStatus === o.foot?.suppressStatus
      );
    }
    case "think": {
      const o = b as typeof a;
      return a.item === o.item && a.seconds === o.seconds && a.preview === o.preview;
    }
    case "tool": {
      const o = b as typeof a;
      return a.live === o.live && a.item === o.item;
    }
    case "process": {
      const o = b as typeof a;
      return (
        a.turnId === o.turnId &&
        a.computerLive === o.computerLive &&
        a.active === o.active &&
        a.live === o.live &&
        a.seconds === o.seconds &&
        a.reasoningCount === o.reasoningCount &&
        sameStats(a.stats, o.stats) &&
        a.steps.length === o.steps.length &&
        a.steps.every((step, i) => {
          const other = o.steps[i];
          if (!other || step.k !== other.k || step.id !== other.id) return false;
          if (step.k === "think" && other.k === "think") {
            return step.item === other.item && step.seconds === other.seconds && step.preview === other.preview;
          }
          return step.item === other.item;
        })
      );
    }
    case "plan":
      return a.item === (b as typeof a).item;
    case "approval":
      return a.item === (b as typeof a).item;
    case "question":
      return a.item === (b as typeof a).item;
    case "fail":
      return a.item === (b as typeof a).item;
    case "note":
      return a.item === (b as typeof a).item;
    case "delegation": {
      const o = b as typeof a;
      return a.items.length === o.items.length && a.items.every((item, i) => item === o.items[i]);
    }
    case "agentReport":
      return a.item === (b as typeof a).item;
    case "crossQuestion":
      return a.item === (b as typeof a).item;
    case "worktreeOp":
      return a.item === (b as typeof a).item;
    case "computerActivity": {
      const o = b as typeof a;
      return a.item === o.item && a.computerLive === o.computerLive;
    }
    case "subagent": {
      const o = b as typeof a;
      return a.items.length === o.items.length && a.items.every((item, i) => item === o.items[i]);
    }
    case "forkMarker":
      return a.item === (b as typeof a).item;
    case "carriedContext":
      return a.item === (b as typeof a).item;
    case "turnEnd":
      return a.turn === (b as typeof a).turn;
    case "unknownTurn":
      return a.turn === (b as typeof a).turn;
    case "live": {
      const o = b as typeof a;
      return (
        a.turn === o.turn &&
        a.startedAt === o.startedAt &&
        a.optimistic === o.optimistic &&
        a.reconciledKey === o.reconciledKey &&
        a.detailVisibleAbove === o.detailVisibleAbove &&
        a.detailProcessId === o.detailProcessId &&
        a.reasoning?.id === o.reasoning?.id &&
        sameActivity(a.activity, o.activity) &&
        sameStats(a.stats, o.stats)
      );
    }
  }
}
