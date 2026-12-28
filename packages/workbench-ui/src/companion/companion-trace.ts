// Pure Companion turn trace normalizer & Workbench ThreadView adapter:
// coalesces fragmented `text.delta` / `reasoning.delta` chunks, pairs `tool.started` + `tool.done`
// by `callId`, infers semantic ToolKind & readable titles/locations, extracts token usage, and
// projects the turn into standard Workbench `Entry[]` for unified `<ThreadView>` rendering.
import type {
  CompanionPublicMessage,
  CompanionTraceEntry,
  CompanionTurn,
  Item,
  ItemOf,
  Location,
  ToolKind,
  Turn,
} from "@ramulus/core";
import { buildEntries, type Entry, formatToolInput } from "../workbench/model/entries.ts";

export type TraceFilterKind = "all" | "thinking" | "tools" | "replies" | "errors";
type NormalizedTraceStepKind = "thinking" | "tool" | "reply" | "error" | "event";

export interface NormalizedTraceStep {
  id: string;
  kind: NormalizedTraceStepKind;
  title: string;
  ts: number | null;
  endedAt?: number | null;
  durationMs?: number | null;
  toolKind?: string | null;
  status?: "running" | "completed" | "failed" | null;
  exitCode?: number | null;
  rawInput?: unknown;
  inputText?: string | null;
  outputText?: string | null;
  spillRelPath?: string | null;
  text?: string | null;
  code?: string | null;
  streaming?: boolean;
  raw: Record<string, unknown>;
}

export interface NormalizedTraceUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  contextWindow?: number | null;
  costUsd: number | null;
}

export interface NormalizedCompanionTrace {
  steps: NormalizedTraceStep[];
  usage: NormalizedTraceUsage | null;
  counts: {
    all: number;
    thinking: number;
    tools: number;
    replies: number;
    errors: number;
  };
}

function readTs(entry: Record<string, unknown>): number | null {
  if (typeof entry.ts === "number" && Number.isFinite(entry.ts)) return entry.ts;
  if (typeof entry.at === "number" && Number.isFinite(entry.at)) return entry.at;
  return null;
}

