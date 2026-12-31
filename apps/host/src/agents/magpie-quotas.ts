// Magpie snapshots are read-only. An upstream recheck requires an explicit, authorized card selection.
import { createHash, randomUUID } from "node:crypto";
import {
  quotaHeadroom,
  UsageExecutorQuota,
  type UsageQuotaRecheckRequest,
  type UsageQuotaRecheckResult,
  type UsageQuotaWindow,
  usageExecutorDisplayName,
} from "@ramulus/core";
import { allQuotaWindowsExpired, quotaExpiry, UsageQuotaCache } from "./usage-quota-cache.ts";

export interface MagpieQuotaEndpoint {
  /** Base gateway URL (e.g. `http://127.0.0.1:3425` or `http://127.0.0.1:3425/v1`). */
  baseUrl: string;
  credentialId?: string;
  configRevision?: string;
  /** Host-declared Magpie protocol. Port-based discovery of compatible gateways is read-only. */
  supportsRecheck?: boolean;
  /** Resolve only on a cache miss and never retain secrets in a snapshot. */
  readBearerToken?: () => string | null;
  /** Optional gateway bearer key from Host SecretVault. */
  bearerToken?: string | null;
  /** Human-readable gateway label (default: "Magpie"). */
  label?: string;
}

export interface FetchMagpieQuotasOptions {
  endpoints?: readonly MagpieQuotaEndpoint[];
  env?: NodeJS.ProcessEnv;
  refresh?: boolean;
  /** The current human grant explicitly allows requesting an upstream check. */
  allowRecheck?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  now?: () => number;
}

const DEFAULT_MAGPIE_ORIGIN = "http://127.0.0.1:3425";
const DEFAULT_PASSIVE_TIMEOUT_MS = 6_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 9_000;

const EMAIL_RE = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/;
const EXPIRED_ERROR_RE = /sign in|expired|lapsed|unauthenticated|logged out|no longer signed in/i;

