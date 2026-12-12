// Auto-resume contracts and pure recovery policy helpers shared across Host, Client SDK, and Workbench UI.
import { z } from "zod";

const NonEmptyId = z.string().min(1);

/** Global Host auto-resume aggressiveness. */
export const AutoResumeMode = z.enum(["off", "safe", "aggressive"]);
export type AutoResumeMode = z.infer<typeof AutoResumeMode>;

/** Per-conversation auto-resume override stored on an Agent. */
export const AgentAutoResumeOverride = z.enum(["inherit", "enabled", "disabled"]);
export type AgentAutoResumeOverride = z.infer<typeof AgentAutoResumeOverride>;

/** Exact reason why an in-flight turn was interrupted or became unknown. */
export const TurnInterruptionKind = z.enum([
  "user_stop",
  "host_restart",
  "host_crash",
  "transport_lost",
  "archive",
  "timeout",
]);
export type TurnInterruptionKind = z.infer<typeof TurnInterruptionKind>;

/** Provenance of how a turn was admitted. */
export const TurnOrigin = z.enum(["user", "follow_up", "schedule", "orchestration", "auto_resume"]);
export type TurnOrigin = z.infer<typeof TurnOrigin>;

/** Event that triggered an auto-resume evaluation. */
export const AutoResumeTrigger = z.enum(["host_restart", "host_crash", "transport_lost", "power_resume"]);
export type AutoResumeTrigger = z.infer<typeof AutoResumeTrigger>;

/** Recovery classification for an interrupted or disconnected turn. */
export const AutoResumeTier = z.enum(["not_dispatched", "clean_interrupted", "unknown_aggressive"]);
export type AutoResumeTier = z.infer<typeof AutoResumeTier>;

/** Lifecycle status of an Agent's current auto-resume chain. */
export const AutoResumeStatus = z.enum([
  "scheduled",
  "reconciling",
  "resuming",
  "resumed",
  "skipped",
  "cancelled",
  "exhausted",
]);
export type AutoResumeStatus = z.infer<typeof AutoResumeStatus>;

/** Persisted per-Agent auto-resume ledger projected over Snapshot and SSE `agent.upserted`. */
export const AutoResumeState = z.object({
  /** Root interrupted Turn ID anchoring this recovery chain (shared across chained retries). */
  rootTurnId: NonEmptyId,
  trigger: AutoResumeTrigger,
  tier: AutoResumeTier,
  status: AutoResumeStatus,
  /** Number of auto-resume attempts already dispatched (or currently dispatching) for `rootTurnId`. */
  attempt: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  scheduledAt: z.number(),
  /** Epoch ms when the scheduled countdown/backoff will fire, or null when settled/running. */
  runAt: z.number().nullable(),
  updatedAt: z.number(),
  /** Optional human/machine reason code or explanation when skipped, exhausted, or released. */
  reason: z.string().nullable(),
  /** Tool names that were still open when the interruption occurred, when known. */
  toolNames: z.array(z.string()).optional(),
});
export type AutoResumeState = z.infer<typeof AutoResumeState>;

export const DEFAULT_AUTO_RESUME_SETTINGS = {
  mode: "aggressive" as AutoResumeMode,
  onHostRestart: true,
  onLiveDisconnect: true,
  /** Only auto-resume turns interrupted within the last 2 hours by default. */
  freshnessWindowMs: 2 * 3_600_000,
  /** Brief cancellable countdown before firing a startup/recovery resume. */
  graceDelayMs: 4_000,
  /** Maximum automatic resume attempts per interruption chain. */
  maxAttempts: 2,
  /** If an auto-resumed turn disconnects/crashes again within this window, trip circuit breaker. */
  crashLoopWindowMs: 30_000,
  /** Maximum concurrent auto-resume launches to avoid storming local CLIs / provider rate limits. */
  maxConcurrent: 2,
  /** Whether to fall back to `carried_context` if the native session reports `session_expired`. */
  allowExpiredContextCarry: false,
} as const;

export const AutoResumeSettings = z.object({
  mode: AutoResumeMode.default(DEFAULT_AUTO_RESUME_SETTINGS.mode),
  onHostRestart: z.boolean().default(DEFAULT_AUTO_RESUME_SETTINGS.onHostRestart),
  onLiveDisconnect: z.boolean().default(DEFAULT_AUTO_RESUME_SETTINGS.onLiveDisconnect),
  freshnessWindowMs: z
    .number()
    .int()
    .min(60_000)
    .max(7 * 86_400_000)
    .default(DEFAULT_AUTO_RESUME_SETTINGS.freshnessWindowMs),
  graceDelayMs: z.number().int().min(0).max(60_000).default(DEFAULT_AUTO_RESUME_SETTINGS.graceDelayMs),
  maxAttempts: z.number().int().min(1).max(5).default(DEFAULT_AUTO_RESUME_SETTINGS.maxAttempts),
  crashLoopWindowMs: z.number().int().min(5_000).max(300_000).default(DEFAULT_AUTO_RESUME_SETTINGS.crashLoopWindowMs),
  maxConcurrent: z.number().int().min(1).max(8).default(DEFAULT_AUTO_RESUME_SETTINGS.maxConcurrent),
  allowExpiredContextCarry: z.boolean().default(DEFAULT_AUTO_RESUME_SETTINGS.allowExpiredContextCarry),
});
export type AutoResumeSettings = z.infer<typeof AutoResumeSettings>;

