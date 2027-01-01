// Aggregate Usage, Cost & Quota Analytics across Ramulus `turn_usage` AND local native CLI
// session telemetry (Claude Code, Codex, Pi, OpenCode, GitHub Copilot, Gemini CLI, Qwen Code, Antigravity),
// with automatic Ramulus-vs-native deduplication, model cost estimation, local-timezone daily
// rollups, workspace/project/session attribution, live subscription quotas, and monthly budget alerts.
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  isAnonymousMagpieKey,
  isLocalMagpieEndpoint,
  magpieProfileDirectory,
  type NativeRateLimitSnapshot,
  type NativeUsageRootTarget,
  NativeUsageScanCache,
  type NativeUsageScanResult,
  type NativeUsageSourceId,
  normalizeCwdKey,
  type ReadOnlySqliteRunner,
  scanNativeUsage,
} from "@ramulus/agents";
import {
  type AccountSummary,
  type AgentProfile,
  type ExecutorBinding,
  type ExecutorInfo,
  estimateModelCostUsd,
  estimatePromptCacheSavingsUsd,
  quotaHeadroom,
  quotaSubjectMatches,
  RateLimitSummary,
  sameLoginIdentity,
  type UsageBreakdownRow,
  UsageBudgetConfig,
  type UsageCostSource,
  type UsageDailyBucket,
  type UsageExecutorQuota,
  type UsageOriginKind,
  type UsageQuotaWindow,
  UsageRange,
  type UsageSessionRow,
  UsageSourceScope,
  type UsageSourceStat,
  type UsageSummaryReport,
  type UsageTotals,
  usageExecutorDisplayName,
} from "@ramulus/core";
import {
  type MagpieQuotaEndpoint,
  MagpieQuotaReader,
  type MagpieQuotaRecheck,
  magpieCredentialKey,
  normalizeMagpieProviderExecutor,
  normalizePlanLabel,
} from "../agents/magpie-quotas.ts";
import {
  accountCommandEnv,
  currentProbeQuota,
  profileLaunchConfig,
  unconfirmedQuotaRecovery,
} from "../agents/profiles.ts";
import { allQuotaWindowsExpired, quotaExpiry, UsageQuotaCache } from "../agents/usage-quota-cache.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Db } from "../storage/db.ts";
import type { Repo } from "../storage/repo.ts";
import type { ExecutorQuotaUpdate, Executors } from "./agents/executors.ts";

const USAGE_BUDGET_KV_KEY = "usage_budget";
const DAY_MS = 86_400_000;
const NATIVE_SCAN_TTL_MS = 15_000;
const LIVE_QUOTA_TTL_MS = 60_000;
const LIVE_QUOTA_PROBE_TIMEOUT_MS = 16_000;
const MAX_PROBED_PROFILES = 6;
const TOP_SESSIONS_LIMIT = 20;

export class UsageError extends Error {
  readonly status: 400;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UsageError";
    this.status = 400;
    this.code = code;
  }
}

interface JoinedUsageRow {
  turn_id: string;
  agent_id: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  recorded_at: number;
  executor: string | null;
  model: string | null;
  reasoning_tokens: number | null;
  agent_title: string | null;
  agent_native_executor: string | null;
  agent_native_id: string | null;
  workspace_id: string | null;
  workspace_name: string | null;
  project_id: string | null;
  project_name: string | null;
}

export interface UsageAnalyticsServiceOptions {
  db: Db;
  repo: Repo;
  executors?: Executors;
  vault?: SecretVault;
  env?: NodeJS.ProcessEnv;
  /** Override native disk usage roots (defaults to local CLI roots + isolated profiles). */
  nativeRoots?: readonly NativeUsageRootTarget[];
  gatewayProfileRoot?: string;
  /** Enable zero-process local native CLI usage scanning (default: true). */
  enableNativeScan?: boolean;
  /** Enable bounded live quota probes (adapter `readRateLimits` + local Magpie gateway, default: true). */
  enableLiveQuotas?: boolean;
  /** Optional custom fetch implementation for gateway quota tests. */
  fetchFn?: typeof fetch;
  /** Optional read-only SQLite query port for external native CLI usage databases (e.g. OpenCode, Antigravity). */
  queryReadOnlySqlite?: ReadOnlySqliteRunner;
  now?: () => number;
}

export interface GetUsageSummaryOptions {
  /** Trusted Host grant identity and revision. Never supplied by a request parameter. */
  quotaAuthorizationKey?: string;
  authorizeQuotaRead?: () => Promise<boolean>;
  /** Capture the event cursor synchronously with the quota projection. */
  onQuotasProjected?: () => void;
  allowQuotaRecheck?: boolean;
  source?: string;
  tzOffsetMinutes?: number;
  includeQuotas?: boolean;
  refresh?: boolean;
  allowedWorkspaceIds?: ReadonlySet<string> | null;
  signal?: AbortSignal;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clampTzOffsetMinutes(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(raw)));
}