function obj(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function str(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function num(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function normalizeQuotasUrl(rawBase: string): string | null {
  const trimmed = rawBase.trim();
  if (!trimmed) return null;
  const http = /^https?:\/\//i.test(trimmed);
  if (!http && /^[a-z][\w+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed)) return null;
  const withScheme = http ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  const cleanPath = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/v1\/magpie\/quotas$/i, "")
    .replace(/\/v1$/i, "");
  parsed.pathname = `${cleanPath}/v1/magpie/quotas`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function gatewayKey(url: URL, credentialId?: string) {
  return createHash("sha256")
    .update(JSON.stringify([url.origin, url.pathname, credentialId]))
    .digest("hex")
    .slice(0, 24);
}

export function magpieCredentialKey(baseUrl: string, credentialId: string) {
  const url = normalizeQuotasUrl(baseUrl);
  return url ? gatewayKey(new URL(url), credentialId) : null;
}

export function normalizeMagpieProviderExecutor(rawProvider: string): string {
  const key = rawProvider.trim().toLowerCase();
  switch (key) {
    case "claude":
    case "claude-code":
      return "claude";
    case "codex":
    case "openai-codex":
      return "codex";
    case "grok":
    case "grok-build":
    case "xai":
    case "cursor":
    case "cursor-agent":
      return "grok";
    case "devin":
      return "devin";
    case "agy":
    case "agy-cli":
    case "antigravity":
      return "agy";
    case "gemini":
    case "gemini-cli":
      return "gemini";
    case "copilot":
    case "github-copilot":
    case "github-copilot-cli":
      return "copilot";
    case "qoder":
    case "qodercli":
      return "qoder";
    case "qwen":
    case "qwen-code":
      return "qwen-code";
    case "kilocode":
    case "kilo":
      return "kilo";
    case "droid":
    case "factory":
    case "factory-droid":
      return "factory-droid";
    case "mcode":
    case "minimax-code":
      return "minimax-code";
    case "deepseek-harness":
    case "dsh":
      return "deepseek-harness";
    case "kiro":
    case "kiro-cli":
      return "kiro";
    case "kimi":
    case "kimi-code":
    case "moonshot":
      return "kimi";
    case "codebuddy":
    case "codebuddy-code":
      return "codebuddy";
    case "hermes":
    case "nous":
    case "hermes-agent":
      return "hermes";
    case "omp":
    case "oh-my-pi":
      return "omp";
    case "goose":
      return "goose";
    case "cline":
      return "cline";
    case "pi":
      return "pi";
    case "opencode":
      return "opencode";
    default:
      return key || "unknown";
  }
}

export function normalizePlanLabel(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  switch (lower) {
    case "pro":
      return "Pro";
    case "prolite":
    case "pro-lite":
    case "pro_lite":
      return "Prolite";
    case "plus":
      return "Plus";
    case "free":
      return "Free";
    case "max":
      return "Max";
    case "team":
      return "Team";
    case "enterprise":
      return "Enterprise";
    case "ultra":
      return "Ultra";
    default:
      return trimmed;
  }
}

function normalizeWindowLabel(rawName: string): string {
  const trimmed = rawName.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "5 hours" || lower === "5h" || lower === "5-hour" || lower === "5-hour window") {
    return "5-hour window";
  }
  if (lower === "7 days" || lower === "7d" || lower === "weekly" || lower === "7-day window") {
    return "7-day window";
  }
  if (lower === "1 day" || lower === "24 hours" || lower === "24h" || lower === "daily") {
    return "24-hour window";
  }
  if (lower === "30 days" || lower === "30d" || lower === "monthly") {
    return "30-day window";
  }
  return trimmed || "Quota window";
}

function parseIsoMs(raw: string): number | null {
  if (!raw) return null;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return Math.trunc(ts);
}

function parseUserIdentity(
  rawUser: string,
  rawAlias: string,
): {
  email: string | null;
  orgOrWorkspace: string | null;
  accountLabel: string | null;
} {
  const user = rawUser.trim();
  const alias = rawAlias.trim();
  const email = user.match(EMAIL_RE)?.[0] ?? null;
  let orgOrWorkspace: string | null = null;
  const sepIdx = user.indexOf(" · ");
  if (sepIdx >= 0) {
    const right = user.slice(sepIdx + 3).trim();
    if (right && right !== email) orgOrWorkspace = right;
  }
  const baseLabel = user || null;
  const accountLabel = alias
    ? baseLabel && baseLabel.toLowerCase() !== alias.toLowerCase()
      ? `${alias} · ${baseLabel}`
      : alias
    : baseLabel;
  return { email, orgOrWorkspace, accountLabel };
}

function formatBalance(rawBalance: unknown, rawCurrency: string): string | null {
  if (typeof rawBalance === "number" && Number.isFinite(rawBalance)) {
    const cur = rawCurrency.trim().toUpperCase();
    if (!cur || cur === "USD" || cur === "$") return `$${rawBalance.toFixed(2)}`;
    if (cur === "CNY" || cur === "RMB" || cur === "¥") return `¥${rawBalance.toFixed(2)}`;
    return `${rawBalance.toFixed(2)} ${cur}`;
  }
  if (typeof rawBalance === "string" && rawBalance.trim()) {
    return rawBalance.trim();
  }
  return null;
}

function parseWindow(raw: unknown, index: number): UsageQuotaWindow | null {
  const w = obj(raw);
  const name = str(w.name) || str(w.id) || `window-${index}`;
  const lane = str(w.lane) || str(w.group);
  const modelIds = Array.isArray(w.modelIds) ? w.modelIds.map(str).filter(Boolean) : null;
  const notReadSince = parseIsoMs(str(w.notReadSince));
  if (w.notReadSince && notReadSince === null) return null;
  const amount = num(w.amount);
  const limit = num(w.limit);
  const unit = str(w.unit);
  const balance = num(w.balance);
  const pool = str(w.pool);
  const display = str(w.balanceText) || str(w.display);
  const textOnly =
    w.text === true ||
    w.unlimited === true ||
    balance !== null ||
    Boolean(str(w.balanceText)) ||
    amount !== null ||
    limit !== null ||
    Boolean(unit || pool);
  if (w.text === true && (!display || /^unknown$/i.test(display))) return null;
  const remaining = num(w.remaining);
  const used = num(w.used) ?? (remaining === null ? null : 100 - remaining);
  if (!textOnly && notReadSince === null && (used === null || used < 0 || used > 100)) return null;
  const spark = /^(?:codex[-_])?spark$/i.test(lane);
  return {
    id: `magpie-w-${index}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    label: normalizeWindowLabel(name),
    group: lane || null,
    ...(modelIds
      ? { modelIds }
      : spark
        ? { modelFamily: "spark" as const }
        : lane
          ? { scope: "unknown" as const }
          : {}),
    ...(notReadSince !== null ? { notReadSince } : {}),
    ...(w.aside === true ? { aside: true } : {}),
    ...(w.credits === true ? { credits: true } : {}),
    ...(w.unlimited === true ? { unlimited: true } : {}),
    ...(balance !== null ? { balance } : {}),
    ...(amount !== null ? { amount } : {}),
    ...(limit !== null ? { limit } : {}),
    ...(unit ? { unit } : {}),
    ...(pool ? { pool } : {}),
    usedPercent: used !== null && used >= 0 && used <= 100 ? used : 0,
    resetsAt: parseIsoMs(str(w.resetsAt)),
    displayValue: display || null,
    textOnly,
  };
}

function poolKey(gateway: string, item: Record<string, unknown>, kind: string, value: string) {
  // Explicit shared pools can span providers on the same gateway. Card selectors
  // and pins remain provider-specific, and forwarded origins stay independent.
  const provider = kind === "credits" || kind === "balance" ? null : str(item.provider);
  return createHash("sha256")
    .update(JSON.stringify([gateway, str(item.from), provider, kind, value]))
    .digest("hex")
    .slice(0, 24);
}

function quotaItems(payload: unknown) {
  const list = Array.isArray(payload) ? payload : obj(payload).data;
  return Array.isArray(list) ? list.map(obj).filter((item) => str(item.provider) || str(item.agent)) : [];
}

/** Parses the JSON response body of `GET /v1/magpie/quotas` into normalized `UsageExecutorQuota[]`. */
export function parseMagpieQuotasPayload(
  payload: unknown,
  options: { gatewayLabel?: string; gatewayKey?: string; now?: number } = {},
): UsageExecutorQuota[] {
  return projectSharedBalances(parseGatewayCards(payload, options));
}

// Keep the original observations in the cache. After retaining failed cards, choose one
// owner per gateway-scoped pool, preferring a current balance even if it arrived last.
function projectSharedBalances(rows: UsageExecutorQuota[]) {
  const seen = new Set<string>();
  const balances = rows.filter((row) => row.balanceDisplay && (row.creditsPool || row.sharedBalance));
  balances.sort((a, b) => Number(a.stale) - Number(b.stale) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const row of balances) {
    const pools = [row.creditsPool, row.sharedBalance];
    if (pools.some((pool) => pool && seen.has(pool))) row.balanceDisplay = null;
    for (const pool of pools) if (pool) seen.add(pool);
  }
  return rows;
}

function parseGatewayCards(payload: unknown, options: { gatewayLabel?: string; gatewayKey?: string; now?: number }) {
  const now = options.now ?? Date.now();
  const gatewayLabel = options.gatewayLabel ?? "Magpie";
  const list = quotaItems(payload);
  const out: UsageExecutorQuota[] = [];
  const seenIds = new Map<string, number>();

  for (let i = 0; i < list.length; i++) {
    const item = obj(list[i]);
    const rawProvider = str(item.provider) || str(item.agent);
    if (!rawProvider) continue;
    const executor = normalizeMagpieProviderExecutor(rawProvider);
    const kind = str(item.kind).toLowerCase();
    const isSubscription = kind === "subscription" || !kind;
    const executorLabel =
      executor === rawProvider.toLowerCase() && str(item.name) ? str(item.name) : usageExecutorDisplayName(executor);
    const plan = normalizePlanLabel(str(item.plan));
    const { email, orgOrWorkspace, accountLabel } = parseUserIdentity(str(item.user), str(item.alias));

    const windows = (Array.isArray(item.windows) ? item.windows : [])
      .map(parseWindow)
      .filter((window): window is UsageQuotaWindow => window !== null);
    if (executor === "codex") {
      for (const window of windows) {
        if (!window.group && !window.modelIds && !window.textOnly) window.scope = "ordinary";
      }
    }
    const asOf = parseIsoMs(str(item.asOf));
    const readDeferred = item.readDeferred === true;
    const errText = str(item.lapsed) || str(item.error);
    const expiredLogin = Boolean(str(item.lapsed)) || EXPIRED_ERROR_RE.test(errText);
    const readError = Boolean(str(item.readError) || (errText && !expiredLogin));
    const allowed = typeof item.ordinaryUsageAllowed === "boolean" ? item.ordinaryUsageAllowed : null;
    const spendControlReached = typeof item.spendControlReached === "boolean" ? item.spendControlReached : null;
    const headroom = quotaHeadroom({ windows, ordinaryUsageAllowed: allowed, spendControlReached }, now);
    const stale = readDeferred || readError || asOf !== null || allQuotaWindowsExpired(now, windows);
    let status: UsageExecutorQuota["status"];
    if (expiredLogin) status = "expired";
    else if (errText) status = "error";
    else if (allowed === false || spendControlReached || (!stale && headroom.exhausted)) status = "rate_limited";
    else if (stale || headroom.expired) status = "unknown";
    else status = item.active === false || item.on === false ? "available" : "active";

    // A spent ordinary lane must not become an all-model denial when the card is projected again.
    const ordinaryUsageAllowed =
      expiredLogin || allowed === false || spendControlReached ? false : stale ? null : allowed;
    const resetCount = num(obj(item.resets).count);
    const resetCreditsAvailable = resetCount !== null && resetCount >= 0 ? Math.trunc(resetCount) : null;
    const key = options.gatewayKey ?? gatewayLabel;
    const creditsPool = str(item.creditsPool) && poolKey(key, item, "credits", str(item.creditsPool));
    const sharedBalance = str(item.sharedBalance) && poolKey(key, item, "balance", str(item.sharedBalance));
    const balanceDisplay = formatBalance(item.balance, str(item.currency));
    const updatedAt = parseIsoMs(str(item.readAt)) ?? asOf ?? (stale ? null : now);

    // A display email can occur in multiple workspaces. Use Magpie's full selector and origin;
    // an alias or a change in response order must never retarget a recheck.
    const selector = str(item.user);
    const pin = str(item.pin);
    const identityPart = pin
      ? poolKey(key, item, "pin", pin)
      : selector
        ? poolKey(key, item, "card", JSON.stringify([kind, selector, plan]))
        : `anonymous-${i}`;
    const baseId = `gateway:magpie:${executor}:${identityPart}`;
    const dupCount = seenIds.get(baseId) ?? 0;
    seenIds.set(baseId, dupCount + 1);
    const id = dupCount === 0 ? baseId : `${baseId}#${dupCount + 1}`;

    out.push({
      id,
      executor,
      executorLabel,
      accountLabel,
      email,
      orgOrWorkspace,
      provider: rawProvider,
      authKind: isSubscription ? "subscription_oauth" : "api_key",
      plan,
      profileId: null,
      profileName: null,
      gatewayLabel,
      isActive: item.active !== false && item.on !== false,
      status,
      statusDetail: null,
      ...(readError ? { readError: "unavailable" as const } : {}),
      ...(readDeferred ? { readDeferred: true } : {}),
      ...(asOf !== null ? { asOf } : {}),
      ...(creditsPool ? { creditsPool } : {}),
      ...(sharedBalance ? { sharedBalance } : {}),
      ...(item.maybeShared === true ? { maybeShared: true } : {}),
      ordinaryUsageAllowed,
      spendControlReached,
      resetCreditsAvailable,
      balanceDisplay,
      windows,
      source: "gateway_live",
      stale,
      updatedAt,
    });
  }

  return out;
}

type Target = MagpieQuotaEndpoint & { url: URL; key: string; cacheKey: string; name: string };
type Card = { provider: string; user: string; recheckId: string };
type GatewaySnapshot = { rows: UsageExecutorQuota[]; cards: Map<string, Card>; canRecheck: boolean };

function gatewayTargets(options: FetchMagpieQuotasOptions) {
  const env = options.env ?? process.env;
  const targets: Target[] = [];
  const seenUrls = new Set<string>();
  const seenKeys = new Set<string>();
  const names = new Set<string>();
  const duplicates = new Set<string>();
  const addTarget = (ep: MagpieQuotaEndpoint) => {
    const baseUrl = normalizeQuotasUrl(ep.baseUrl);
    if (!baseUrl || (!ep.credentialId && seenUrls.has(baseUrl))) return;
    const url = new URL(baseUrl);
    const key = gatewayKey(url, ep.credentialId);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    seenUrls.add(baseUrl);
    const label = ep.label?.trim() || "Magpie";
    const name = JSON.stringify([url.origin, label]);
    if (names.has(name)) duplicates.add(name);
    names.add(name);
    const cacheKey = JSON.stringify([key, ep.configRevision]);
    targets.push({ ...ep, label, baseUrl, url, key, cacheKey, name });
  };

  for (const ep of options.endpoints ?? []) addTarget(ep);

  const allowLocalDefault =
    env.RAMULUS_DISABLE_LOCAL_DISCOVERY !== "1" &&
    !(env.VITEST === "true" && env.RAMULUS_ENABLE_LOCAL_DISCOVERY !== "1");

  if (allowLocalDefault) {
    const envAddr = env.MAGPIE_ADDR?.trim();
    if (envAddr) {
      const candidate = /^https?:\/\//i.test(envAddr) ? envAddr : `http://${envAddr}`;
      try {
        const parsed = new URL(candidate);
        if (isLoopbackHost(parsed.hostname)) {
          addTarget({ baseUrl: candidate, label: "Magpie", supportsRecheck: true });
        }
      } catch {
        // ignore malformed MAGPIE_ADDR
      }
    }
    addTarget({ baseUrl: DEFAULT_MAGPIE_ORIGIN, label: "Magpie", supportsRecheck: true });
  }

  return targets.map((target) =>
    duplicates.has(target.name) ? { ...target, label: `${target.label} · ${target.key.slice(0, 6)}` } : target,
  );
}

function headersFor(target: Target) {
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = target.readBearerToken ? target.readBearerToken() : target.bearerToken;
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

/** A kept report is also available to read-only keys. Only Magpie's own key metadata can opt a key in. */
async function permitsRecheck(
  options: FetchMagpieQuotasOptions,
  target: Target,
  headers: Record<string, string>,
  signal: AbortSignal,
) {
  if (!options.allowRecheck || !target.supportsRecheck || signal.aborted) return false;
  if (!headers.Authorization) return isLoopbackHost(target.url.hostname);
  const url = new URL(target.url);
  url.pathname = url.pathname.replace(/\/quotas$/, "/me");
  try {
    const res = await (options.fetchFn ?? fetch)(url.toString(), {
      headers,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    return obj(await res.json()).readOnly === false;
  } catch {
    return false;
  }
}

function gatewaySnapshot(payload: unknown, target: Target, now: number): GatewaySnapshot {
  const { url, key } = target;
  const items = quotaItems(payload);
  const list = Array.isArray(payload) ? payload : obj(payload).data;
  if (!Array.isArray(list) || items.length !== list.length) throw new Error("Invalid gateway quota response");
  const local = url.origin === DEFAULT_MAGPIE_ORIGIN && url.pathname === "/v1/magpie/quotas";
  const gateway = { key, origin: url.origin, ...(local ? { management: "local_magpie" as const } : {}) };
  const cards = new Map<string, Card>();
  const seen = new Map<string, string>();
  const rows = parseGatewayCards(items, { gatewayKey: key, gatewayLabel: target.label ?? "Magpie", now }).map(
    (row, index) => {
      const item = items[index] ?? {};
      const id = local && !target.credentialId ? row.id : `${key}:${row.id}`;
      const provider = str(item.provider);
      const user = str(item.user);
      // The upstream POST only understands provider + user. A duplicate or forwarded name
      // cannot identify one local card. Never accept an arbitrary selector from a client.
      const selector = JSON.stringify([provider, user.toLowerCase()]);
      const previous = seen.get(selector);
      if (previous) cards.delete(previous);
      else if (provider && user && !str(item.from) && !provider.includes("/"))
        cards.set(id, { provider, user, recheckId: randomUUID() });
      seen.set(selector, id);
      return UsageExecutorQuota.parse({
        ...row,
        gateway,
        id,
        ...(target.configRevision ? { configRevision: target.configRevision } : {}),
      });
    },
  );
  return { rows, cards, canRecheck: false };
}

/** This capability must come from trusted Host policy for the current grant and gateway revision. */
export type MagpieQuotaRecheck = UsageQuotaRecheckRequest & {
  authorize: (gatewayKey: string, revision: string | undefined) => boolean | Promise<boolean>;
};

export class MagpieQuotaReader {
  readonly #cache = new UsageQuotaCache<GatewaySnapshot>();
  readonly #nextRecheck: Map<string, number>;
  readonly #cardErrors = new WeakMap<GatewaySnapshot, Map<string, "throttled" | "unavailable">>();

  constructor(throttle = new Map<string, number>()) {
    this.#nextRecheck = throttle;
  }

  invalidate() {
    this.#cache.invalidate();
  }

  hasTarget(options: FetchMagpieQuotasOptions, key: string, revision: string | undefined) {
    return gatewayTargets(options).some(
      (target) => target.key === key && target.configRevision === revision && target.supportsRecheck,
    );
  }

  async read(options: FetchMagpieQuotasOptions) {
    const targets = gatewayTargets(options);
    this.#cache.retain(new Set(targets.map((target) => target.cacheKey)));
    await Promise.all(targets.map((target) => this.#readTarget(target, options)));
  }

  #readTarget(target: Target, options: FetchMagpieQuotasOptions, accept?: () => Promise<boolean>) {
    const now = options.now ?? Date.now;
    const refresh = options.refresh === true;
    return this.#cache.read(
      target.cacheKey,
      refresh,
      now,
      async () => {
        const timeout = AbortSignal.timeout(
          options.timeoutMs ?? (refresh ? DEFAULT_REFRESH_TIMEOUT_MS : DEFAULT_PASSIVE_TIMEOUT_MS),
        );
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        signal.throwIfAborted();
        const url = new URL(target.url);
        // A plain GET can start vendor reads. Request the cached report for both passive and manual rereads.
        url.searchParams.set("kept", "1");
        let headers: Record<string, string>;
        try {
          headers = headersFor(target);
        } catch {
          return { readError: "access_denied" };
        }
        const res = await (options.fetchFn ?? fetch)(url.toString(), {
          headers,
          signal,
          redirect: "error",
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          if (res.status === 401 || res.status === 403) return { readError: "access_denied" };
          return { readError: res.status === 429 ? "throttled" : "unavailable" };
        }
        const value = gatewaySnapshot(await res.json(), target, now());
        // The explicit readback already checked key access immediately before its POST.
        value.canRecheck =
          value.cards.size > 0 && (Boolean(accept) || (await permitsRecheck(options, target, headers, signal)));
        const previous = this.#cache.get(target.cacheKey)?.value;
        if (previous) {
          const retained = new Map(previous.rows.map((row) => [row.id, row]));
          value.rows = value.rows.map((row) => {
            const card = value.cards.get(row.id);
            const prior = previous.cards.get(row.id);
            if (!card || !prior || card.user !== prior.user || card.provider !== prior.provider) return row;
            if (previous.canRecheck) card.recheckId = prior.recheckId;
            const old = retained.get(row.id);
            if (!old) return row;
            if (row.readError && !row.windows.length && !row.balanceDisplay) {
              return { ...old, stale: true, readError: row.readError };
            }
            if (
              row.updatedAt != null &&
              old.updatedAt != null &&
              row.updatedAt < old.updatedAt &&
              row.status !== "expired"
            )
              return { ...old, stale: true, readError: "unavailable" };
            return row;
          });
        }
        return {
          value,
          expiresAt: quotaExpiry(
            now(),
            value.rows.flatMap((row) => row.windows),
          ),
        };
      },
      { accept },
    );
  }

  /** Project again after other readers finish. A removed credential or rotated revision cannot reappear. */
  snapshot(options: FetchMagpieQuotasOptions) {
    const rows: UsageExecutorQuota[] = [];
    const failures = new Map<string, NonNullable<UsageExecutorQuota["readError"]>>();
    for (const target of gatewayTargets(options)) {
      const snapshot = this.#cache.get(target.cacheKey);
      if (!snapshot) continue;
      if (snapshot.readError) failures.set(target.key, snapshot.readError);
      const errors = snapshot.value && this.#cardErrors.get(snapshot.value);
      for (const row of snapshot.value?.rows ?? []) {
        const readError = snapshot.readError ?? errors?.get(row.id);
        const card =
          options.allowRecheck && target.supportsRecheck && snapshot.value?.canRecheck
            ? snapshot.value.cards.get(row.id)
            : undefined;
        rows.push({
          ...structuredClone(row),
          ...(card && row.gateway ? { gateway: { ...row.gateway, recheckId: card.recheckId } } : {}),
          ...(readError ? { stale: true, readError } : {}),
        });
      }
    }
    return { rows: projectSharedBalances(rows), failures };
  }

  /** Only an explicit, positively authorized request can send a targeted POST.
   * A 200 can also mean upstream throttling, so never promise a fresh reading.
   */
  async recheck(
    options: FetchMagpieQuotasOptions,
    request: MagpieQuotaRecheck,
  ): Promise<UsageQuotaRecheckResult["status"]> {
    const target = gatewayTargets(options).find((entry) => entry.key === request.gatewayKey);
    if (!options.allowRecheck || !target?.supportsRecheck || target.configRevision !== request.configRevision)
      return "unsupported";
    const authorized = async () =>
      !options.signal?.aborted &&
      (await request.authorize(target.key, target.configRevision)) &&
      !options.signal?.aborted;
    if (!(await authorized())) return "access_denied";
    const snapshot = this.#cache.get(target.cacheKey);
    const value = snapshot?.value;
    const card = value?.cards.get(request.quotaId);
    if (!value?.canRecheck || !card || card.recheckId !== request.recheckId) return "unsupported";
    const current = async () => (await authorized()) && this.#cache.get(target.cacheKey) === snapshot;
    const failed = (reason: "unavailable" | "throttled") => {
      if (this.#cache.get(target.cacheKey) === snapshot) {
        const errors = this.#cardErrors.get(value) ?? new Map();
        errors.set(request.quotaId, reason);
        this.#cardErrors.set(value, errors);
      }
      return reason;
    };
    const clock = options.now ?? Date.now;
    const now = clock();
    const key = createHash("sha256")
      .update(JSON.stringify([target.url.origin, target.url.pathname, card.provider, card.user.toLowerCase()]))
      .digest("hex");
    for (const [id, due] of this.#nextRecheck) if (due <= now) this.#nextRecheck.delete(id);
    if (this.#nextRecheck.has(key)) return "throttled";
    const url = new URL(target.url);
    url.pathname += "/refresh";
    url.searchParams.set("provider", card.provider);
    url.searchParams.set("user", card.user);
    try {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 32_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const headers = headersFor(target);
      const permitted = await permitsRecheck(options, target, headers, signal);
      if (!(await current())) return "access_denied";
      if (!permitted) {
        value.canRecheck = false;
        return "access_denied";
      }
      // A second click can race the key check. Reserve the throttle only at dispatch.
      if (this.#nextRecheck.has(key)) return "throttled";
      signal.throwIfAborted();
      this.#nextRecheck.set(key, clock() + 30_000);
      const res = await (options.fetchFn ?? fetch)(url.toString(), {
        method: "POST",
        headers,
        signal,
        redirect: "error",
      });
      await res.body?.cancel().catch(() => {});
      if (!(await current())) return "access_denied";
      if ([401, 403, 404, 405, 501].includes(res.status)) {
        value.canRecheck = false;
        return res.status === 401 || res.status === 403 ? "access_denied" : "unsupported";
      }
      if (!res.ok) return failed(res.status === 429 ? "throttled" : "unavailable");
      // The POST returns peer cards in a different format. Re-read only the retained snapshot.
      this.#cache.invalidate(target.cacheKey);
      const invalidated = this.#cache.get(target.cacheKey);
      await this.#readTarget(target, { ...options, refresh: true }, authorized);
      if (!(await authorized())) return "access_denied";
      const result = this.#cache.get(target.cacheKey);
      if (!result || result === invalidated) return "unavailable";
      if (result.readError) return result.readError;
      if (result.value?.cards.get(request.quotaId)?.recheckId !== card.recheckId) return "identity_changed";
      return result.value?.rows.find((row) => row.id === request.quotaId)?.readError ?? "requested";
    } catch {
      return (await current()) ? failed("unavailable") : "access_denied";
    }
  }
}

export async function fetchMagpieQuotas(options: FetchMagpieQuotasOptions = {}): Promise<UsageExecutorQuota[]> {
  const reader = new MagpieQuotaReader();
  await reader.read(options);
  return reader.snapshot(options).rows;
}