/** Safely parses an untrusted/partial auto-resume settings object, falling back field-by-field to defaults. */
export function sanitizeAutoResumeSettings(
  raw: unknown,
  fallback: AutoResumeSettings = { ...DEFAULT_AUTO_RESUME_SETTINGS },
): AutoResumeSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...fallback };
  }
  const r = raw as Record<string, unknown>;
  const mode = AutoResumeMode.safeParse(r.mode);
  const clampInt = (v: unknown, min: number, max: number, def: number): number => {
    if (typeof v !== "number" || !Number.isFinite(v)) return def;
    return Math.max(min, Math.min(max, Math.round(v)));
  };
  return {
    mode: mode.success ? mode.data : fallback.mode,
    onHostRestart: typeof r.onHostRestart === "boolean" ? r.onHostRestart : fallback.onHostRestart,
    onLiveDisconnect: typeof r.onLiveDisconnect === "boolean" ? r.onLiveDisconnect : fallback.onLiveDisconnect,
    freshnessWindowMs: clampInt(r.freshnessWindowMs, 60_000, 7 * 86_400_000, fallback.freshnessWindowMs),
    graceDelayMs: clampInt(r.graceDelayMs, 0, 60_000, fallback.graceDelayMs),
    maxAttempts: clampInt(r.maxAttempts, 1, 5, fallback.maxAttempts),
    crashLoopWindowMs: clampInt(r.crashLoopWindowMs, 5_000, 300_000, fallback.crashLoopWindowMs),
    maxConcurrent: clampInt(r.maxConcurrent, 1, 8, fallback.maxConcurrent),
    allowExpiredContextCarry:
      typeof r.allowExpiredContextCarry === "boolean" ? r.allowExpiredContextCarry : fallback.allowExpiredContextCarry,
  };
}

/** Reads effective `AutoResumeSettings` from a Host `UserPreferencesDocument` (or null when unset). */
export function resolveAutoResumeSettings(
  prefsDoc: { data?: Record<string, unknown> } | null | undefined,
): AutoResumeSettings {
  return sanitizeAutoResumeSettings(prefsDoc?.data?.autoResume);
}

/** Computes effective auto-resume mode for a single conversation given global settings and per-Agent override. */
export function effectiveAgentAutoResumeMode(
  globalSettings: AutoResumeSettings,
  override: AgentAutoResumeOverride | null | undefined,
): AutoResumeMode {
  if (override === "disabled") return "off";
  if (override === "enabled") {
    return globalSettings.mode === "off" ? "aggressive" : globalSettings.mode;
  }
  return globalSettings.mode;
}

/** Returns true only when an interruption came from disconnect/restart rather than explicit user stop or archive. */
export function isAutoResumableInterruption(kind: TurnInterruptionKind | null | undefined): boolean {
  return kind === "host_restart" || kind === "host_crash" || kind === "transport_lost";
}

/**
 * Infers interruption provenance for turns persisted before `interruptionKind` was recorded,
 * strictly avoiding misclassifying explicit user stops or archive stops as auto-resumable.
 */
export function inferTurnInterruptionKind(turn: {
  status: string;
  message: string | null;
  interruptionKind?: TurnInterruptionKind | null | undefined;
}): TurnInterruptionKind | null {
  if (turn.interruptionKind) return turn.interruptionKind;
  if (turn.status !== "interrupted" && turn.status !== "unknown") return null;
  const msg = turn.message ?? "";
  if (msg.startsWith("Host restarted")) {
    return turn.status === "unknown" ? "host_crash" : "host_restart";
  }
  if (msg.startsWith("Connection to Agent was lost")) {
    return "transport_lost";
  }
  if (msg.startsWith("Stopped before archiving")) {
    return "archive";
  }
  if (msg.startsWith("Stopped") || msg.startsWith("Agent did not confirm stop")) {
    return "user_stop";
  }
  return null;
}

/** Deterministic idempotent command ID for an auto-resume attempt on an interruption chain. */
export function autoResumeCommandId(rootTurnId: string, attempt: number): string {
  return `auto-resume:${rootTurnId}:${attempt}`;
}

/** Whether an Agent's `autoResumeState` currently has pending/in-flight automatic recovery work. */
export function isAutoResumePending(state: AutoResumeState | null | undefined): boolean {
  return state?.status === "scheduled" || state?.status === "reconciling" || state?.status === "resuming";
}

const TRIGGER_DESC: Record<AutoResumeTrigger, string> = {
  host_restart: "Host restart",
  host_crash: "unexpected Host restart",
  transport_lost: "connection loss to the Agent runtime",
  power_resume: "system sleep/network interruption",
};

/**
 * Builds the continuation prompt sent on automatic session resume.
 * Tier B (`clean_interrupted`) resumes directly; Tier C (`unknown_aggressive`) adds an explicit
 * read-only workspace verification guardrail so side-effecting steps are not blindly duplicated.
 */
export function buildAutoResumePrompt(input: {
  tier: "clean_interrupted" | "unknown_aggressive";
  trigger: AutoResumeTrigger;
  toolNames?: readonly string[] | undefined;
}): string {
  const triggerText = TRIGGER_DESC[input.trigger];
  if (input.tier === "clean_interrupted") {
    return `[Ramulus Auto-Resume] The previous turn was cleanly interrupted by a ${triggerText}. Continue from where you left off in this conversation and complete the remaining work without repeating what was already delivered.`;
  }
  const uniqueTools = [...new Set((input.toolNames ?? []).map((t) => t.trim()).filter(Boolean))].slice(0, 6);
  const toolClause =
    uniqueTools.length > 0 ? ` Tools that were still running at disconnect: ${uniqueTools.join(", ")}.` : "";
  return `[Ramulus Auto-Resume · Unconfirmed State] The previous turn was interrupted by a ${triggerText} while execution was in flight, so the outcome of the last step is unconfirmed.${toolClause} Before repeating any action with side effects, first inspect the current workspace state with read-only checks (such as git status, relevant files, or command artifacts) to see what already took effect, then continue and finish the remaining task.`;
}
