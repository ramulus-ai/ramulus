// Host runtime fault-tolerance registry, rate-limited fault logging, subsystem isolation helpers,
// and process-level exception/rejection guards. Prevents localized faults from crashing the Host
// while surfacing degraded or auto-repaired state honestly in logs and System Doctor.
import type { DoctorCheckItem } from "@ramulus/core";

export type HostHealthSeverity = "warn" | "error";

export interface HostHealthIssue {
  readonly key: string;
  readonly subsystem: string;
  readonly code: string;
  readonly severity: HostHealthSeverity;
  readonly repaired: boolean;
  readonly detail: string;
  readonly count: number;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
}

export interface RecordHostHealthInput {
  subsystem: string;
  code: string;
  severity?: HostHealthSeverity;
  repaired?: boolean;
  detail: string;
  /** Suppress stderr logging (e.g. when the caller already logged a richer diagnostic). */
  silent?: boolean;
}

const MAX_ISSUES = 64;
const MAX_DETAIL_CHARS = 240;
const LOG_COOLDOWN_MS = 60_000;

export function formatHostError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
        ? `${error.name}: ${error.message}`
        : error.name
      : String(error ?? "Unknown error");
  const singleLine = raw.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= MAX_DETAIL_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_DETAIL_CHARS - 1)}…`;
}

export class HostHealthRegistry {
  private readonly now: () => number;
  private readonly entries = new Map<
    string,
    {
      issue: HostHealthIssue;
      lastLoggedAt: number;
      suppressedSinceLog: number;
    }
  >();

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now;
  }

  record(input: RecordHostHealthInput): HostHealthIssue {
    const now = this.now();
    const key = `${input.subsystem}:${input.code}`;
    const detail =
      input.detail.length <= MAX_DETAIL_CHARS ? input.detail : `${input.detail.slice(0, MAX_DETAIL_CHARS - 1)}…`;
    const severity = input.severity ?? "warn";
    const repaired = Boolean(input.repaired);
    const existing = this.entries.get(key);

    if (existing) {
      const updated: HostHealthIssue = {
        ...existing.issue,
        severity: existing.issue.severity === "error" || severity === "error" ? "error" : "warn",
        repaired: repaired && existing.issue.repaired,
        detail,
        count: existing.issue.count + 1,
        lastSeenAt: now,
      };
      existing.issue = updated;
      if (!input.silent) {
        if (now - existing.lastLoggedAt >= LOG_COOLDOWN_MS) {
          const suffix = existing.suppressedSinceLog > 0 ? ` (+${existing.suppressedSinceLog} similar suppressed)` : "";
          console.warn(
            `[host:resilience] ${updated.subsystem}/${updated.code} (x${updated.count}): ${updated.detail}${suffix}`,
          );
          existing.lastLoggedAt = now;
          existing.suppressedSinceLog = 0;
        } else {
          existing.suppressedSinceLog += 1;
        }
      }
      return updated;
    }

    const issue: HostHealthIssue = {
      key,
      subsystem: input.subsystem,
      code: input.code,
      severity,
      repaired,
      detail,
      count: 1,
      firstSeenAt: now,
      lastSeenAt: now,
    };
    if (this.entries.size >= MAX_ISSUES) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [candidateKey, entry] of this.entries) {
        if (entry.issue.lastSeenAt < oldestAt) {
          oldestAt = entry.issue.lastSeenAt;
          oldestKey = candidateKey;
        }
      }
      if (oldestKey) this.entries.delete(oldestKey);
    }
    this.entries.set(key, {
      issue,
      lastLoggedAt: input.silent ? 0 : now,
      suppressedSinceLog: 0,
    });
    if (!input.silent) {
      const level = severity === "error" ? console.error : console.warn;
      level(`[host:resilience] ${issue.subsystem}/${issue.code}: ${issue.detail}`);
    }
    return issue;
  }

  resolve(subsystem: string, code: string): boolean {
    return this.entries.delete(`${subsystem}:${code}`);
  }

  issues(): HostHealthIssue[] {
    return [...this.entries.values()].map((entry) => entry.issue).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  summary(): {
    status: "healthy" | "degraded";
    totalIssues: number;
    repairedCount: number;
    degradedSubsystems: string[];
    issues: HostHealthIssue[];
  } {
    const list = this.issues();
    const degradedSubsystems = [...new Set(list.filter((item) => !item.repaired).map((item) => item.subsystem))];
    const repairedCount = list.filter((item) => item.repaired).length;
    return {
      status: degradedSubsystems.length > 0 ? "degraded" : "healthy",
      totalIssues: list.length,
      repairedCount,
      degradedSubsystems,
      issues: list,
    };
  }

  /** Converts recorded fault-isolation & self-heal events into System Doctor checks. */
  toDoctorChecks(): DoctorCheckItem[] {
    const list = this.issues();
    if (list.length === 0) {
      return [
        {
          id: "host.resilience",
          category: "storage",
          status: "ok",
          code: "host.resilience.healthy",
          detail: "No corrupted records, degraded slices, or fault isolations recorded",
          action: null,
          runtimeId: null,
        },
      ];
    }

    const checks: DoctorCheckItem[] = [];
    const storageIssues = list.filter((i) => i.subsystem === "storage" || i.subsystem === "fts");
    const runtimeIssues = list.filter((i) => i.subsystem !== "storage" && i.subsystem !== "fts");

    if (storageIssues.length > 0) {
      const hasUnrepairedError = storageIssues.some((i) => !i.repaired && i.severity === "error");
      const allRepaired = storageIssues.every((i) => i.repaired);
      const summary = storageIssues
        .slice(0, 4)
        .map((i) => `${i.code}(x${i.count}): ${i.detail}`)
        .join("; ");
      checks.push({
        id: "host.storage_resilience",
        category: "storage",
        status: hasUnrepairedError ? "error" : "warn",
        code: allRepaired ? "host.storage.auto_repaired" : "host.storage.degraded",
        detail: summary.slice(0, 400),
        action: "refresh",
        runtimeId: null,
      });
    }

    if (runtimeIssues.length > 0) {
      const hasError = runtimeIssues.some((i) => !i.repaired && i.severity === "error");
      const summary = runtimeIssues
        .slice(0, 4)
        .map((i) => `${i.subsystem}/${i.code}(x${i.count}): ${i.detail}`)
        .join("; ");
      checks.push({
        id: "host.runtime_resilience",
        category: "runtime",
        status: hasError ? "error" : "warn",
        code: "host.runtime.faults_isolated",
        detail: summary.slice(0, 400),
        action: "refresh",
        runtimeId: null,
      });
    }

    return checks;
  }

  /** Runs a non-core synchronous subsystem operation with fault isolation. */
  runIsolated(subsystem: string, code: string, fn: () => void): boolean {
    try {
      fn();
      return true;
    } catch (error) {
      this.record({
        subsystem,
        code,
        severity: "warn",
        detail: formatHostError(error),
      });
      return false;
    }
  }

  /** Runs a non-core async task with fault isolation (prevents unhandledRejection). */
  runIsolatedAsync(subsystem: string, code: string, fn: () => Promise<unknown>): void {
    void Promise.resolve()
      .then(fn)
      .catch((error: unknown) => {
        this.record({
          subsystem,
          code,
          severity: "warn",
          detail: formatHostError(error),
        });
      });
  }

  /** Reads an optional snapshot slice, isolating failures so `/api/snapshot` never 500s. */
  safeSlice<T>(sliceName: string, fn: () => T, fallback: () => T): T {
    try {
      return fn();
    } catch (error) {
      this.record({
        subsystem: "snapshot",
        code: `slice_${sliceName}`,
        severity: "error",
        detail: formatHostError(error),
      });
      return fallback();
    }
  }
}

export interface ProcessGuardsOptions {
  health?: HostHealthRegistry;
  /** Called once when an unrecoverable fatal condition occurs (e.g. OOM or uncaughtException storm). */
  onFatal?: (reason: string, error: unknown) => void;
  /** Maximum synchronous uncaughtExceptions allowed within `stormWindowMs` before triggering fatal shutdown. */
  maxUncaughtInWindow?: number;
  stormWindowMs?: number;
  now?: () => number;
}

const FATAL_ERROR_CODES = new Set(["ERR_OUT_OF_MEMORY", "ERR_WORKER_OUT_OF_MEMORY"]);

function isImmediatelyFatalError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && FATAL_ERROR_CODES.has(code)) return true;
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string" && /out of memory|allocation failed/i.test(message)) return true;
  return false;
}

/**
 * Installs bounded process-level `unhandledRejection` and `uncaughtException` guards.
 * Transient async/socket/stream errors are isolated and recorded rather than terminating the Host;
 * OOM or synchronous exception storms trigger a clean fatal shutdown so the Supervisor can restart.
 */
export function installProcessGuards(options: ProcessGuardsOptions = {}): () => void {
  const now = options.now ?? Date.now;
  const maxUncaught = Math.max(2, options.maxUncaughtInWindow ?? 8);
  const stormWindowMs = Math.max(1_000, options.stormWindowMs ?? 30_000);
  const uncaughtTimestamps: number[] = [];
  let fatalTriggered = false;

  const triggerFatal = (reason: string, error: unknown) => {
    if (fatalTriggered) return;
    fatalTriggered = true;
    console.error(`[host:fatal] ${reason}:`, error);
    options.onFatal?.(reason, error);
  };

  const onUnhandledRejection = (reason: unknown) => {
    const detail = formatHostError(reason);
    if (options.health) {
      options.health.record({
        subsystem: "process",
        code: "unhandled_rejection",
        severity: "error",
        detail,
      });
    } else {
      console.error(`[host:resilience] unhandledRejection: ${detail}`);
    }
    if (isImmediatelyFatalError(reason)) {
      triggerFatal("fatal unhandledRejection", reason);
    }
  };

  const onUncaughtException = (error: Error, origin: string) => {
    const detail = `${origin}: ${formatHostError(error)}`;
    if (options.health) {
      options.health.record({
        subsystem: "process",
        code: "uncaught_exception",
        severity: "error",
        detail,
      });
    } else {
      console.error(`[host:resilience] uncaughtException (${origin}):`, error);
    }
    if (isImmediatelyFatalError(error)) {
      triggerFatal("fatal uncaughtException", error);
      return;
    }
    const ts = now();
    uncaughtTimestamps.push(ts);
    while (uncaughtTimestamps.length > 0 && ts - (uncaughtTimestamps[0] ?? 0) > stormWindowMs) {
      uncaughtTimestamps.shift();
    }
    if (uncaughtTimestamps.length >= maxUncaught) {
      triggerFatal(`uncaughtException storm (${uncaughtTimestamps.length} in ${stormWindowMs}ms)`, error);
    }
  };

  process.on("unhandledRejection", onUnhandledRejection);
  process.on("uncaughtException", onUncaughtException);

  return () => {
    process.off("unhandledRejection", onUnhandledRejection);
    process.off("uncaughtException", onUncaughtException);
  };
}