function localDayString(ts: number, tzOffsetMinutes: number): string {
  const shifted = new Date(ts + tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localMonthBounds(
  ts: number,
  tzOffsetMinutes: number,
): { monthStartMs: number; dayOfMonth: number; daysInMonth: number } {
  const offsetMs = tzOffsetMinutes * 60_000;
  const shifted = new Date(ts + offsetMs);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const dayOfMonth = shifted.getUTCDate();
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const monthStartMs = Date.UTC(y, m, 1) - offsetMs;
  return { monthStartMs, dayOfMonth, daysInMonth };
}

function rangeCutoff(range: UsageRange, now: number, tzOffsetMinutes: number): number {
  if (range === "all") return 0;
  const offset = tzOffsetMinutes * 60_000;
  const today = Math.floor((now + offset) / DAY_MS) * DAY_MS - offset;
  return today - (Number.parseInt(range, 10) - 1) * DAY_MS;
}

interface TotalsAccumulator extends UsageTotals {
  sessionIds: Set<string>;
  hasReported: boolean;
  hasEstimated: boolean;
  hasUnpriced: boolean;
  hasRamulus: boolean;
  hasNative: boolean;
}

function createTotalsAcc(): TotalsAccumulator {
  return {
    turns: 0,
    sessions: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
    estimatedCacheSavingsUsd: 0,
    costSource: "unpriced",
    sessionIds: new Set<string>(),
    hasReported: false,
    hasEstimated: false,
    hasUnpriced: false,
    hasRamulus: false,
    hasNative: false,
  };
}

interface UsageDelta {
  sessionKey: string;
  origin: "ramulus" | "native";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  reportedCostUsd: number;
  effectiveCostUsd: number;
  costKind: "reported" | "estimated" | "unpriced";
  cacheSavingsUsd: number;
}

function accumulateTotals(acc: TotalsAccumulator, delta: UsageDelta): void {
  acc.turns += 1;
  acc.sessionIds.add(delta.sessionKey);
  acc.sessions = acc.sessionIds.size;
  acc.inputTokens += delta.inputTokens;
  acc.outputTokens += delta.outputTokens;
  acc.cacheReadTokens += delta.cacheReadTokens;
  acc.cacheWriteTokens += delta.cacheWriteTokens;
  acc.reasoningTokens += delta.reasoningTokens;
  acc.reportedCostUsd = roundUsd(acc.reportedCostUsd + delta.reportedCostUsd);
  acc.estimatedCostUsd = roundUsd(acc.estimatedCostUsd + delta.effectiveCostUsd);
  acc.estimatedCacheSavingsUsd = roundUsd(acc.estimatedCacheSavingsUsd + delta.cacheSavingsUsd);
  if (delta.costKind === "reported") acc.hasReported = true;
  else if (delta.costKind === "estimated") acc.hasEstimated = true;
  else acc.hasUnpriced = true;
  if (delta.origin === "ramulus") acc.hasRamulus = true;
  else acc.hasNative = true;
}

function resolveCostSource(acc: TotalsAccumulator): UsageCostSource {
  if (acc.hasReported && (acc.hasEstimated || acc.hasUnpriced)) return "mixed";
  if (acc.hasReported) return "reported";
  if (acc.hasEstimated) return "estimated";
  return "unpriced";
}

function resolveOriginKind(acc: TotalsAccumulator): UsageOriginKind {
  if (acc.hasRamulus && acc.hasNative) return "mixed";
  if (acc.hasNative) return "native";
  return "ramulus";
}

function finalizeTotals(acc: TotalsAccumulator): UsageTotals {
  return {
    turns: acc.turns,
    sessions: acc.sessionIds.size,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    reasoningTokens: acc.reasoningTokens,
    reportedCostUsd: acc.reportedCostUsd,
    estimatedCostUsd: acc.estimatedCostUsd,
    estimatedCacheSavingsUsd: acc.estimatedCacheSavingsUsd,
    costSource: resolveCostSource(acc),
  };
}

function computeEffectiveCost(
  reportedUsd: number | null,
  model: string | null,
  tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
): { reportedCostUsd: number; effectiveCostUsd: number; costKind: "reported" | "estimated" | "unpriced" } {
  if (typeof reportedUsd === "number" && Number.isFinite(reportedUsd) && reportedUsd > 0) {
    const clean = roundUsd(reportedUsd);
    return { reportedCostUsd: clean, effectiveCostUsd: clean, costKind: "reported" };
  }
  const est = estimateModelCostUsd(model, tokens);
  if (est.matched && !est.localFree && est.usd > 0) {
    return { reportedCostUsd: 0, effectiveCostUsd: est.usd, costKind: "estimated" };
  }
  return { reportedCostUsd: 0, effectiveCostUsd: 0, costKind: "unpriced" };
}

interface WorkspaceMatchEntry {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  normPath: string;
}

function matchWorkspace(normCwd: string, workspaces: readonly WorkspaceMatchEntry[]): WorkspaceMatchEntry | null {
  if (!normCwd) return null;
  for (const ws of workspaces) {
    if (!ws.normPath) continue;
    if (normCwd === ws.normPath) return ws;
    const prefix = ws.normPath.endsWith("/") || ws.normPath.endsWith("\\") ? ws.normPath : `${ws.normPath}/`;
    const winPrefix = ws.normPath.endsWith("\\") ? ws.normPath : `${ws.normPath}\\`;
    if (normCwd.startsWith(prefix) || normCwd.startsWith(winPrefix)) return ws;
  }
  return null;
}

const NATIVE_SOURCE_LABELS: Record<NativeUsageSourceId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  kilo: "Kilo",
  "minimax-code": "MiniMax Code",
  "factory-droid": "Factory Droid",
  codebuddy: "CodeBuddy",
  copilot: "GitHub Copilot",
  gemini: "Gemini CLI",
  qwen: "Qwen Code",
  agy: "Antigravity",
  grok: "Grok Build",
};

interface BreakdownAcc {
  key: string;
  label: string;
  sublabel: string | null;
  executor: string | null;
  totals: TotalsAccumulator;
}

interface SessionAcc {
  key: string;
  title: string;
  executor: string;
  executorLabel: string;
  model: string | null;
  projectId: string | null;
  projectLabel: string | null;
  workspaceId: string | null;
  workspaceLabel: string | null;
  agentId: string | null;
  nativeId: string | null;
  origin: "ramulus" | "native";
  updatedAt: number;
  totals: TotalsAccumulator;
}

type QuotaTarget = {
  key: string;
  executor: string;
  account: AccountSummary;
  profile?: AgentProfile;
  binding?: ExecutorBinding;
  isDefault: boolean;
};

type QuotaReaders = {
  key: string;
  native: UsageQuotaCache<RateLimitSummary>;
  gateways: MagpieQuotaReader;
  lifetime: AbortController;
  scan?: { sinceMs: number; refresh: boolean; task: Promise<NativeUsageScanResult> };
};

type QuotaRead = {
  // Only Usage requests have a grant-scoped cache. Member probes share their ordering.
  readers?: QuotaReaders;
  previous: RateLimitSummary | null;
  snapshot?: ReturnType<UsageQuotaCache<RateLimitSummary>["get"]>;
};

function quotaUpdate(account: AccountSummary, snapshot: NonNullable<QuotaRead["snapshot"]>, now: number) {
  if (
    !account.stableIdentity ||
    !account.isActive ||
    !account.id.trim() ||
    !account.provider.trim() ||
    account.authKind !== "subscription_oauth" ||
    account.status === "invalid" ||
    account.status === "expired" ||
    (account.expiresAt != null && account.expiresAt <= now)
  )
    return;
  const prior = account.rateLimits && quotaSubjectMatches(account.rateLimits, account) ? account.rateLimits : null;
  const value = snapshot.value;
  if (value && prior && value.updatedAt < prior.updatedAt && !snapshot.readError) return;
  // A failed read can invalidate a previous observation for routing. Never promote its
  // retained value to fresh evidence or manufacture a new time, denial or login state.
  let rateLimits: RateLimitSummary;
  let status = account.status;
  const denied = value?.ordinaryUsageAllowed === false || value?.spendControlReached === true;
  if (
    snapshot.readError ||
    !value ||
    value.stale ||
    now - value.updatedAt >= LIVE_QUOTA_TTL_MS ||
    (!denied && allQuotaWindowsExpired(now, value.windows))
  ) {
    if (!prior || prior.stale) return;
    rateLimits = { ...prior, stale: true };
  } else {
    if (!quotaSubjectMatches(value, account) || value.updatedAt > now) return;
    rateLimits = value;
    // Only affirmative readback can clear a global refusal. A model-specific 100% window
    // stays scoped to that model and must never become an account-wide status.
    if (denied) status = "rate_limited";
    else if (status === "rate_limited" && value.ordinaryUsageAllowed === true) status = "active";
  }
  const changed =
    status !== account.status || !isDeepStrictEqual(prior, { ...rateLimits, updatedAt: prior?.updatedAt });
  if (!changed && prior?.updatedAt === rateLimits.updatedAt) return;
  return { status, rateLimits: structuredClone(rateLimits), changed };
}

function sameAccount(first: AccountSummary, second: AccountSummary) {
  return (
    first.id === second.id &&
    first.provider === second.provider &&
    first.workspaceAccountId === second.workspaceAccountId &&
    first.organizationId === second.organizationId
  );
}

function uniqueActive(ex: ExecutorInfo | undefined) {
  const auth = ex?.auth;
  if (!ex || !auth || auth.state === "unauthenticated" || auth.state === "unknown" || ex.readiness.catalogFallback)
    return;
  const active = auth.accounts.filter((account) => account.isActive);
  const [account] = active;
  if (!account?.id || active.length !== 1 || (auth.activeAccountId && auth.activeAccountId !== account.id)) return;
  return account;
}

function toUsageQuotaWindows(rl: RateLimitSummary | null | undefined): UsageQuotaWindow[] {
  return (rl?.windows ?? []).map((w) => ({
    ...structuredClone(w),
    group: w.group ?? null,
    resetsAt: w.resetsAt !== null && w.resetsAt > 0 ? w.resetsAt : null,
    displayValue: w.displayValue ?? null,
    textOnly: w.textOnly === true,
  }));
}

function quotaState(
  account: AccountSummary | null,
  live: ReturnType<UsageQuotaCache<RateLimitSummary>["get"]>,
  now: number,
  unconfirmed = false,
) {
  const fallback = account?.rateLimits && quotaSubjectMatches(account.rateLimits, account) ? account.rateLimits : null;
  const readError =
    live?.readError ?? (!live?.value && account?.rateLimits && !fallback ? ("identity_changed" as const) : undefined);
  const rl =
    unconfirmed || readError === "identity_changed"
      ? null
      : live?.value && (!fallback || live.value.updatedAt >= fallback.updatedAt)
        ? live.value
        : fallback;
  const windows = toUsageQuotaWindows(rl);
  const stale = Boolean(readError || rl?.stale || allQuotaWindowsExpired(now, windows));
  const headroom = quotaHeadroom(readError && rl ? { ...rl, stale: true } : rl, now);
  let status: UsageExecutorQuota["status"] = "unknown";
  if (unconfirmed || account?.status === "invalid") status = "error";
  else if (account?.status === "expired" || (account?.expiresAt != null && account.expiresAt <= now))
    status = "expired";
  else if (readError === "identity_changed") status = "unknown";
  else if (headroom.exhausted || account?.status === "rate_limited") status = "rate_limited";
  else if (!stale && !headroom.expired && (account || rl))
    status = account?.status === "available" ? "available" : "active";
  return {
    status,
    stale,
    windows,
    ...(readError ? { readError } : {}),
    ordinaryUsageAllowed:
      rl?.ordinaryUsageAllowed === false ? false : stale ? null : (rl?.ordinaryUsageAllowed ?? null),
    spendControlReached: rl?.spendControlReached ?? null,
    resetCreditsAvailable: rl?.resetCreditsAvailable ?? null,
    balanceDisplay: rl?.balanceDisplay ?? null,
    updatedAt: rl?.updatedAt ?? null,
  };
}

function quotaSortRank(q: UsageExecutorQuota): number {
  if (q.status === "expired" || q.status === "error") return 4;
  if (q.stale) return 3;
  if (q.windows.some((w) => !w.textOnly)) return q.isActive ? 0 : 1;
  if (q.authKind === "subscription_oauth" || q.plan || q.balanceDisplay) return 2;
  return 2.5;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export class UsageAnalyticsService {
  readonly #db: Db;
  readonly #repo: Repo;
  readonly #executors: Executors | undefined;
  readonly #vault: SecretVault | undefined;
  readonly #env: NodeJS.ProcessEnv;
  readonly #nativeRoots: readonly NativeUsageRootTarget[] | undefined;
  readonly #gatewayProfileRoot: string | undefined;
  readonly #enableNativeScan: boolean;
  readonly #enableLiveQuotas: boolean;
  readonly #fetchFn: typeof fetch | undefined;
  readonly #queryReadOnlySqlite: ReadOnlySqliteRunner | undefined;
  readonly #now: () => number;
  readonly #nativeFileCache = new NativeUsageScanCache();
  #cachedNativeScan: {
    readers: QuotaReaders;
    scannedAt: number;
    sinceMs: number;
    result: NativeUsageScanResult;
  } | null = null;
  readonly #quotaReaders = new Map<string, QuotaReaders>();
  readonly #quotaReads = new Map<string, QuotaRead>();
  readonly #gatewayThrottle = new Map<string, number>();
  readonly #loginGenerations = new WeakMap<object, number>();
  #nextGeneration = 0;

  constructor(options: UsageAnalyticsServiceOptions) {
    this.#db = options.db;
    this.#repo = options.repo;
    this.#executors = options.executors;
    this.#vault = options.vault;
    this.#env = options.env ?? process.env;
    this.#nativeRoots = options.nativeRoots;
    this.#gatewayProfileRoot = options.gatewayProfileRoot;
    this.#enableNativeScan = options.enableNativeScan !== false;
    this.#enableLiveQuotas = options.enableLiveQuotas !== false;
    this.#fetchFn = options.fetchFn;
    this.#queryReadOnlySqlite = options.queryReadOnlySqlite;
    this.#now = options.now ?? (() => Date.now());
  }

  getBudget(): UsageBudgetConfig {
    const raw = this.#repo.getKv<unknown>(USAGE_BUDGET_KV_KEY);
    if (!raw) return UsageBudgetConfig.parse({});
    const parsed = UsageBudgetConfig.safeParse(raw);
    return parsed.success ? parsed.data : UsageBudgetConfig.parse({});
  }

  updateBudget(rawInput: unknown): UsageBudgetConfig {
    const parsed = UsageBudgetConfig.safeParse(rawInput);
    if (!parsed.success) {
      throw new UsageError("invalid_budget", parsed.error.issues[0]?.message ?? "Invalid usage budget configuration");
    }
    this.#repo.setKv(USAGE_BUDGET_KV_KEY, parsed.data, this.#now());
    return parsed.data;
  }

  #extraProfileRoots(): NativeUsageRootTarget[] {
    const extra: NativeUsageRootTarget[] = [];
    let profiles: ReturnType<Repo["agentProfiles"]> = [];
    try {
      profiles = this.#repo.agentProfiles();
    } catch {
      return extra;
    }
    if (this.#gatewayProfileRoot) {
      // MiniMax keeps native history under its active configuration directory.
      for (const cred of this.#repo.vaultCredentials()) {
        if (
          cred.kind !== "custom_gateway" ||
          cred.provider !== "magpie" ||
          !cred.baseUrl ||
          !isLocalMagpieEndpoint(cred.baseUrl)
        )
          continue;
        const dir = magpieProfileDirectory(this.#gatewayProfileRoot, "minimax-code", cred.baseUrl, cred.id);
        extra.push({
          source: "minimax-code",
          rootPath: join(dir, "v2", "sqlite", "runtime-state.sqlite"),
          profileName: cred.label,
        });
      }
    }
    for (const p of profiles) {
      if (!p.directory) continue;
      if (p.executor === "claude") {
        extra.push({ source: "claude", rootPath: join(p.directory, "projects"), profileName: p.name });
      } else if (p.executor === "codex") {
        extra.push({ source: "codex", rootPath: join(p.directory, "sessions"), profileName: p.name });
      } else if (p.executor === "pi") {
        extra.push({ source: "pi", rootPath: join(p.directory, "sessions"), profileName: p.name });
      } else if (p.executor === "gemini") {
        extra.push({ source: "gemini", rootPath: join(p.directory, ".gemini", "tmp"), profileName: p.name });
        extra.push({ source: "gemini", rootPath: join(p.directory, "tmp"), profileName: p.name });
      } else if (p.executor === "copilot") {
        extra.push({
          source: "copilot",
          rootPath: join(p.directory, "config", "copilot", "session-state"),
          profileName: p.name,
        });
        extra.push({
          source: "copilot",
          rootPath: join(p.directory, "data", "copilot", "session-state"),
          profileName: p.name,
        });
        extra.push({ source: "copilot", rootPath: join(p.directory, "session-state"), profileName: p.name });
      } else if (p.executor === "factory-droid") {
        extra.push({ source: p.executor, rootPath: join(p.directory, ".factory", "sessions"), profileName: p.name });
      } else if (p.executor === "codebuddy") {
        extra.push({ source: p.executor, rootPath: join(p.directory, "projects"), profileName: p.name });
      } else if (p.executor === "kilo") {
        extra.push({ source: "kilo", rootPath: join(p.directory, "data", "kilo", "kilo.db"), profileName: p.name });
      } else if (p.executor === "minimax-code") {
        extra.push({
          source: "minimax-code",
          rootPath: join(p.directory, "v2", "sqlite", "runtime-state.sqlite"),
          profileName: p.name,
        });
      } else if (p.executor === "opencode") {
        extra.push({
          source: "opencode",
          rootPath: join(p.directory, "data", "opencode", "opencode.db"),
          profileName: p.name,
        });
        extra.push({ source: "opencode", rootPath: join(p.directory, "opencode.db"), profileName: p.name });
      } else if (p.executor === "agy") {
        extra.push({ source: "agy", rootPath: join(p.directory, "antigravity-cli", "brain"), profileName: p.name });
      } else if (p.executor === "grok") {
        extra.push({ source: "grok", rootPath: join(p.directory, "sessions"), profileName: p.name });
      }
    }
    return extra;
  }

  async #scanNative(
    readers: QuotaReaders,
    sinceMs: number,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<NativeUsageScanResult | null> {
    if (!this.#enableNativeScan) return null;
    const now = this.#now();
    if (
      !refresh &&
      this.#cachedNativeScan?.readers === readers &&
      now - this.#cachedNativeScan.scannedAt < NATIVE_SCAN_TTL_MS &&
      this.#cachedNativeScan.sinceMs <= sinceMs
    ) {
      return this.#cachedNativeScan.result;
    }
    if (refresh && this.#cachedNativeScan?.readers === readers) {
      this.#cachedNativeScan = null;
    }
    const running = readers.scan;
    if (running) {
      if (running.sinceMs <= sinceMs && (!refresh || running.refresh)) return awaitWithAbort(running.task, signal);
      await awaitWithAbort(running.task, signal);
      return this.#scanNative(readers, sinceMs, refresh, signal);
    }
    // Keep the shared single-flight disk scan independent of one caller's AbortSignal (e.g. React StrictMode
    // remount or range toggle) so one aborted request never poisons concurrent or subsequent readers.
    const task = scanNativeUsage({
      env: this.#env,
      ...(this.#nativeRoots !== undefined ? { roots: this.#nativeRoots } : { extraRoots: this.#extraProfileRoots() }),
      sinceMs,
      cache: this.#nativeFileCache,
      ...(this.#queryReadOnlySqlite ? { queryReadOnlySqlite: this.#queryReadOnlySqlite } : {}),
    })
      .then((result) => {
        if (!readers.lifetime.signal.aborted)
          this.#cachedNativeScan = { readers, scannedAt: this.#now(), sinceMs, result };
        return result;
      })
      .finally(() => {
        if (readers.scan?.task === task) delete readers.scan;
      });
    readers.scan = { sinceMs, refresh, task };
    return awaitWithAbort(task, signal);
  }

  #resolveMagpieEndpoints(): MagpieQuotaEndpoint[] {
    const endpoints: MagpieQuotaEndpoint[] = [];
    let creds: ReturnType<Repo["vaultCredentials"]> = [];
    try {
      creds = this.#repo.vaultCredentials();
    } catch {
      return endpoints;
    }
    for (const cred of creds) {
      const pLower = cred.provider.trim().toLowerCase();
      const isMagpie = pLower === "magpie" || Boolean(cred.baseUrl && /:3425(?:\/|$)/.test(cred.baseUrl));
      if (!isMagpie || !cred.baseUrl) continue;
      const cleanLabel = cred.label?.trim();
      const local = isLocalMagpieEndpoint(cred.baseUrl);
      endpoints.push({
        baseUrl: cred.baseUrl,
        supportsRecheck:
          pLower === "magpie" &&
          cred.kind === "custom_gateway" &&
          !cred.headerNames?.length &&
          cred.verifyStatus !== "invalid" &&
          Boolean(this.#vault),
        credentialId: cred.id,
        configRevision: cred.configRevision ?? String(cred.updatedAt),
        readBearerToken: () => {
          const rec = this.#vault?.readSecrets(cred.id);
          if (this.#vault && !rec) throw new Error("Gateway credential unavailable");
          const token = rec?.secrets.apiKey ?? rec?.secrets.token ?? rec?.secrets.bearerToken;
          return local && isAnonymousMagpieKey(token) ? null : (token ?? null);
        },
        label: !cleanLabel || /^magpie local gateway$/i.test(cleanLabel) ? "Magpie" : cleanLabel,
      });
    }
    return endpoints;
  }

  #gatewayOptions(refresh: boolean, allowRecheck = false) {
    return {
      endpoints: this.#resolveMagpieEndpoints(),
      allowRecheck,
      env: this.#executors?.runtimeEnv() ?? this.#env,
      refresh,
      ...(this.#fetchFn ? { fetchFn: this.#fetchFn } : {}),
      now: this.#now,
    };
  }

  #readers(authorizationKey?: string, workspaces?: ReadonlySet<string> | null) {
    const key = JSON.stringify([authorizationKey, workspaces && !authorizationKey ? [...workspaces].sort() : null]);
    const readers = this.#quotaReaders.get(key) ?? {
      key,
      native: new UsageQuotaCache<RateLimitSummary>(),
      gateways: new MagpieQuotaReader(this.#gatewayThrottle),
      lifetime: new AbortController(),
    };
    this.#quotaReaders.delete(key);
    this.#quotaReaders.set(key, readers);
    const oldest = this.#quotaReaders.keys().next().value;
    if (this.#quotaReaders.size > 32 && oldest !== undefined) this.#discardReaders(oldest);
    return readers;
  }

  forgetQuotaAuthorization(authorizationKey: string) {
    this.#discardReaders(JSON.stringify([authorizationKey, null]));
  }

  #discardReaders(key: string) {
    const readers = this.#quotaReaders.get(key);
    if (!readers) return;
    readers.lifetime.abort();
    for (const [id, read] of this.#quotaReads) if (read.readers === readers) this.#quotaReads.delete(id);
    if (readers === this.#cachedNativeScan?.readers) this.#cachedNativeScan = null;
    this.#quotaReaders.delete(key);
  }

  async recheckGatewayQuota(request: MagpieQuotaRecheck, signal?: AbortSignal, authorizationKey?: string) {
    if (!this.#enableLiveQuotas) return "unsupported";
    const readers = this.#quotaReaders.get(JSON.stringify([authorizationKey, null]));
    if (!readers) return "unsupported";
    const { gateways } = readers;
    return gateways.recheck(
      { ...this.#gatewayOptions(true, true), ...(signal ? { signal } : {}) },
      {
        ...request,
        authorize: async (key, revision) =>
          (await request.authorize(key, revision)) &&
          this.#quotaReaders.get(JSON.stringify([authorizationKey, null])) === readers &&
          gateways.hasTarget(this.#gatewayOptions(false), key, revision),
      },
    );
  }

  #quotaInventory() {
    const executors = this.#executors?.list() ?? [];
    const profiles = this.#repo.agentProfiles();
    const defaults = new Map(
      this.#repo
        .executorBindings()
        .filter((b) => b.scope.kind === "executor_default")
        .map((b) => [b.executor, b]),
    );
    const native = new Map<string, QuotaTarget>();
    const isolated = new Map<string, QuotaTarget>();
    const byExecutor = new Map(executors.map((ex) => [ex.id, ex]));
    const targetFor = (
      executor: string,
      account: AccountSummary,
      isDefault: boolean,
      profile?: AgentProfile,
      poolRevision?: string | number,
    ) => {
      const binding = defaults.get(executor);
      const auth = isDefault ? byExecutor.get(executor)?.auth : undefined;
      // Executors installs a new auth snapshot after login/readback. Its object identity distinguishes
      // A → B → A even with an unchanged account id, a frozen clock and no intervening Usage call.
      if (auth && !this.#loginGenerations.has(auth)) this.#loginGenerations.set(auth, ++this.#nextGeneration);
      const key = JSON.stringify([
        executor,
        profile?.id,
        profile?.directory,
        profile?.configRevision ?? profile?.createdAt,
        profile?.updatedAt,
        binding?.id,
        binding?.updatedAt,
        binding?.target,
        poolRevision,
        auth && this.#loginGenerations.get(auth),
        auth?.lastCheckedAt,
        account.provider,
        account.source,
        account.authKind,
        account.isActive,
        account.stableIdentity,
        account.id,
        account.workspaceAccountId,
        account.organizationId,
      ]);
      return { key, executor, account, isDefault, ...(profile ? { profile } : {}), ...(binding ? { binding } : {}) };
    };

    for (const ex of executors) {
      const binding = defaults.get(ex.id)?.target;
      const kind = binding?.kind;
      let poolRevision: string | number | undefined;
      if (binding?.kind === "account_pool") {
        // Only a single native member identifies the shared store unambiguously.
        const pool = this.#repo.accountPool(binding.poolId);
        if (
          pool?.executor !== ex.id ||
          pool.members.length !== 1 ||
          !pool.members[0]?.enabled ||
          pool.members[0].target.kind !== "native_default"
        )
          continue;
        poolRevision = pool.configRevision ?? pool.updatedAt;
      } else if (kind && kind !== "native_default" && kind !== "native_account") continue;
      if (ex.id === "ramulus" || (ex.readiness.status !== "ready" && ex.readiness.status !== "partial")) continue;
      const account = uniqueActive(ex);
      if (
        binding?.kind === "native_account" &&
        (binding.accountId !== account?.id ||
          (binding.provider && binding.provider !== account.provider) ||
          (binding.workspaceAccountId !== undefined &&
            binding.workspaceAccountId !== (account.workspaceAccountId ?? null)) ||
          (binding.organizationId !== undefined && binding.organizationId !== (account.organizationId ?? null)))
      )
        continue;
      if (account && account.source === "native_store")
        native.set(ex.id, targetFor(ex.id, account, true, undefined, poolRevision));
    }

    for (const profile of profiles) {
      if (profile.loginUnconfirmed) continue;
      const target = defaults.get(profile.executor)?.target;
      const isDefault = target?.kind === "isolated_profile" && target.profileId === profile.id;
      const active = isDefault ? uniqueActive(byExecutor.get(profile.executor)) : undefined;
      const account = profile.lastAccountSummary ?? active;
      if (!account || (isDefault && (!active || !sameAccount(active, account)))) continue;
      isolated.set(profile.id, targetFor(profile.executor, account, isDefault, profile));
    }

    const keys = new Set([...native.values(), ...isolated.values()].map(({ key }) => key));
    for (const key of this.#quotaReads.keys()) if (!keys.has(key)) this.#quotaReads.delete(key);
    for (const readers of this.#quotaReaders.values()) readers.native.retain(keys);
    return { executors, profiles, defaults, native, isolated };
  }

  // The read object is a request token even when two observations have the same
  // timestamp and value. Only real I/O can take ownership from another request.
  #beginQuotaRead(key: string, account: AccountSummary, readers?: QuotaReaders) {
    const read: QuotaRead = { previous: structuredClone(account.rateLimits), ...(readers ? { readers } : {}) };
    this.#quotaReads.set(key, read);
    return read;
  }

  beginProfileQuotaProbe(profileId: string) {
    const target = this.#quotaInventory().isolated.get(profileId);
    if (!target) return;
    const read = this.#beginQuotaRead(target.key, target.account);
    return () =>
      this.#quotaInventory().isolated.get(profileId)?.key === target.key && this.#quotaReads.get(target.key) === read;
  }

  beginNativeQuotaProbe(executor: string) {
    const target = this.#quotaInventory().native.get(executor);
    if (!target?.account.stableIdentity || target.account.authKind !== "subscription_oauth") return;
    const { key, account } = target;
    const read = this.#beginQuotaRead(key, account);
    const current = () => {
      const live = this.#quotaInventory().native.get(executor);
      return (
        live?.key === key &&
        live.account === account &&
        this.#quotaReads.get(key) === read &&
        isDeepStrictEqual(read.previous, account.rateLimits)
      );
    };
    return {
      current,
      publish: (candidate: AccountSummary, startedAt: number) => {
        const value = RateLimitSummary.safeParse(candidate.rateLimits).data;
        const now = this.#now();
        if (
          !current() ||
          !sameLoginIdentity(candidate, account) ||
          candidate.source !== "native_store" ||
          !candidate.isActive ||
          candidate.status === "expired" ||
          candidate.status === "invalid" ||
          (candidate.expiresAt !== null && candidate.expiresAt <= now) ||
          !value ||
          !quotaSubjectMatches(value, account) ||
          now - value.updatedAt >= LIVE_QUOTA_TTL_MS ||
          !currentProbeQuota(value, account, startedAt, now)
        )
          return false;
        const update = quotaUpdate(account, { value, expiresAt: quotaExpiry(value.updatedAt, value.windows) }, now);
        if (update?.rateLimits.stale || (!update && !isDeepStrictEqual(value, read.previous))) return false;
        this.#quotaReads.delete(key);
        // A superseded Usage snapshot may already be waiting on its final authorization.
        for (const readers of this.#quotaReaders.values()) readers.native.discard(key);
        if (!update) return true;
        const { changed, ...quota } = update;
        return this.#publishExecutorQuotas(new Map([[executor, { account, ...quota }]]), changed);
      },
    };
  }

  async #probeLiveQuotas(
    readers: QuotaReaders,
    refresh: boolean,
    allowRecheck: boolean,
    signal?: AbortSignal,
    authorize?: () => Promise<boolean>,
  ): Promise<void> {
    if (!this.#enableLiveQuotas) return;
    signal?.throwIfAborted();
    const { native, isolated } = this.#quotaInventory();
    const runtimeEnv = this.#executors?.runtimeEnv() ?? this.#env;
    // Revocation stops the whole partition. One caller cancelling a shared read does not.
    const tasks: Promise<void>[] = [
      readers.gateways.read({ ...this.#gatewayOptions(refresh, allowRecheck), signal: readers.lifetime.signal }),
    ];
    let probedProfiles = 0;
    for (const { account, executor, profile, isDefault, binding, key } of [...native.values(), ...isolated.values()]) {
      const reader = this.#executors?.adapter(executor)?.auth?.readRateLimits;
      if (
        !reader ||
        account.status === "expired" ||
        account.status === "invalid" ||
        (account.expiresAt != null && account.expiresAt <= this.#now())
      )
        continue;
      if (profile && !isDefault && (!refresh || probedProfiles++ >= MAX_PROBED_PROFILES)) continue;
      let read: QuotaRead | undefined;
      tasks.push(
        readers.native.read(
          key,
          refresh,
          this.#now,
          async () => {
            const now = this.#now();
            const cached = account.rateLimits;
            if (
              !refresh &&
              cached?.windows.length &&
              quotaSubjectMatches(cached, account) &&
              cached.updatedAt <= now &&
              now - cached.updatedAt < LIVE_QUOTA_TTL_MS &&
              !cached.stale &&
              !cached.windows.some((w) => w.notReadSince != null || (w.resetsAt !== null && w.resetsAt <= now))
            ) {
              return { value: structuredClone(cached), expiresAt: quotaExpiry(cached.updatedAt, cached.windows) };
            }
            // Assign order only to actual probes. A joined request, warm projection or a
            // different grant reading the current Host summary cannot supersede a refresh.
            read = this.#beginQuotaRead(key, account, readers);
            const launch = profile && profileLaunchConfig(profile, this.#vault);
            const env = accountCommandEnv(this.#repo, executor, {
              ...runtimeEnv,
              ...(isDefault ? binding?.envOverrides : {}),
              ...launch?.env,
            });
            // One HTTP caller may cancel without aborting a shared read.
            const timeout = AbortSignal.any([
              readers.lifetime.signal,
              AbortSignal.timeout(LIVE_QUOTA_PROBE_TIMEOUT_MS),
            ]);
            const result = await awaitWithAbort(
              reader(env, launch?.extraArgs, timeout, { background: !refresh }),
              timeout,
            );
            const rl = RateLimitSummary.safeParse(result).data;
            if (!rl) return { readError: "unavailable" };
            if (!quotaSubjectMatches(rl, account)) return { readError: "identity_changed" };
            const previous = readers.native.get(key)?.value;
            const receivedAt = this.#now();
            if (
              (previous && previous.updatedAt > rl.updatedAt) ||
              (cached && quotaSubjectMatches(cached, account) && cached.updatedAt > rl.updatedAt)
            ) {
              // A delayed upstream snapshot cannot even invalidate a newer observation.
              if (this.#quotaReads.get(key) === read) this.#quotaReads.delete(key);
              return { readError: "unavailable" };
            }
            if (
              rl.updatedAt < 0 ||
              rl.updatedAt > receivedAt ||
              receivedAt - rl.updatedAt >= LIVE_QUOTA_TTL_MS ||
              unconfirmedQuotaRecovery(account, rl)
            )
              return { readError: "unavailable" };
            return { value: rl, expiresAt: quotaExpiry(rl.updatedAt, rl.windows) };
          },
          {
            commit: (snapshot) => {
              if (!read) return true;
              if (readers.lifetime.signal.aborted || this.#quotaReads.get(key) !== read) return false;
              read.snapshot = snapshot;
              return true;
            },
          },
        ),
      );
    }
    await awaitWithAbort(Promise.all(tasks), signal);
    if (![...this.#quotaReads.values()].some((read) => read.readers === readers && read.snapshot)) return;
    if (authorize && !(await authorize().catch(() => false)) && this.#quotaReaders.get(readers.key) === readers)
      this.#discardReaders(readers.key);
    signal?.throwIfAborted();
    readers.lifetime.signal.throwIfAborted();
    this.#publishQuotaReads(readers);
  }

  #publishQuotaReads(readers: QuotaReaders) {
    // Re-resolve the login, profile, binding and subject after the last await. From here
    // through the Host writes there is no asynchronous gap for another login to intervene.
    const { native, isolated } = this.#quotaInventory();
    const profiles: AgentProfile[] = [];
    const updates = new Map<string, ExecutorQuotaUpdate>();
    let notifyProfiles = false;
    let notifyExecutors = false;
    for (const { key, executor, account, profile } of [...native.values(), ...isolated.values()]) {
      const read = this.#quotaReads.get(key);
      if (read?.readers !== readers || !read.snapshot) continue;
      this.#quotaReads.delete(key);
      if (read.snapshot !== readers.native.get(key)) continue;
      if (!isDeepStrictEqual(read.previous, account.rateLimits)) {
        readers.native.discard(key);
        continue;
      }
      if (profile && (!profile.configRevision || !profile.lastAccountSummary || account.source !== "isolated_profile"))
        continue;
      const update = quotaUpdate(account, read.snapshot, this.#now());
      if (!update) continue;
      for (const other of this.#quotaReaders.values()) if (other !== readers) other.native.discard(key);
      const { changed, ...quota } = update;
      if (profile) {
        // Observations have their own clock. Changing the login/configuration generation
        // here would invalidate the very read being returned and cause another probe.
        profiles.push({ ...profile, lastAccountSummary: { ...account, ...quota } });
        notifyProfiles ||= changed;
      } else {
        updates.set(executor, { account, ...quota });
        notifyExecutors ||= changed;
      }
    }
    if (profiles.length) {
      this.#repo.write(() => {
        for (const profile of profiles) this.#repo.saveAgentProfile(profile, { emit: false });
        if (notifyProfiles) this.#repo.emitProfilesUpdated({ quotaObservation: true });
      });
    }
    if (updates.size) this.#publishExecutorQuotas(updates, notifyExecutors);
  }

  #publishExecutorQuotas(updates: ReadonlyMap<string, ExecutorQuotaUpdate>, notify: boolean) {
    if (!this.#executors) return false;
    const replaced = this.#executors.publishQuotaObservations(updates, notify);
    for (const [before, after] of replaced) {
      const generation = this.#loginGenerations.get(before);
      if (generation !== undefined) this.#loginGenerations.set(after, generation);
    }
    return replaced.size === updates.size;
  }

  #collectQuotas(
    readers: QuotaReaders,
    nativeRateLimits: readonly NativeRateLimitSnapshot[],
    allowRecheck: boolean,
  ): UsageExecutorQuota[] {
    const now = this.#now();
    const out: UsageExecutorQuota[] = [];
    // Re-read ownership after both the live requests and disk scan. Only the current generation
    // can contribute, including when a slower caller joins a newer explicit refresh.
    const { executors, profiles, defaults, native, isolated } = this.#quotaInventory();
    const gateways = this.#enableLiveQuotas
      ? readers.gateways.snapshot(this.#gatewayOptions(false, allowRecheck))
      : { rows: [], failures: new Map<string, never>() };

    // 1. All authenticated native accounts across external executors (every account in multi-account/multi-provider pools).
    for (const ex of executors) {
      if (ex.id === "ramulus") continue;
      const auth = ex.auth;
      if (!auth || auth.accounts.length === 0) continue;
      // A pool can also have probed a profile directory. Report these accounts only through their profiles.
      if (
        defaults.get(ex.id)?.target.kind === "isolated_profile" ||
        auth.accounts.some((account) => account.source === "isolated_profile")
      )
        continue;
      const target = native.get(ex.id);

      const occurrences = new Map<string, number>();
      const ids = new Set<string>();
      const ambiguous = new Set<string>();
      for (const account of auth.accounts) {
        if (ids.has(account.id)) ambiguous.add(account.id);
        ids.add(account.id);
      }
      auth.accounts.forEach((acct, idx) => {
        const live = target && acct === target.account ? readers.native.get(target.key) : undefined;
        const observation = quotaState(
          acct,
          acct.isActive && acct.source === "native_store" && !target
            ? { readError: "identity_changed", value: null, expiresAt: 0 }
            : live,
          now,
        );
        const plan = normalizePlanLabel(acct.plan);
        const accountLabel = acct.displayName ?? acct.email ?? null;
        const identity = JSON.stringify([
          ex.id,
          acct.provider,
          acct.source,
          acct.id || idx,
          acct.workspaceAccountId,
          acct.organizationId,
        ]);
        const ordinal = occurrences.get(identity) ?? 0;
        occurrences.set(identity, ordinal + 1);
        out.push({
          id:
            acct.id && !ambiguous.has(acct.id) && !acct.workspaceAccountId && !acct.organizationId
              ? `native:${ex.id}:${acct.id}`
              : `native:${identity}:${ordinal}`,
          ...(acct.id && acct.source === "native_store" ? { nativeAccountId: acct.id } : {}),
          ...(acct.workspaceAccountId ? { workspaceAccountId: acct.workspaceAccountId } : {}),
          ...(acct.organizationId ? { organizationId: acct.organizationId } : {}),
          executor: ex.id,
          executorLabel: ex.name || usageExecutorDisplayName(ex.id),
          accountLabel,
          email: acct.email ?? null,
          orgOrWorkspace: acct.orgOrWorkspace ?? null,
          provider: acct.provider ?? null,
          authKind: acct.authKind,
          plan,
          profileId: null,
          profileName: null,
          gatewayLabel: null,
          isActive: acct.isActive,
          ...observation,
          statusDetail: null,
          source: live?.value || observation.windows.length ? "live_probe" : "native_account",
        });
      });
    }

    // 2. Ramulus isolated multi-account profiles.
    for (const profile of profiles) {
      const target = isolated.get(profile.id);
      const acct = profile.lastAccountSummary ?? target?.account ?? null;
      const live = target
        ? readers.native.get(target.key)
        : acct && !profile.loginUnconfirmed
          ? { readError: "identity_changed" as const, value: null, expiresAt: 0 }
          : undefined;
      const observation = quotaState(acct, live, now, profile.loginUnconfirmed);

      out.push({
        id: `profile:${profile.id}`,
        ...(target?.isDefault && acct ? { nativeAccountId: acct.id } : {}),
        ...(acct ? { profileAccountId: acct.id } : {}),
        ...(acct?.workspaceAccountId ? { workspaceAccountId: acct.workspaceAccountId } : {}),
        ...(acct?.organizationId ? { organizationId: acct.organizationId } : {}),
        ...(profile.configRevision ? { configRevision: profile.configRevision } : {}),
        executor: profile.executor,
        executorLabel: usageExecutorDisplayName(profile.executor),
        accountLabel: acct?.displayName ?? acct?.email ?? profile.name,
        email: acct?.email ?? null,
        orgOrWorkspace: acct?.orgOrWorkspace ?? null,
        provider: acct?.provider ?? null,
        authKind: acct?.authKind ?? "unknown",
        plan: normalizePlanLabel(acct?.plan),
        profileId: profile.id,
        profileName: profile.name,
        gatewayLabel: null,
        isActive: true,
        ...observation,
        statusDetail: null,
        source: live?.value ? "live_probe" : "isolated_profile",
      });
    }

    out.push(...gateways.rows);

    // Prune generic placeholder native cards (no email, no plan, no windows) when a gateway already supplies
    // concrete live subscription cards with windows for that same executor.
    const liveGatewaySubExecutors = new Set(
      out
        .filter(
          (q) =>
            q.source === "gateway_live" &&
            q.authKind === "subscription_oauth" &&
            q.status !== "expired" &&
            q.status !== "error" &&
            q.windows.some((w) => !w.textOnly),
        )
        .map((q) => q.executor),
    );
    if (liveGatewaySubExecutors.size > 0) {
      for (let i = out.length - 1; i >= 0; i--) {
        const q = out[i];
        if (!q) continue;
        if (
          q.source === "native_account" &&
          q.profileId === null &&
          q.email === null &&
          q.plan === null &&
          q.windows.length === 0 &&
          liveGatewaySubExecutors.has(q.executor)
        ) {
          out.splice(i, 1);
        }
      }
    }

    // 4. Host SecretVault LLM credentials.
    let vaultCreds: ReturnType<Repo["vaultCredentials"]> = [];
    try {
      vaultCreds = this.#repo.vaultCredentials();
    } catch {
      vaultCreds = [];
    }
    const expandedGateways = new Set(gateways.rows.map((quota) => quota.gateway?.key));
    for (const cred of vaultCreds) {
      if (cred.kind === "mcp_secret") continue;
      const pLower = cred.provider.trim().toLowerCase();
      const isMagpie = pLower === "magpie" || Boolean(cred.baseUrl && /:3425(?:\/|$)/.test(cred.baseUrl));
      const key = isMagpie && cred.baseUrl ? magpieCredentialKey(cred.baseUrl, cred.id) : null;
      if (key && expandedGateways.has(key)) continue;
      const readError = key ? gateways.failures.get(key) : undefined;

      const executor = normalizeMagpieProviderExecutor(cred.provider);
      const authKind: UsageExecutorQuota["authKind"] =
        cred.kind === "custom_gateway" ? "custom_gateway" : cred.kind === "cloud_iam" ? "cloud_iam" : "api_key";
      out.push({
        id: `vault:${cred.id}`,
        ...(cred.configRevision ? { configRevision: cred.configRevision } : {}),
        ...(readError ? { readError } : {}),
        executor,
        executorLabel: cred.label,
        accountLabel: [cred.hint, cred.baseUrl && URL.parse(cred.baseUrl)?.origin].filter(Boolean).join(" · ") || null,
        email: null,
        orgOrWorkspace: cred.region ?? null,
        provider: cred.provider,
        authKind,
        plan: null,
        profileId: null,
        profileName: null,
        gatewayLabel: null,
        isActive: cred.verifyStatus === "ok",
        status: cred.verifyStatus === "invalid" ? "error" : cred.verifyStatus === "ok" ? "active" : "unknown",
        statusDetail: null,
        ordinaryUsageAllowed: null,
        spendControlReached: null,
        resetCreditsAvailable: null,
        balanceDisplay: null,
        windows: [],
        source: "host_vault",
        stale: Boolean(readError),
        updatedAt: cred.lastVerifiedAt ?? cred.updatedAt ?? null,
      });
    }

    // 5. Local logs do not prove account identity. Never attach them to a credential, gateway or login.
    for (const nrl of nativeRateLimits) {
      const { expired, exhausted } = quotaHeadroom(nrl, now);
      const stale = allQuotaWindowsExpired(now, nrl.windows);
      out.push({
        id: `log:${nrl.executor}`,
        executor: nrl.executor,
        executorLabel: usageExecutorDisplayName(nrl.executor),
        accountLabel: null,
        email: null,
        orgOrWorkspace: null,
        provider: null,
        authKind: "subscription_oauth",
        plan: null,
        profileId: null,
        profileName: null,
        gatewayLabel: null,
        isActive: false,
        status: expired || stale ? "unknown" : exhausted ? "rate_limited" : "available",
        statusDetail: null,
        ordinaryUsageAllowed: stale ? null : nrl.ordinaryUsageAllowed,
        spendControlReached: stale ? null : nrl.spendControlReached,
        resetCreditsAvailable: null,
        balanceDisplay: null,
        windows: structuredClone(nrl.windows),
        source: "native_log",
        stale,
        updatedAt: nrl.updatedAt,
      });
    }

    // 6. Stable, readable ordering: active live windows -> standby live windows -> subscriptions -> other accounts -> stale -> expired/error.
    out.sort((a, b) => {
      const rankDiff = quotaSortRank(a) - quotaSortRank(b);
      if (rankDiff !== 0) return rankDiff;
      const execDiff = a.executorLabel.localeCompare(b.executorLabel);
      if (execDiff !== 0) return execDiff;
      return (a.accountLabel ?? a.email ?? a.id).localeCompare(b.accountLabel ?? b.email ?? b.id);
    });
    return out;
  }

  seedExecutorRateLimit(executor: string, rateLimits: RateLimitSummary): void {
    // External pool probes have no captured login generation or request order. Treat one as an
    // invalidation hint only. Even an explicit account id cannot distinguish A → B → A.
    const target = this.#quotaInventory().native.get(executor);
    if (!target || !quotaSubjectMatches(rateLimits, target.account)) return;
    this.#quotaReads.delete(target.key);
    for (const readers of this.#quotaReaders.values()) readers.native.invalidate(target.key);
  }

  invalidateQuotas(): void {
    this.#quotaReads.clear();
    for (const readers of this.#quotaReaders.values()) {
      readers.native.invalidate();
      readers.gateways.invalidate();
    }
  }

  async getQuotas(
    signal?: AbortSignal,
    refresh = false,
    authorizationKey?: string,
    allowRecheck = false,
    authorize?: () => Promise<boolean>,
    onQuotasProjected?: () => void,
  ): Promise<UsageExecutorQuota[]> {
    // Live account & gateway quota probes only — never crawl external CLI disk logs in the background.
    const readers = this.#readers(authorizationKey);
    await this.#probeLiveQuotas(readers, refresh, allowRecheck, signal, authorize);
    signal?.throwIfAborted();
    readers.lifetime.signal.throwIfAborted();
    const rows = this.#collectQuotas(readers, [], allowRecheck);
    onQuotasProjected?.();
    return rows;
  }

  async getSummary(rawRange: string = "30d", options?: GetUsageSummaryOptions): Promise<UsageSummaryReport> {
    const parsedRange = UsageRange.safeParse(rawRange);
    if (!parsedRange.success) {
      throw new UsageError("invalid_range", `Invalid usage range '${rawRange}'. Expected one of: 7d, 30d, 90d, all.`);
    }
    const parsedSource = UsageSourceScope.safeParse(options?.source ?? "ramulus");
    if (!parsedSource.success) {
      throw new UsageError(
        "invalid_source",
        `Invalid usage source '${options?.source ?? ""}'. Expected one of: all, ramulus, native.`,
      );
    }

    const range = parsedRange.data;
    const sourceScope = parsedSource.data;
    const tzOffset = clampTzOffsetMinutes(options?.tzOffsetMinutes);
    const now = this.#now();
    const cutoff = rangeCutoff(range, now, tzOffset);
    const { monthStartMs, dayOfMonth, daysInMonth } = localMonthBounds(now, tzOffset);
    const allowedWs = options?.allowedWorkspaceIds ?? null;
    const querySince = Math.min(cutoff, monthStartMs);

    // 1. Read Ramulus SQLite `turn_usage` rows
    // Extract only billing metadata. Returning full turn messages and repeating an Agent's
    // entire JSON document for every row makes the heap grow with transcript size.
    const ramulusRows =
      sourceScope === "native"
        ? []
        : this.#db
            .stmt<[number, number], JoinedUsageRow>(
              `SELECT
           tu.turn_id,
           tu.agent_id,
           tu.input_tokens,
           tu.output_tokens,
           tu.cache_read_tokens,
           tu.cache_write_tokens,
           tu.cost_usd,
           tu.recorded_at,
           coalesce(
             CASE WHEN json_valid(t.data) THEN coalesce(
               json_extract(t.data, '$.usage.executor'), json_extract(t.data, '$.executor')) END,
             nullif(a.executor, ''),
             CASE WHEN json_valid(a.data) THEN json_extract(a.data, '$.executor') END
           ) AS executor,
           coalesce(
             CASE WHEN json_valid(t.data) THEN coalesce(
               json_extract(t.data, '$.runtimeModel.model'),
               json_extract(t.data, '$.usage.model'),
               json_extract(t.data, '$.model')) END,
             CASE WHEN json_valid(a.data) THEN json_extract(a.data, '$.model') END
           ) AS model,
           CASE WHEN json_valid(t.data) THEN json_extract(t.data, '$.usage.reasoningTokens') END AS reasoning_tokens,
           a.title AS agent_title,
           a.native_executor AS agent_native_executor,
           a.native_id AS agent_native_id,
           a.workspace_id AS workspace_id,
           w.name AS workspace_name,
           w.project_id AS project_id,
           p.name AS project_name
         FROM turn_usage tu
         LEFT JOIN turns t ON t.id = tu.turn_id
         LEFT JOIN agents a ON a.id = tu.agent_id
         LEFT JOIN workspaces w ON w.id = a.workspace_id
         LEFT JOIN projects p ON p.id = w.project_id
         WHERE tu.recorded_at BETWEEN ? AND ?
         ORDER BY tu.recorded_at ASC`,
            )
            .all(querySince, now);

    // Track native session keys already recorded in Ramulus `turn_usage` so `"all"` mode never double-counts.
    // Also detect legacy context-only sessions (all rows have 0 output, 0 cache, null cost) so richer
    // native disk transcripts can cleanly supersede them in `"all"` mode without double-counting.
    interface RamulusNativeSessionMeta {
      hasRichTelemetry: boolean;
      agentId: string;
      title: string | null;
      projectId: string | null;
      projectLabel: string | null;
      workspaceId: string | null;
      workspaceLabel: string | null;
    }
    const ramulusNativeSessions = new Map<string, RamulusNativeSessionMeta>();
    for (const row of sourceScope === "all" ? ramulusRows : []) {
      if (row.agent_native_executor && row.agent_native_id) {
        const nativeKey = `${row.agent_native_executor.toLowerCase()}:${row.agent_native_id}`;
        const rowIsRich =
          Math.trunc(row.output_tokens || 0) > 0 ||
          Math.trunc(row.cache_read_tokens || 0) > 0 ||
          Math.trunc(row.cache_write_tokens || 0) > 0 ||
          (typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd) && row.cost_usd > 0);
        const existing = ramulusNativeSessions.get(nativeKey);
        if (existing) {
          if (rowIsRich) existing.hasRichTelemetry = true;
        } else {
          ramulusNativeSessions.set(nativeKey, {
            hasRichTelemetry: rowIsRich,
            agentId: row.agent_id,
            title: row.agent_title?.trim() || null,
            projectId: row.project_id,
            projectLabel: row.project_name,
            workspaceId: row.workspace_id,
            workspaceLabel: row.workspace_name,
          });
        }
      }
    }

    // 2. Scan native local CLI sessions AND probe live account/gateway quotas concurrently
    const scanSince = sourceScope === "ramulus" ? null : querySince;
    const refresh = Boolean(options?.refresh);
    const readers = this.#readers(options?.quotaAuthorizationKey, allowedWs);
    const allowRecheck = options?.allowQuotaRecheck === true;
    const includeQuotas = options?.includeQuotas !== false;
    const [scan, live] = await Promise.allSettled([
      scanSince === null ? null : this.#scanNative(readers, scanSince, refresh, options?.signal),
      includeQuotas
        ? this.#probeLiveQuotas(readers, refresh, allowRecheck, options?.signal, options?.authorizeQuotaRead)
        : null,
    ]);
    options?.signal?.throwIfAborted();
    readers.lifetime.signal.throwIfAborted();
    const nativeScan = scan.status === "fulfilled" ? scan.value : null;

    const supersededRamulusNativeKeys = new Set<string>();
    if (sourceScope === "all" && nativeScan) {
      const nativeKeysWithOutput = new Set<string>();
      for (const rec of nativeScan.records) {
        if (rec.outputTokens > 0 && rec.timestamp >= querySince && rec.timestamp <= now) {
          nativeKeysWithOutput.add(`${rec.executor.toLowerCase()}:${rec.nativeId}`);
        }
      }
      for (const [nativeKey, meta] of ramulusNativeSessions) {
        if (!meta.hasRichTelemetry && nativeKeysWithOutput.has(nativeKey)) {
          supersededRamulusNativeKeys.add(nativeKey);
        }
      }
    }

    // Aggregation structures
    const totals = createTotalsAcc();
    let currentMonthCostUsd = 0;
    let currentMonthTokens = 0;

    const byDayMap = new Map<string, TotalsAccumulator>();
    const byExecutorMap = new Map<string, BreakdownAcc>();
    const byModelMap = new Map<string, BreakdownAcc>();
    const byProjectMap = new Map<string, BreakdownAcc>();
    const byWorkspaceMap = new Map<string, BreakdownAcc>();
    const bySessionMap = new Map<string, SessionAcc>();

    // Per-source counters (always report Ramulus + all 7 native sources when scanning enabled)
    interface SourceAcc {
      id: string;
      label: string;
      kind: "ramulus" | "native";
      available: boolean;
      sessions: Set<string>;
      turns: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      estimatedCostUsd: number;
      dedupSessions: Set<string>;
      truncatedFiles: number;
    }
    const sourceAccs = new Map<string, SourceAcc>();
    sourceAccs.set("ramulus", {
      id: "ramulus",
      label: "Ramulus",
      kind: "ramulus",
      available: true,
      sessions: new Set(),
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      estimatedCostUsd: 0,
      dedupSessions: new Set(),
      truncatedFiles: 0,
    });
    if (nativeScan) {
      for (const info of nativeScan.sources) {
        sourceAccs.set(info.source, {
          id: info.source,
          label: NATIVE_SOURCE_LABELS[info.source],
          kind: "native",
          available: info.available,
          sessions: new Set(),
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedCostUsd: 0,
          dedupSessions: new Set(),
          truncatedFiles: info.truncatedFiles,
        });
      }
    }

    const getBreakdown = (
      map: Map<string, BreakdownAcc>,
      key: string,
      label: string,
      sublabel: string | null = null,
      executor: string | null = null,
    ): BreakdownAcc => {
      let entry = map.get(key);
      if (!entry) {
        entry = { key, label, sublabel, executor, totals: createTotalsAcc() };
        map.set(key, entry);
      } else {
        if (!entry.sublabel && sublabel) entry.sublabel = sublabel;
        if (!entry.executor && executor) entry.executor = executor;
      }
      return entry;
    };

    const ingestRecord = (rec: {
      sourceId: string;
      origin: "ramulus" | "native";
      sessionKey: string;
      title: string;
      executor: string;
      model: string | null;
      timestamp: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      reasoningTokens: number;
      reportedCostUsd: number | null;
      projectId: string | null;
      projectLabel: string | null;
      workspaceId: string | null;
      workspaceLabel: string | null;
      agentId: string | null;
      nativeId: string | null;
    }): void => {
      if (rec.timestamp > now || rec.timestamp < querySince) return;
      const cost = computeEffectiveCost(rec.reportedCostUsd, rec.model, {
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        cacheReadTokens: rec.cacheReadTokens,
        cacheWriteTokens: rec.cacheWriteTokens,
      });

      if (rec.timestamp >= monthStartMs) {
        currentMonthCostUsd = roundUsd(currentMonthCostUsd + cost.effectiveCostUsd);
        currentMonthTokens += rec.inputTokens + rec.outputTokens;
      }
      if (rec.timestamp < cutoff) return;

      const cacheSavingsUsd = estimatePromptCacheSavingsUsd(rec.model, rec.cacheReadTokens);
      const delta: UsageDelta = {
        sessionKey: rec.sessionKey,
        origin: rec.origin,
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        cacheReadTokens: rec.cacheReadTokens,
        cacheWriteTokens: rec.cacheWriteTokens,
        reasoningTokens: rec.reasoningTokens,
        reportedCostUsd: cost.reportedCostUsd,
        effectiveCostUsd: cost.effectiveCostUsd,
        costKind: cost.costKind,
        cacheSavingsUsd,
      };

      accumulateTotals(totals, delta);

      const srcAcc = sourceAccs.get(rec.sourceId);
      if (srcAcc) {
        srcAcc.sessions.add(rec.sessionKey);
        srcAcc.turns += 1;
        srcAcc.inputTokens += rec.inputTokens;
        srcAcc.outputTokens += rec.outputTokens;
        srcAcc.cacheReadTokens += rec.cacheReadTokens;
        srcAcc.estimatedCostUsd = roundUsd(srcAcc.estimatedCostUsd + cost.effectiveCostUsd);
      }

      const day = localDayString(rec.timestamp, tzOffset);
      let dayAcc = byDayMap.get(day);
      if (!dayAcc) {
        dayAcc = createTotalsAcc();
        byDayMap.set(day, dayAcc);
      }
      accumulateTotals(dayAcc, delta);

      const execLabel = usageExecutorDisplayName(rec.executor);
      accumulateTotals(getBreakdown(byExecutorMap, rec.executor, execLabel, null, rec.executor).totals, delta);

      const modelKey = rec.model?.trim() || "unknown";
      accumulateTotals(getBreakdown(byModelMap, modelKey, modelKey, execLabel, rec.executor).totals, delta);

      const projKey = rec.projectId || "unassigned";
      const projLabel = rec.projectLabel || "Unassigned";
      accumulateTotals(getBreakdown(byProjectMap, projKey, projLabel).totals, delta);

      const wsKey = rec.workspaceId || (rec.workspaceLabel ? `dir:${rec.workspaceLabel}` : "unassigned");
      const wsLabel = rec.workspaceLabel || "Unassigned";
      accumulateTotals(getBreakdown(byWorkspaceMap, wsKey, wsLabel, rec.projectLabel ?? null).totals, delta);

      let sess = bySessionMap.get(rec.sessionKey);
      if (!sess) {
        sess = {
          key: rec.sessionKey,
          title: rec.title,
          executor: rec.executor,
          executorLabel: execLabel,
          model: rec.model,
          projectId: rec.projectId,
          projectLabel: rec.projectLabel,
          workspaceId: rec.workspaceId,
          workspaceLabel: rec.workspaceLabel,
          agentId: rec.agentId,
          nativeId: rec.nativeId,
          origin: rec.origin,
          updatedAt: rec.timestamp,
          totals: createTotalsAcc(),
        };
        bySessionMap.set(rec.sessionKey, sess);
      } else {
        if (rec.timestamp > sess.updatedAt) sess.updatedAt = rec.timestamp;
        if (!sess.model && rec.model) sess.model = rec.model;
      }
      accumulateTotals(sess.totals, delta);
    };

    // Ingest Ramulus rows (unless source === "native")
    if (sourceScope !== "native") {
      for (const row of ramulusRows) {
        if (allowedWs && (!row.workspace_id || !allowedWs.has(row.workspace_id))) {
          continue;
        }
        const nativeKey =
          row.agent_native_executor && row.agent_native_id
            ? `${row.agent_native_executor.toLowerCase()}:${row.agent_native_id}`
            : null;
        if (nativeKey && supersededRamulusNativeKeys.has(nativeKey)) {
          continue;
        }
        const executor = row.executor?.trim() || "unknown";
        const model = row.model || null;
        const reasoningTokens = Math.max(0, Math.trunc(row.reasoning_tokens || 0));
        const inputTokens = Math.max(0, Math.trunc(row.input_tokens || 0));
        const outputTokens = Math.max(0, Math.trunc(row.output_tokens || 0));
        const cacheReadTokens = Math.max(0, Math.trunc(row.cache_read_tokens || 0));
        const cacheWriteTokens = Math.max(0, Math.trunc(row.cache_write_tokens || 0));
        ingestRecord({
          sourceId: "ramulus",
          origin: "ramulus",
          sessionKey: `ramulus:${row.agent_id}`,
          title: row.agent_title?.trim() || usageExecutorDisplayName(executor),
          executor,
          model,
          timestamp: row.recorded_at,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          reportedCostUsd: row.cost_usd,
          projectId: row.project_id,
          projectLabel: row.project_name,
          workspaceId: row.workspace_id,
          workspaceLabel: row.workspace_name,
          agentId: row.agent_id,
          nativeId: row.agent_native_id,
        });
      }
    }

    // Ingest Native CLI records (when source !== "ramulus")
    if (nativeScan && sourceScope !== "ramulus") {
      // Local usage rows already carry their workspace. Only native logs require filesystem lookups.
      const projectsById = new Map(this.#repo.projects().map((p) => [p.id, p]));
      const workspaceEntries: WorkspaceMatchEntry[] = (
        await Promise.all(
          this.#repo.workspaces().map(async (ws) => ({
            id: ws.id,
            name: ws.name,
            projectId: ws.projectId,
            projectName: projectsById.get(ws.projectId)?.name ?? ws.name,
            normPath: await normalizeCwdKey(ws.path),
          })),
        )
      ).sort((a, b) => b.normPath.length - a.normPath.length);
      const uniqueCwds = new Set<string>();
      for (const rec of nativeScan.records) {
        if (rec.cwd) uniqueCwds.add(rec.cwd);
      }
      const normCwdMap = new Map<string, string>();
      await Promise.all(
        [...uniqueCwds].map(async (rawCwd) => {
          normCwdMap.set(rawCwd, await normalizeCwdKey(rawCwd));
        }),
      );
      for (const rec of nativeScan.records) {
        const dedupKey = `${rec.executor.toLowerCase()}:${rec.nativeId}`;
        const superseded = supersededRamulusNativeKeys.has(dedupKey);
        if (sourceScope === "all" && ramulusNativeSessions.has(dedupKey) && !superseded) {
          sourceAccs.get(rec.source)?.dedupSessions.add(rec.nativeId);
          continue;
        }
        const ramMeta = superseded ? ramulusNativeSessions.get(dedupKey) : undefined;
        const matchedWs = rec.cwd ? matchWorkspace(normCwdMap.get(rec.cwd) ?? "", workspaceEntries) : null;
        const effectiveWorkspaceId = ramMeta?.workspaceId ?? matchedWs?.id ?? null;
        if (allowedWs && (!effectiveWorkspaceId || !allowedWs.has(effectiveWorkspaceId))) {
          continue;
        }
        const cwdLeaf = rec.cwd ? basename(rec.cwd) || rec.cwd : null;
        ingestRecord({
          sourceId: rec.source,
          origin: "native",
          sessionKey: ramMeta ? `ramulus:${ramMeta.agentId}` : `native:${rec.source}:${rec.nativeId}`,
          title: ramMeta?.title || rec.title || cwdLeaf || `${usageExecutorDisplayName(rec.executor)} session`,
          executor: rec.executor,
          model: rec.model,
          timestamp: rec.timestamp,
          inputTokens: rec.inputTokens,
          outputTokens: rec.outputTokens,
          cacheReadTokens: rec.cacheReadTokens,
          cacheWriteTokens: rec.cacheWriteTokens,
          reasoningTokens: rec.reasoningTokens,
          reportedCostUsd: rec.reportedCostUsd,
          projectId: ramMeta?.projectId ?? matchedWs?.projectId ?? (cwdLeaf ? `native-dir:${cwdLeaf}` : null),
          projectLabel: ramMeta?.projectLabel ?? matchedWs?.projectName ?? cwdLeaf ?? null,
          workspaceId: effectiveWorkspaceId,
          workspaceLabel: ramMeta?.workspaceLabel ?? matchedWs?.name ?? cwdLeaf ?? null,
          agentId: ramMeta?.agentId ?? null,
          nativeId: rec.nativeId,
        });
      }
    }

    const sortBreakdown = (a: UsageBreakdownRow, b: UsageBreakdownRow) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
      a.key.localeCompare(b.key);

    const toBreakdownRows = (map: Map<string, BreakdownAcc>): UsageBreakdownRow[] =>
      [...map.values()]
        .map((entry) => ({
          key: entry.key,
          label: entry.label,
          sublabel: entry.sublabel,
          executor: entry.executor,
          origin: resolveOriginKind(entry.totals),
          ...finalizeTotals(entry.totals),
        }))
        .sort(sortBreakdown);

    const byDay: UsageDailyBucket[] = [...byDayMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, acc]) => ({ day, ...finalizeTotals(acc) }));

    const topSessions: UsageSessionRow[] = [...bySessionMap.values()]
      .map((s) => ({
        key: s.key,
        title: s.title,
        executor: s.executor,
        executorLabel: s.executorLabel,
        model: s.model,
        projectId: s.projectId,
        projectLabel: s.projectLabel,
        workspaceId: s.workspaceId,
        workspaceLabel: s.workspaceLabel,
        agentId: s.agentId,
        nativeId: s.nativeId,
        origin: s.origin,
        updatedAt: s.updatedAt,
        ...finalizeTotals(s.totals),
      }))
      .sort(
        (a, b) =>
          b.estimatedCostUsd - a.estimatedCostUsd ||
          b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
          b.updatedAt - a.updatedAt,
      )
      .slice(0, TOP_SESSIONS_LIMIT);

    const sources: UsageSourceStat[] = [...sourceAccs.values()].map((s) => ({
      id: s.id,
      label: s.label,
      kind: s.kind,
      available: s.available,
      sessions: s.sessions.size,
      turns: s.turns,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cacheReadTokens: s.cacheReadTokens,
      estimatedCostUsd: s.estimatedCostUsd,
      deduplicatedSessions: s.dedupSessions.size,
      truncatedFiles: s.truncatedFiles,
    }));

    const finalTotals = finalizeTotals(totals);
    const activeDays = byDay.length;
    const avgDailyCostUsd = activeDays > 0 ? roundUsd(finalTotals.estimatedCostUsd / activeDays) : 0;
    const avgDailyTokens =
      activeDays > 0 ? Math.round((finalTotals.inputTokens + finalTotals.outputTokens) / activeDays) : 0;
    const cacheHitRate =
      finalTotals.inputTokens > 0 ? Math.min(1, Math.max(0, finalTotals.cacheReadTokens / finalTotals.inputTokens)) : 0;
    const currentMonthProjectedUsd =
      currentMonthCostUsd > 0 && dayOfMonth > 0 ? roundUsd((currentMonthCostUsd / dayOfMonth) * daysInMonth) : null;

    const budget = this.getBudget();
    let budgetAlert: UsageSummaryReport["budgetAlert"] = "none";
    if (budget.monthlyLimitUsd !== null) {
      if (currentMonthCostUsd >= budget.monthlyLimitUsd) {
        budgetAlert = "exceeded";
      } else if (currentMonthCostUsd >= budget.monthlyLimitUsd * (budget.warnAtPercent / 100)) {
        budgetAlert = "warning";
      }
    }

    // Project after the last filesystem await. One failed reader must not discard the other sources.
    options?.signal?.throwIfAborted();
    let quotas: UsageExecutorQuota[] = [];
    let quotaReadFailed = live.status === "rejected";
    if (includeQuotas) {
      try {
        quotas = this.#collectQuotas(readers, nativeScan?.rateLimits ?? [], allowRecheck);
        options?.onQuotasProjected?.();
      } catch {
        quotaReadFailed = true;
      }
    }
    return {
      range,
      source: sourceScope,
      generatedAt: now,
      totals: finalTotals,
      currentMonthCostUsd,
      currentMonthTokens,
      currentMonthProjectedUsd,
      activeDays,
      avgDailyCostUsd,
      avgDailyTokens,
      cacheHitRate,
      budget,
      budgetAlert,
      sources,
      ...(scan.status === "rejected" ? { nativeScanFailed: true } : {}),
      ...(quotaReadFailed ? { quotaReadFailed: true } : {}),
      quotas,
      byDay,
      byExecutor: toBreakdownRows(byExecutorMap),
      byModel: toBreakdownRows(byModelMap),
      byProject: toBreakdownRows(byProjectMap),
      byWorkspace: toBreakdownRows(byWorkspaceMap),
      topSessions,
    };
  }
}