function cleanToolTitle(raw: string): string {
  const trimmed = raw.trim();
  const shellMatch = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+(['"])([\s\S]+)\1$/.exec(trimmed);
  if (shellMatch?.[2]) return shellMatch[2].trim();
  return trimmed;
}

function normalizeExplicitToolKind(rawKind?: string | null): ToolKind | null {
  switch ((rawKind ?? "").toLowerCase()) {
    case "read":
      return "read";
    case "search":
    case "grep":
    case "glob":
      return "search";
    case "edit":
      return "edit";
    case "write":
      return "write";
    case "bash":
    case "shell":
    case "exec":
    case "execute":
      return "execute";
    case "web":
    case "fetch":
      return "fetch";
    case "mcp":
      return "mcp";
    case "agent":
      return "agent";
    default:
      return null;
  }
}

function stripQuotes(value: string): string {
  const t = value.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function relativizeCompanionPath(
  rawPath: string,
  companionWorkspacePath?: string | null,
): { display: string; inWorkspace: boolean } {
  const cleaned = stripQuotes(rawPath).replace(/\/+$/, "");
  if (!cleaned) return { display: cleaned, inWorkspace: false };
  if (companionWorkspacePath) {
    const base = companionWorkspacePath.replace(/\/+$/, "");
    if (cleaned === base) return { display: ".", inWorkspace: true };
    if (cleaned.startsWith(`${base}/`)) {
      return { display: cleaned.slice(base.length + 1), inWorkspace: true };
    }
  }
  // Shorten common managed Companion directory paths like /Users/.../.ramulus/companions/<slug>/SOUL.md → SOUL.md
  const managedMatch = /\/\.ramulus\/(?:host\/)?companions\/[^/]+\/(.+)$/.exec(cleaned);
  if (managedMatch?.[1]) {
    return { display: managedMatch[1], inWorkspace: true };
  }
  // Shorten home directory paths cleanly
  const homeMatch = /^\/(?:Users|home)\/[^/]+\/(.+)$/.exec(cleaned);
  if (homeMatch?.[1]) {
    return { display: `~/${homeMatch[1]}`, inWorkspace: false };
  }
  return { display: cleaned, inWorkspace: !cleaned.startsWith("/") };
}

function shortenPathsInText(text: string, companionWorkspacePath?: string | null): string {
  let out = text;
  if (companionWorkspacePath) {
    const base = companionWorkspacePath.replace(/\/+$/, "");
    if (base) {
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(^|[\\s'"=])${escaped}/`, "g"), "$1");
    }
  }
  return out.replace(
    /(^|[\s'"=])(\/(?:Users|home)\/[^/\s'"]+\/[^\s'"]+)/g,
    (_, prefix: string, matchedPath: string) =>
      `${prefix}${relativizeCompanionPath(matchedPath, companionWorkspacePath).display}`,
  );
}

function extraStructuredShellInput(rawInputObj: Record<string, unknown> | null): unknown {
  if (!rawInputObj) return null;
  const extraKeys = Object.keys(rawInputObj).filter((k) => k !== "command" && k !== "cmd");
  return extraKeys.length ? Object.fromEntries(extraKeys.map((k) => [k, rawInputObj[k]])) : null;
}

function resolveSemanticTool(
  step: NormalizedTraceStep,
  companionWorkspacePath?: string | null,
): { toolKind: ToolKind; title: string; locations: Location[]; input: unknown } {
  const explicitKind = normalizeExplicitToolKind(step.toolKind);
  const rawTitle = cleanToolTitle(step.title || "");
  const locations: Location[] = [];
  const rawInputObj =
    step.rawInput && typeof step.rawInput === "object" && !Array.isArray(step.rawInput)
      ? (step.rawInput as Record<string, unknown>)
      : null;

  const inputPath =
    typeof rawInputObj?.path === "string"
      ? rawInputObj.path
      : typeof rawInputObj?.file_path === "string"
        ? rawInputObj.file_path
        : null;

  const inputCmd =
    typeof rawInputObj?.command === "string"
      ? cleanToolTitle(rawInputObj.command)
      : typeof rawInputObj?.cmd === "string"
        ? cleanToolTitle(rawInputObj.cmd)
        : "";
  const effectiveCmd =
    inputCmd && (!rawTitle || /^(?:bash|sh|zsh|shell|exec|terminal|run_command|execute_command)$/i.test(rawTitle))
      ? inputCmd
      : rawTitle;

  // If this is a shell/execute call or untyped tool, inspect simple read/search/CLI invocations for clean UX.
  // Avoid copying `effectiveCmd` back into `input` — `title` already presents the command, and duplicating it
  // into `input` causes `ThreadView` (`toolInputPreview`) to render the raw command a second time beside `title`.
  const isShellLike = explicitKind === null || explicitKind === "execute" || explicitKind === "other";
  if (isShellLike && effectiveCmd) {
    const shellInput = extraStructuredShellInput(rawInputObj);
    // Simple single-file read commands: `cat <file>`, `head -n 50 <file>`, `tail -n 50 <file>` (no pipes/redirects)
    if (!/[|&;<>]/.test(effectiveCmd)) {
      const catMatch = /^(?:cat|head(?:\s+-[nc]\s+\d+|\s+-\d+)?|tail(?:\s+-[nc]\s+\d+|\s+-\d+)?)\s+(.+)$/.exec(
        effectiveCmd,
      );
      if (catMatch?.[1]) {
        const target = stripQuotes(catMatch[1]);
        if (target && !target.includes(" ")) {
          const rel = relativizeCompanionPath(target, companionWorkspacePath);
          locations.push({ path: rel.inWorkspace ? rel.display : target, line: null, external: !rel.inWorkspace });
          return {
            toolKind: "read",
            title: rel.display,
            locations,
            input: shellInput,
          };
        }
      }
      const searchMatch = /^(?:rg|grep|fd|find|ls)\b(.*)$/.exec(effectiveCmd);
      if (searchMatch) {
        const shortened = shortenPathsInText(effectiveCmd, companionWorkspacePath);
        return {
          toolKind: "search",
          title: shortened.length > 96 ? `${shortened.slice(0, 95)}…` : shortened,
          locations,
          input: shellInput,
        };
      }
    }

    // Ramulus CLI calls: `"$RAMULUS_CLI_BIN" companion publish ...` → `ramulus companion publish ...`
    const cliMatch = /^(?:["']?\$RAMULUS_CLI_BIN["']?|ramulus)\s+([\s\S]+)$/.exec(effectiveCmd);
    if (cliMatch?.[1]) {
      const rest = cliMatch[1].trim().replace(/\s+/g, " ");
      const compact = rest.length > 88 ? `${rest.slice(0, 87)}…` : rest;
      return {
        toolKind: "execute",
        title: `ramulus ${compact}`,
        locations,
        input: shellInput,
      };
    }

    // Shorten long absolute home/companion paths inside generic shell commands
    const cleanedCmd = shortenPathsInText(effectiveCmd, companionWorkspacePath);
    return {
      toolKind: explicitKind ?? "execute",
      title: cleanedCmd.length > 110 ? `${cleanedCmd.slice(0, 109)}…` : cleanedCmd,
      locations,
      input: shellInput,
    };
  }

  if (inputPath) {
    const rel = relativizeCompanionPath(inputPath, companionWorkspacePath);
    locations.push({ path: rel.inWorkspace ? rel.display : inputPath, line: null, external: !rel.inWorkspace });
  }

  let displayTitle = rawTitle ? shortenPathsInText(rawTitle, companionWorkspacePath) : (explicitKind ?? "Tool");
  if (explicitKind === "read") {
    displayTitle = displayTitle.replace(/^(?:read|open|view)\s+/i, "") || displayTitle;
  }

  return {
    toolKind: explicitKind ?? "other",
    title: displayTitle,
    locations,
    input: step.rawInput ?? step.inputText ?? null,
  };
}

// The Host publishes a separate chat message. Only reconcile the closing output
// with its own delivery, before filtering so hidden tools never change identity.
function reconcileReplies(
  steps: NormalizedTraceStep[],
  turn: CompanionTurn,
  messages: readonly CompanionPublicMessage[],
) {
  const published = messages
    .filter(
      (m) => m.role === "companion" && m.turnId === turn.turnId && m.companionId === turn.companionId && m.text.trim(),
    )
    .sort((a, b) => a.seq - b.seq);
  if (!published.length) return steps;
  const answer = published.at(-1);
  const last = steps.at(-1);
  if (answer?.intent === "answer" && last?.kind === "reply" && turn.status === "completed") {
    const toolIndex = steps.findLastIndex((step) => step.kind === "tool");
    const tool = steps[toolIndex];
    if (turn.publicDelivery === "fallback_published") {
      // Dispatcher joins all final post-tool text blocks in order.
      const parts = steps.slice(toolIndex + 1).filter((step) => step.kind === "reply");
      if (parts.map((step) => step.text?.trim()).join("\n\n") === answer.text.trim()) {
        steps = steps.filter((step, i) => i <= toolIndex || step.kind !== "reply");
      }
    } else if (
      turn.publicDelivery === "published" &&
      tool?.status === "completed" &&
      last.text?.trim() === answer.text.trim() &&
      toolIndex === steps.length - 2
    ) {
      const command = cleanToolTitle(tool.inputText ?? tool.title);
      const receipt = /Published answer \(([^,)]+)/.exec(tool.outputText ?? "")?.[1];
      const publishedDuringCall =
        tool.ts != null && tool.endedAt != null && answer.createdAt >= tool.ts && answer.createdAt <= tool.endedAt;
      if (
        (receipt ? receipt === answer.messageId : publishedDuringCall) &&
        [tool.title, command].some((value) =>
          /^(?:["']?\$RAMULUS_CLI_BIN["']?|ramulus)\s+companion\s+publish\s+(?!receipt\b)/.test(value),
        )
      ) {
        steps = steps.slice(0, -1);
      }
    }
  }
  return steps.concat(
    published.map(
      (m): NormalizedTraceStep => ({
        id: `pub:${m.messageId}`,
        kind: "reply",
        title: "Output",
        ts: m.createdAt,
        text: m.text,
        raw: m,
      }),
    ),
  );
}

type RawTrace = Record<string, unknown>;
type Page = readonly RawTrace[];

// One projection per immutable snapshot. A new snapshot may reuse the last
// projected items, never a chain of old snapshots. If rendering skipped a
// revision, rebuild from the authoritative normalized steps.
interface TraceItems {
  turnId: string;
  path: string | null;
  baseTs: number;
  live: boolean;
  offset: number;
  count: number;
  items: Item[];
}

interface TraceRevision {
  count: number;
  changed: Set<number>;
  previous: TraceItems | undefined;
  current?: TraceItems;
}
const revisions = new WeakMap<readonly NormalizedTraceStep[], TraceRevision>();

function traceState(previous?: TraceState, contiguous = true): TraceState {
  return {
    steps: previous?.steps.slice() ?? [],
    counts: previous ? { ...previous.counts } : { all: 0, thinking: 0, tools: 0, replies: 0, errors: 0 },
    revision: previous?.revision,
    // A page can complete an earlier tool while live events still follow it.
    // Inherit edits not yet published by the history accumulator.
    changed: new Set(previous?.changed),
    overlayEdits: previous ? new Set<number>() : undefined,
    textByKey: new Map(contiguous ? previous?.textByKey : undefined),
    reasoningByKey: new Map(contiguous ? previous?.reasoningByKey : undefined),
    // The overlay is retired before history advances. Only new calls need
    // their own map, including calls shadowing an older ID.
    toolByCallId: new Map<string, number>(),
    historyTools: previous?.toolByCallId,
    latestTurnUsage: previous?.latestTurnUsage ?? null,
    contextFallbackUsage: previous?.contextFallbackUsage ?? null,
  };
}

interface TraceState {
  steps: NormalizedTraceStep[];
  counts: NormalizedCompanionTrace["counts"];
  revision: TraceRevision | undefined;
  changed: Set<number>;
  overlayEdits: Set<number> | undefined;
  textByKey: Map<string, number>;
  reasoningByKey: Map<string, number>;
  toolByCallId: Map<string, number>;
  historyTools: ReadonlyMap<string, number> | undefined;
  latestTurnUsage: NormalizedTraceUsage | null;
  contextFallbackUsage: NormalizedTraceUsage | null;
}

function visibleStep(step: NormalizedTraceStep) {
  return (step.kind !== "thinking" && step.kind !== "reply") || Boolean(step.text?.trim());
}

function countStep(counts: NormalizedCompanionTrace["counts"], step: NormalizedTraceStep, delta: number) {
  if (!visibleStep(step)) return;
  counts.all += delta;
  if (step.kind === "thinking") counts.thinking += delta;
  if (step.kind === "tool") counts.tools += delta;
  if (step.kind === "reply") counts.replies += delta;
  if (step.kind === "error" || step.status === "failed") counts.errors += delta;
}

// Pages and the live suffix share the same reducer. A later tool completion
// or text delta replaces only the paired step, never a published snapshot.
function appendTrace(state: TraceState, entries: Page, offset: number) {
  const { steps, textByKey, reasoningByKey, toolByCallId } = state;
  let { latestTurnUsage, contextFallbackUsage } = state;
  const start = steps.length;
  const edited = new Set<number>();
  function editStep(index: number | undefined) {
    if (index === undefined) return;
    const old = steps[index];
    if (!old) return;
    if (index < start && !edited.has(index)) {
      edited.add(index);
      state.changed.add(index);
      state.overlayEdits?.add(index);
      countStep(state.counts, old, -1);
    }
    const next = { ...old };
    steps[index] = next;
    return next;
  }

  for (let row = 0; row < entries.length; row++) {
    const i = row + offset;
    const entry = entries[row];
    if (!entry) continue;
    const rawType = String(entry.type ?? entry.kind ?? entry.event ?? "").trim();
    const lower = rawType.toLowerCase();
    const ts = readTs(entry);

    if (lower === "usage") {
      const scope = typeof entry.scope === "string" ? entry.scope.toLowerCase() : "both";
      const inTok = typeof entry.inputTokens === "number" && Number.isFinite(entry.inputTokens) ? entry.inputTokens : 0;
      const outTok =
        typeof entry.outputTokens === "number" && Number.isFinite(entry.outputTokens) ? entry.outputTokens : 0;
      const rawCached =
        typeof entry.cacheReadTokens === "number" && Number.isFinite(entry.cacheReadTokens)
          ? entry.cacheReadTokens
          : typeof entry.cachedTokens === "number" && Number.isFinite(entry.cachedTokens)
            ? entry.cachedTokens
            : null;
      const rawCacheWrite =
        typeof entry.cacheWriteTokens === "number" && Number.isFinite(entry.cacheWriteTokens)
          ? entry.cacheWriteTokens
          : null;
      const rawReasoning =
        typeof entry.reasoningTokens === "number" && Number.isFinite(entry.reasoningTokens)
          ? entry.reasoningTokens
          : null;
      const rawContextWindow =
        typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0
          ? entry.contextWindow
          : null;
      const rawCost = typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd) ? entry.costUsd : null;

      // Mirror Host AgentRuntime usage semantics: `scope: "context"` is mid-turn context fallback only,
      // while each non-context usage event reflects the latest turn/step snapshot (preventing 5x prompt
      // double-counting across multi-step Codex turns or ACP context+turn pairs).
      const snapshot: NormalizedTraceUsage = {
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: rawCached !== null && rawCached > 0 ? rawCached : null,
        ...(rawCacheWrite !== null && rawCacheWrite > 0 ? { cacheWriteTokens: rawCacheWrite } : {}),
        ...(rawReasoning !== null && rawReasoning > 0 ? { reasoningTokens: rawReasoning } : {}),
        ...(rawContextWindow !== null ? { contextWindow: rawContextWindow } : {}),
        costUsd: rawCost,
      };
      if (scope === "context") {
        contextFallbackUsage = snapshot;
      } else {
        const prev = latestTurnUsage as NormalizedTraceUsage | null;
        latestTurnUsage = {
          ...snapshot,
          ...(snapshot.contextWindow == null && prev?.contextWindow != null
            ? { contextWindow: prev.contextWindow }
            : {}),
          ...(snapshot.costUsd == null && prev?.costUsd != null ? { costUsd: prev.costUsd } : {}),
        };
      }
      continue;
    }

    if (lower === "turn.done" || lower === "turn.queued" || lower === "plan.updated") {
      textByKey.delete("__default__");
      reasoningByKey.delete("__default__");
      continue;
    }

    // Coalesce reasoning.delta & reasoning.done
    if (lower === "reasoning.delta" || lower === "reasoning.done" || lower.includes("think")) {
      textByKey.delete("__default__");
      const key = typeof entry.key === "string" && entry.key ? entry.key : "__default__";
      const piece = typeof entry.text === "string" ? entry.text : typeof entry.delta === "string" ? entry.delta : "";
      const existing = editStep(reasoningByKey.get(key));
      if (existing) {
        if (lower === "reasoning.done") {
          existing.streaming = false;
          if (piece) existing.text = piece;
          reasoningByKey.delete(key);
        } else {
          existing.text = `${existing.text ?? ""}${piece}`;
        }
        if (ts !== null) existing.endedAt = ts;
      } else {
        const step: NormalizedTraceStep = {
          id: `think:${key}:${i}`,
          kind: "thinking",
          title: "Reasoning",
          ts,
          endedAt: ts,
          streaming: lower.endsWith(".delta"),
          text: piece,
          raw: entry,
        };
        if (lower !== "reasoning.done") reasoningByKey.set(key, steps.length);
        steps.push(step);
      }
      continue;
    }

    // Coalesce text.delta & text.done
    if (lower === "text.delta" || lower === "text.done") {
      reasoningByKey.delete("__default__");
      const key = typeof entry.key === "string" && entry.key ? entry.key : "__default__";
      const piece = typeof entry.text === "string" ? entry.text : typeof entry.delta === "string" ? entry.delta : "";
      const existing = editStep(textByKey.get(key));
      if (existing) {
        if (lower === "text.done") {
          existing.streaming = false;
          if (piece) existing.text = piece;
          textByKey.delete(key);
        } else {
          existing.text = `${existing.text ?? ""}${piece}`;
        }
        if (ts !== null) existing.endedAt = ts;
      } else {
        const step: NormalizedTraceStep = {
          id: `reply:${key}:${i}`,
          kind: "reply",
          title: "Output",
          ts,
          endedAt: ts,
          streaming: lower.endsWith(".delta"),
          text: piece,
          raw: entry,
        };
        if (lower !== "text.done") textByKey.set(key, steps.length);
        steps.push(step);
      }
      continue;
    }

    // Any non-text/non-reasoning event closes open keyless delta streams so later segments start fresh.
    textByKey.delete("__default__");
    reasoningByKey.delete("__default__");

    // Pair tool.started + tool.done by callId
    if (lower === "tool.started") {
      const id = entry.callId;
      const callId = typeof id === "string" && id ? id : `call-${i}`;
      const toolKind = typeof entry.toolKind === "string" ? entry.toolKind : null;
      const rawTitle =
        (typeof entry.title === "string" && entry.title.trim()) ||
        (typeof entry.tool === "string" && entry.tool.trim()) ||
        (typeof entry.name === "string" && entry.name.trim()) ||
        toolKind ||
        "Tool";
      const title = cleanToolTitle(rawTitle);
      const step: NormalizedTraceStep = {
        id: `tool:${callId}:${i}`,
        kind: "tool",
        title,
        ts,
        toolKind,
        status: "running",
        rawInput: entry.input,
        inputText: formatToolInput(entry.input),
        outputText: null,
        spillRelPath: null,
        raw: entry,
      };
      toolByCallId.set(callId, steps.length);
      steps.push(step);
      continue;
    }

    if (lower === "tool.done") {
      const id = entry.callId;
      const callId = typeof id === "string" && id ? id : `call-${i}`;
      const rawStatus = String(entry.status ?? "completed").toLowerCase();
      const status: "completed" | "failed" =
        rawStatus === "failed" || rawStatus === "error" || (typeof entry.exitCode === "number" && entry.exitCode !== 0)
          ? "failed"
          : "completed";
      const outputText = typeof entry.output === "string" && entry.output.trim() ? entry.output : null;
      const spillRelPath = typeof entry.spillRelPath === "string" ? entry.spillRelPath : null;
      const exitCode = typeof entry.exitCode === "number" ? entry.exitCode : null;
      const existing = editStep(toolByCallId.get(callId) ?? state.historyTools?.get(callId));
      if (existing) {
        existing.status = status;
        existing.exitCode = exitCode;
        existing.outputText = outputText;
        existing.spillRelPath = spillRelPath;
        existing.endedAt = ts;
        if (existing.ts !== null && ts !== null && ts >= existing.ts) {
          existing.durationMs = ts - existing.ts;
        }
      } else {
        const toolKind = typeof entry.toolKind === "string" ? entry.toolKind : null;
        const rawTitle =
          (typeof entry.title === "string" && entry.title.trim()) ||
          (typeof entry.tool === "string" && entry.tool.trim()) ||
          toolKind ||
          "Tool";
        const title = cleanToolTitle(rawTitle);
        const step: NormalizedTraceStep = {
          id: `tool:${callId}:${i}`,
          kind: "tool",
          title,
          ts,
          endedAt: ts,
          toolKind,
          status,
          exitCode,
          outputText,
          spillRelPath,
          raw: entry,
        };
        toolByCallId.set(callId, steps.length);
        steps.push(step);
      }
      continue;
    }

    if (lower === "error" || lower.includes("err") || entry.error) {
      const message =
        (typeof entry.message === "string" && entry.message) ||
        (typeof entry.error === "string" && entry.error) ||
        JSON.stringify(entry);
      const code = typeof entry.code === "string" ? entry.code : null;
      steps.push({
        id: `err:${i}`,
        kind: "error",
        title: code || "Error",
        ts,
        code,
        text: message,
        raw: entry,
      });
      continue;
    }

    if (lower.includes("tool") || lower.includes("cli") || lower.includes("exec")) {
      const title =
        (typeof entry.tool === "string" && entry.tool) ||
        (typeof entry.title === "string" && entry.title) ||
        rawType ||
        "Tool";
      const pathOrIntent =
        typeof entry.path === "string" ? entry.path : typeof entry.intent === "string" ? entry.intent : null;
      steps.push({
        id: `tool-misc:${i}`,
        kind: "tool",
        title: pathOrIntent ? `${title} · ${pathOrIntent}` : title,
        ts,
        status: "completed",
        rawInput: entry.input,
        inputText: formatToolInput(entry.input),
        outputText: typeof entry.output === "string" ? entry.output : null,
        raw: entry,
      });
      continue;
    }

    // Other notable events (e.g. skill.loaded, permission.auto_allowed)
    const detail =
      typeof entry.skill === "string"
        ? entry.skill
        : typeof entry.title === "string"
          ? entry.title
          : typeof entry.message === "string"
            ? entry.message
            : typeof entry.text === "string"
              ? entry.text
              : null;
    steps.push({
      id: `ev:${i}`,
      kind: "event",
      title: rawType || "Event",
      ts,
      text: detail,
      raw: entry,
    });
  }

  for (const i of edited) {
    const step = steps[i];
    if (step) countStep(state.counts, step, 1);
  }
  for (let i = start; i < steps.length; i++) {
    const step = steps[i];
    if (step) countStep(state.counts, step, 1);
  }
  state.contextFallbackUsage = contextFallbackUsage;
  state.latestTurnUsage = latestTurnUsage;
}

function snapshotTrace(
  state: TraceState,
  turn?: CompanionTurn,
  messages: readonly CompanionPublicMessage[] = [],
): NormalizedCompanionTrace {
  const { steps, latestTurnUsage, contextFallbackUsage } = state;
  // Empty placeholders and reconciled closing replies can change positions.
  // In that case let the adapter project the resulting order from scratch.
  const nonempty = state.counts.all === steps.length ? steps : steps.filter(visibleStep);
  const cleaned = turn ? reconcileReplies(nonempty, turn, messages) : nonempty;
  const published = cleaned === steps ? steps.slice() : cleaned;
  if (nonempty === steps && (cleaned === steps || turn?.status !== "completed")) {
    state.revision = { count: steps.length, changed: state.changed, previous: state.revision?.current };
    revisions.set(published, state.revision);
  } else state.revision = undefined;
  state.changed = new Set();
  // Reconciliation only adds or removes replies.
  const counts = {
    ...state.counts,
    all: cleaned.length,
    replies: state.counts.replies + cleaned.length - nonempty.length,
  };

  return {
    steps: published,
    usage: latestTurnUsage ?? contextFallbackUsage,
    counts,
  };
}

export function normalizeCompanionTraceEntries(
  entries: Page,
  turn?: CompanionTurn,
  messages: readonly CompanionPublicMessage[] = [],
) {
  const state = traceState();
  appendTrace(state, entries, 0);
  return snapshotTrace(state, turn, messages);
}

export interface TraceRow {
  key: string;
  entry: RawTrace;
  label: string;
  at: number | null;
}

// The live overlay can be rebuilt or superseded by an equivalent historical
// event. Keep its disclosure choice across that change without retaining raw data.
export function traceDisclosureKey({ key, label, at, entry }: TraceRow) {
  const ref = entry.id ?? entry.callId;
  return JSON.stringify([key, label, at, typeof ref === "string" || typeof ref === "number" ? ref : null]);
}

function traceRow(entry: RawTrace, seq: number): TraceRow {
  return {
    entry,
    key: String(seq),
    label: String(entry.type ?? entry.kind ?? entry.tool ?? "event"),
    at: typeof entry.ts === "number" ? entry.ts : typeof entry.at === "number" ? entry.at : null,
  };
}

/** Per authorized turn and loaded pages. At most one history accumulator
 * and one overlay for the SDK's bounded live buffer. A replaced page resets
 * history. A replay, gap fill or a shifted live buffer resets only the overlay. */
export function createTraceIndex() {
  let pages: readonly Page[] = [];
  let history = traceState();
  let rows: TraceRow[] = [];
  let suffix: CompanionTraceEntry[] = [];
  let overlay: TraceState | undefined;
  let liveRows: TraceRow[] = [];
  // Replaying the bounded SDK window must not invalidate raw search results
  // for retained events when a hole fills or the oldest event drops out.
  const liveCache = new WeakMap<CompanionTraceEntry, TraceRow>();
  function retireOverlay() {
    const projected = overlay?.revision?.current;
    if (projected && overlay?.overlayEdits) {
      // The first render may already have live events. Retain its projected
      // prefix across window shifts, undoing all overlay edits (including
      // edits from earlier renders) before applying the replacement suffix.
      const count = history.steps.length;
      history.revision = { count, changed: new Set(), previous: undefined, current: { ...projected, count } };
      history.changed = overlay.overlayEdits;
    }
    overlay = undefined;
    suffix = [];
    liveRows = [];
  }
  return (
    next: readonly Page[],
    live: readonly CompanionTraceEntry[],
    turn?: CompanionTurn,
    messages?: readonly CompanionPublicMessage[],
  ) => {
    if (pages.some((page, i) => next[i] !== page)) {
      history = traceState();
      rows = [];
      pages = [];
      overlay = undefined;
      suffix = [];
      liveRows = [];
    }
    if (next.length > pages.length) {
      retireOverlay();
      rows = rows.slice();
      for (const page of next.slice(pages.length)) {
        appendTrace(history, page, rows.length);
        for (const entry of page) rows.push(traceRow(entry, rows.length));
      }
      pages = next;
    }
    const bySeq = new Map<number, CompanionTraceEntry>();
    for (const item of live) {
      if (item.seq >= rows.length && !bySeq.has(item.seq)) bySeq.set(item.seq, item);
    }
    const pending = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    if (suffix.some((item, i) => pending[i] !== item)) retireOverlay();
    let expected = (suffix.at(-1)?.seq ?? rows.length - 1) + 1;
    for (const item of pending.slice(suffix.length)) {
      let row = liveCache.get(item);
      if (!row) {
        const raw = item.data
          ? { ts: item.at, ...item.data }
          : { ts: item.at, type: item.kind, ...(item.summary ? { text: item.summary } : {}) };
        row = traceRow(raw, item.seq);
        liveCache.set(item, row);
      }
      // A missing record could be a delta or the end of any open stream.
      // Keep both fragments searchable, but never fabricate text across the
      // hole. Paging or replay rebuilds this overlay from the intact prefix.
      if (!overlay) overlay = traceState(history, item.seq === expected);
      else if (item.seq !== expected) {
        overlay.textByKey.clear();
        overlay.reasoningByKey.clear();
      }
      appendTrace(overlay, [row.entry], item.seq);
      liveRows.push(row);
      expected = item.seq + 1;
    }
    suffix = pending;
    return {
      rows: liveRows.length ? rows.concat(liveRows) : rows,
      normalized: snapshotTrace(overlay ?? history, turn, messages),
    };
  };
}

// Index raw JSON lazily. One derived value per retained row, never a second
// global copy of a turn. Large rows retain only the current match bit.
const rawSearch = new WeakMap<TraceRow, { text?: string; query: string; matches: boolean }>();
export function matchesRawTrace(row: TraceRow, query: string) {
  if (!query) return true;
  const cached = rawSearch.get(row);
  if (cached?.query === query) return cached.matches;
  const text = cached?.text ?? JSON.stringify(row.entry).toLowerCase();
  const matches = text.includes(query);
  rawSearch.set(row, { query, matches, ...(text.length <= 4096 ? { text } : {}) });
  return matches;
}

const stepSearch = new WeakMap<NormalizedTraceStep, { text?: string; query: string; matches: boolean }>();
export function matchesTraceQuery(step: NormalizedTraceStep, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const cached = stepSearch.get(step);
  if (cached?.query === q) return cached.matches;
  const hay =
    cached?.text ??
    [step.title, step.toolKind, step.text, step.inputText, step.outputText, step.code, step.spillRelPath]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  const matches = hay.includes(q);
  stepSearch.set(step, { query: q, matches, ...(hay.length <= 4096 ? { text: hay } : {}) });
  return matches;
}

const toolModels = new WeakMap<
  NormalizedTraceStep,
  {
    path: string | null;
    value: ReturnType<typeof resolveSemanticTool> & { callId: string };
  }
>();
function traceTool(step: NormalizedTraceStep, workspace?: string | null) {
  const path = workspace ?? null;
  const cached = toolModels.get(step);
  if (cached?.path === path) return cached.value;
  const rawId = step.raw.callId;
  const value = { ...resolveSemanticTool(step, path), callId: typeof rawId === "string" ? rawId : step.id };
  toolModels.set(step, { path, value });
  return value;
}

/** Keep Companion-specific trace interpretation here. Workbench owns the timeline. */
export function buildCompanionTurnThreadEntries(input: {
  turn: CompanionTurn;
  steps: readonly NormalizedTraceStep[];
  usage?: NormalizedTraceUsage | null;
  companionWorkspacePath?: string | null;
  filterKind?: TraceFilterKind;
  query?: string;
}): Entry[] {
  const { turn, steps, usage, companionWorkspacePath, filterKind = "all", query = "" } = input;
  const agentId = `companion-turn:${turn.turnId}`;
  const turnId = turn.turnId;
  const baseTs = turn.startedAt ?? turn.queuedAt;
  const isLive = turn.status === "running" || turn.status === "queued";
  let items: Item[] = [];
  const base = (id: string, createdAt = baseTs, order = items.length) => ({
    id: `${turnId}:${id}`,
    agentId,
    turnId,
    order,
    createdAt,
  });

  if (turn.inputPreview?.trim()) {
    items.push({ ...base("user", turn.queuedAt), kind: "user_message", text: turn.inputPreview.trim(), mentions: [] });
  }
  const plan: ItemOf<"plan"> | null = turn.plan?.length
    ? {
        ...base("plan"),
        kind: "plan",
        entries: turn.plan.map((p) => ({ text: p.label, status: p.status })),
      }
    : null;
  if (plan) items.push(plan);

  const offset = items.length;
  const project = (step: NormalizedTraceStep, index: number): Item => {
    const common = base(step.id, step.ts ?? baseTs, offset + index);
    const streaming = isLive && step === steps.at(-1) && step.streaming === true;
    switch (step.kind) {
      case "thinking":
        return { ...common, kind: "reasoning", text: step.text ?? "", streaming };
      case "reply":
        return { ...common, kind: "agent_message", text: step.text ?? "", streaming };
      case "tool":
        return {
          ...common,
          kind: "tool_call",
          ...traceTool(step, companionWorkspacePath),
          output: [step.outputText, step.spillRelPath].filter(Boolean).join("\n"),
          status: step.status === "failed" ? "failed" : step.status === "running" && isLive ? "running" : "completed",
          exitCode: step.exitCode ?? null,
          diffs: [],
          completedAt: step.endedAt ?? null,
        };
      case "error":
        return {
          ...common,
          kind: "error",
          code: step.code ?? "error",
          message: step.text ?? step.title,
          retryable: true,
        };
      case "event":
        return { ...common, kind: "note", text: step.text ? `${step.title} · ${step.text}` : step.title };
    }
  };

  const path = companionWorkspacePath ?? null;
  const revision = revisions.get(steps);
  const prior = revision?.current ?? revision?.previous;
  let reused = 0;
  if (
    revision &&
    prior &&
    prior.turnId === turnId &&
    prior.path === path &&
    prior.baseTs === baseTs &&
    prior.live === isLive &&
    prior.offset === offset &&
    prior.count <= revision.count
  ) {
    // Keep the new prompt and plan. Public messages follow the raw steps and
    // are always reconciled afresh, even if the trace itself did not change.
    reused = prior.count;
    const header = items;
    items = prior.items.slice(0, offset + reused);
    for (const [i, item] of header.entries()) items[i] = item;
    for (const i of revision.changed) {
      const step = steps[i];
      if (i < reused && step) items[offset + i] = project(step, i);
    }
    // Only the last text or reasoning item can stream. Appending a new step
    // or changing the public suffix can move that boundary in either direction.
    const last = items.at(-1);
    if (last && (last.kind === "agent_message" || last.kind === "reasoning")) {
      const step = steps[reused - 1];
      if (step && last.streaming !== (isLive && reused === steps.length && step.streaming === true))
        items[offset + reused - 1] = project(step, reused - 1);
    }
  }
  for (let i = reused; i < steps.length; ++i) {
    const step = steps[i];
    if (step) items.push(project(step, i));
  }
  if (revision) {
    revision.current = { turnId, path, baseTs, live: isLive, offset, count: revision.count, items };
    revision.previous = undefined;
  }

  const coreTurn: Turn = {
    id: turnId,
    agentId,
    index: 1,
    startedAt: baseTs,
    endedAt: turn.endedAt ?? null,
    message: turn.error ?? null,
    executor: turn.executor ?? null,
    model: turn.model ?? null,
    status: turn.status === "cancelled" ? "interrupted" : turn.status === "queued" ? "running" : turn.status,
    usage: usage
      ? {
          turnId,
          agentId,
          executor: turn.executor ?? "companion",
          model: turn.model ?? null,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cachedTokens ?? 0,
          cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          ...(usage.reasoningTokens ? { reasoningTokens: usage.reasoningTokens } : {}),
          contextWindow: usage.contextWindow ?? null,
          costUsd: usage.costUsd,
          updatedAt: turn.endedAt ?? baseTs,
        }
      : null,
  };
  const entries = buildEntries([coreTurn], items);
  // Companion has its own failure/recovery panel and no separate live PlanDock.
  const result = entries.filter((e) => e.k !== "unknownTurn" && e.k !== "turnEnd");
  if (isLive && plan) result.splice(items.indexOf(plan), 0, { k: "plan", id: plan.id, item: plan });
  const live = result.at(-1);
  if (live?.k === "live" && live.activity.kind === "working") {
    if (turn.status === "queued") live.activity = { kind: "sending" };
    else if (turn.activeTool)
      live.activity = { kind: "tool", title: turn.activeTool, toolKind: "execute", detail: null };
  }
  const q = query.trim().toLowerCase();
  if (!q && filterKind === "all") return result;

  // Filter after projecting so a search can never promote narration to the final answer.
  const visible = new Set<string>();
  if (filterKind === "all") {
    if (turn.inputPreview?.toLowerCase().includes(q)) visible.add(`${turnId}:user`);
    if (plan?.entries.some((p) => p.text.toLowerCase().includes(q))) visible.add(plan.id);
  }
  for (const step of steps) {
    if (filterKind === "thinking" && step.kind !== "thinking") continue;
    if (filterKind === "tools" && step.kind !== "tool") continue;
    if (filterKind === "replies" && step.kind !== "reply") continue;
    if (filterKind === "errors" && step.kind !== "error" && step.status !== "failed") continue;
    if (matchesTraceQuery(step, q)) visible.add(`${turnId}:${step.id}`);
  }
  return result.flatMap((e): Entry[] => {
    if (e.k !== "process") return visible.has(e.id) ? [e] : [];
    return e.steps
      .filter((s) => visible.has(s.id))
      .map((s) => (s.k === "tool" ? { ...s, live: s.item.status === "running" } : s));
  });
}
