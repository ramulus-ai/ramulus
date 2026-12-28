// Host-authoritative Account Pool management, sticky selection, persistent cooldown tracking,
// and TTL-cached member probing across isolated profiles, native default, and Vault API key fallbacks.
import { isDeepStrictEqual } from "node:util";
import {
  type AccountExclusion,
  type AccountPool,
  type AccountPoolCreateInput,
  type AccountPoolMember,
  type AccountPoolMemberHealth,
  type AccountPoolMemberTarget,
  type AccountPoolUpdateInput,
  type AccountRoutingContext,
  accountPoolMemberTargetKey,
  planAccountPool,
  type RateLimitSummary,
} from "@ramulus/core";
import type { Executors } from "../application/agents/executors.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import { newId } from "../util/ids.ts";
import type { ProfileService } from "./profiles.ts";
import { accountCommandEnv } from "./profiles.ts";

export class AccountPoolError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  constructor(status: 400 | 404 | 409, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const BACKOFF_COOLDOWN_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const PROBE_POOL_TTL_MS = 15_000;

export { accountPoolMemberTargetKey };

export type PoolSelectionResult =
  | {
      kind: "selected";
      pool: AccountPool;
      member: AccountPoolMember;
      targetKey: string;
      label: string;
      sticky: boolean;
      revision: string | null;
    }
  | {
      kind: "exhausted";
      pool: AccountPool;
      earliestRecoveryAt: number | null;
      earliestMemberLabel: string | null;
      reasons: AccountExclusion[];
    };

export interface AccountPoolServiceDeps {
  repo: Repo;
  profiles: ProfileService;
  vault: SecretVault;
  executors?: Executors;
  onNativeRateLimit?: (executor: string, rateLimits: RateLimitSummary) => void;
  onProbeComplete?: () => void;
  now?: () => number;
}

export class AccountPoolService {
  readonly #repo: Repo;
  readonly #profiles: ProfileService;
  readonly #vault: SecretVault;
  readonly #executors: Executors | null;
  readonly #onNativeRateLimit: ((executor: string, rateLimits: RateLimitSummary) => void) | null;
  readonly #onProbeComplete: (() => void) | null;
  readonly #now: () => number;
  readonly #probeInFlight = new Map<
    string,
    { key: string; signal: AbortSignal | undefined; promise: Promise<AccountPool> }
  >();
  readonly #lastProbeAt = new Map<string, { key: string; at: number }>();

  constructor(deps: AccountPoolServiceDeps) {
    this.#repo = deps.repo;
    this.#profiles = deps.profiles;
    this.#vault = deps.vault;
    this.#executors = deps.executors ?? null;
    this.#onNativeRateLimit = deps.onNativeRateLimit ?? null;
    this.#onProbeComplete = deps.onProbeComplete ?? null;
    this.#now = deps.now ?? Date.now;
  }

  list(executor?: string): AccountPool[] {
    return this.#repo.accountPools(executor);
  }

  get(id: string): AccountPool | null {
    return this.#repo.accountPool(id);
  }

  describeMember(member: AccountPoolMember): string {
    if (member.label?.trim()) return member.label.trim();
    if (member.target.kind === "isolated_profile") {
      const prof = this.#repo.agentProfile(member.target.profileId);
      if (prof) return prof.name;
      return member.target.profileId;
    }
    if (member.target.kind === "host_credential") {
      const cred = this.#repo.vaultCredential(member.target.credentialId);
      if (cred) return cred.label;
      return member.target.credentialId;
    }
    return "Native default";
  }

  #normalizeAndValidateMembers(
    executor: AccountPool["executor"],
    rawMembers: AccountPoolCreateInput["members"],
    previous: AccountPoolMember[] = [],
  ): AccountPoolMember[] {
    const seenIds = new Set<string>();
    const reserved = new Set(rawMembers.map((m) => m.id?.trim()).filter(Boolean));
    const seenTargetKeys = new Set<string>();
    const out: AccountPoolMember[] = [];

    for (let i = 0; i < rawMembers.length; i += 1) {
      const m = rawMembers[i];
      if (!m) continue;
      const targetKey = accountPoolMemberTargetKey(m.target);
      if (seenTargetKeys.has(targetKey)) {
        throw new AccountPoolError(400, "duplicate_member", "Each account can only appear once in the same pool");
      }
      seenTargetKeys.add(targetKey);

      if (m.target.kind === "isolated_profile") {
        const profile = this.#repo.agentProfile(m.target.profileId);
        if (!profile) {
          throw new AccountPoolError(404, "profile_not_found", `Isolated profile ${m.target.profileId} not found`);
        }
        if (profile.executor !== executor) {
          throw new AccountPoolError(
            400,
            "executor_mismatch",
            `Isolated profile "${profile.name}" belongs to ${profile.executor}, not ${executor}`,
          );
        }
      } else if (m.target.kind === "host_credential") {
        const cred = this.#repo.vaultCredential(m.target.credentialId);
        if (!cred) {
          throw new AccountPoolError(
            404,
            "credential_not_found",
            `Vault credential ${m.target.credentialId} not found`,
          );
        }
        if (cred.kind === "mcp_secret") {
          throw new AccountPoolError(400, "invalid_credential", "MCP credentials cannot be used for executor sign-in");
        }
      }

      // A client may resend a target list without server-assigned IDs. Retain leases and cooldowns.
      const same = previous.find((item) => accountPoolMemberTargetKey(item.target) === targetKey);
      let id = m.id?.trim() || (same && !reserved.has(same.id) ? same.id : `mem_${i + 1}_${newId("m").slice(-6)}`);
      while (seenIds.has(id)) {
        id = `mem_${newId("m").slice(-8)}`;
      }
      seenIds.add(id);

      out.push({
        id,
        target: m.target,
        enabled: m.enabled ?? true,
        priority: m.priority ?? i,
        ...(m.label !== undefined ? { label: m.label } : {}),
      });
    }

    if (out.length === 0) {
      throw new AccountPoolError(400, "empty_pool", "Account pool must contain at least one member");
    }
    return out;
  }

  create(input: AccountPoolCreateInput): AccountPool {
    const now = this.#now();
    const members = this.#normalizeAndValidateMembers(input.executor, input.members);
    const pool: AccountPool = {
      configRevision: newId("cfg"),
      id: newId("pool"),
      executor: input.executor,
      name: input.name.trim(),
      strategy: input.strategy ?? "priority",
      members,
      autoSwitchOnRateLimit: input.autoSwitchOnRateLimit ?? false,
      autoSwitchOnAuthFailure: input.autoSwitchOnAuthFailure ?? false,
      ...(input.policy ? { policy: input.policy } : {}),
      maxSwitchesPerTurn: input.maxSwitchesPerTurn ?? 2,
      health: {},
      createdAt: now,
      updatedAt: now,
    };
    this.#validatePolicy(pool);
    this.#repo.write(() => this.#repo.saveAccountPool(pool));
    return this.#repo.accountPool(pool.id) ?? pool;
  }

  prepareUpdate(existing: AccountPool, patch: AccountPoolUpdateInput): AccountPool {
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== (existing.configRevision ?? null)) {
      throw new AccountPoolError(
        409,
        "pool_changed",
        "Account pool changed. Review the current settings before saving.",
      );
    }
    if (existing.policy && patch.expectedRevision === undefined) {
      throw new AccountPoolError(
        409,
        "pool_changed",
        "Update the client before changing protected account pool settings.",
      );
    }
    const nextMembers = patch.members
      ? this.#normalizeAndValidateMembers(existing.executor, patch.members, existing.members)
      : existing.members;
    const next: AccountPool = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() : existing.name,
      strategy: patch.strategy ?? existing.strategy,
      members: nextMembers,
      ...(patch.policy ? { policy: patch.policy } : {}),
      autoSwitchOnRateLimit: patch.autoSwitchOnRateLimit ?? existing.autoSwitchOnRateLimit,
      autoSwitchOnAuthFailure: patch.autoSwitchOnAuthFailure ?? existing.autoSwitchOnAuthFailure,
      maxSwitchesPerTurn: patch.maxSwitchesPerTurn ?? existing.maxSwitchesPerTurn,
    };
    this.#validatePolicy(next, existing);
    return isDeepStrictEqual(existing, next)
      ? existing
      : { ...next, configRevision: newId("cfg"), updatedAt: this.#now() };
  }

  update(id: string, patch: AccountPoolUpdateInput): AccountPool {
    const existing = this.#repo.accountPool(id);
    if (!existing) throw new AccountPoolError(404, "not_found", "Account pool not found");
    const next = this.prepareUpdate(existing, patch);
    if (next === existing) return existing;
    const oldTargets = new Map(existing.members.map((m) => [m.id, accountPoolMemberTargetKey(m.target)]));
    this.#repo.write(() => {
      for (const member of next.members) {
        if (existing.health?.[member.id] && oldTargets.get(member.id) !== accountPoolMemberTargetKey(member.target))
          this.#repo.clearAccountPoolMemberHealth(id, member.id);
      }
      this.#repo.saveAccountPool(next);
    });
    this.#lastProbeAt.delete(id);
    return this.#repo.accountPool(id) ?? next;
  }

  #validatePolicy(pool: AccountPool, previous?: AccountPool): void {
    const plan = this.plan(pool);
    const policy = pool.policy;
    if (policy) {
      for (const entry of policy.paidFallbacks) {
        if (
          !entry.revision ||
          !plan.candidates.some(
            (item) =>
              item.targetKey === `cred:${entry.credentialId}` &&
              item.revision === entry.revision &&
              item.billing === "metered",
          )
        ) {
          throw new AccountPoolError(
            409,
            "credential_changed",
            "Review the current metered credentials before saving.",
          );
        }
      }
      for (const entry of policy.contextTransfer) {
        if (
          !entry.revision ||
          !plan.candidates.some(
            (item) => item.targetKey === entry.targetKey && item.revision === entry.revision && item.organization,
          )
        ) {
          throw new AccountPoolError(
            409,
            "account_changed",
            "Review the identities and organizations before allowing context transfer.",
          );
        }
      }
    }
    if (
      ((pool.autoSwitchOnRateLimit && !previous?.autoSwitchOnRateLimit) ||
        (pool.autoSwitchOnAuthFailure && !previous?.autoSwitchOnAuthFailure)) &&
      plan.eligible.length < 2
    ) {
      throw new AccountPoolError(400, "no_backup", "Automatic switching requires two independent eligible accounts.");
    }
  }

  remove(id: string): boolean {
    const existing = this.#repo.accountPool(id);
    if (!existing) return false;
    if (
      this.#repo
        .executorBindings(existing.executor)
        .some(({ target }) => target.kind === "account_pool" && target.poolId === id) ||
      this.#repo
        .agents()
        .some(
          (agent) =>
            agent.poolLease?.poolId === id ||
            (agent.authBindingOverride?.kind === "account_pool" && agent.authBindingOverride.poolId === id),
        )
    ) {
      throw new AccountPoolError(
        409,
        "account_referenced",
        "Review conversations and defaults before deleting this pool.",
      );
    }
    this.#repo.write(() => this.#repo.deleteAccountPool(id));
    this.#lastProbeAt.delete(id);
    return true;
  }

  plan(
    pool: AccountPool,
    options: Partial<Omit<AccountRoutingContext, "credential" | "profile" | "native" | "projectId">> = {},
  ) {
    const current = this.#executors?.info(pool.executor)?.auth?.accounts.filter((account) => account.isActive);
    const scope = pool.policy?.scope;
    return planAccountPool(pool, {
      ...options,
      now: options.now ?? this.#now(),
      workspaceId: options.workspaceId ?? (scope?.kind === "workspace" ? scope.workspaceId : undefined),
      projectId: options.workspaceId
        ? this.#repo.workspace(options.workspaceId)?.projectId
        : options.workspaceId === undefined && scope?.kind === "project"
          ? scope.projectId
          : undefined,
      native: current?.length === 1 ? current[0] : null,
      profile: (id) => this.#repo.agentProfile(id),
      credential: (id) => this.#repo.vaultCredential(id),
    });
  }

  selectMember(poolId: string, opts: Parameters<AccountPoolService["plan"]>[1] = {}): PoolSelectionResult | null {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) return null;
    const { selected, sticky, candidates } = this.plan(pool, { ...opts, workspaceId: opts.workspaceId ?? "" });
    if (selected) {
      return {
        kind: "selected",
        pool,
        member: selected.member,
        targetKey: selected.targetKey,
        label: this.describeMember(selected.member),
        sticky,
        revision: selected.revision,
      };
    }
    const recovery = candidates
      .filter((candidate) => candidate.member.enabled && candidate.resetAt !== null)
      .sort((left, right) => (left.resetAt ?? 0) - (right.resetAt ?? 0))[0];
    return {
      kind: "exhausted",
      pool,
      earliestRecoveryAt: recovery?.resetAt ?? null,
      earliestMemberLabel: recovery ? this.describeMember(recovery.member) : null,
      reasons: [...new Set(candidates.flatMap((candidate) => (candidate.excluded ? [candidate.excluded] : [])))],
    };
  }

  recordFailure(
    poolId: string,
    memberId: string,
    info: {
      code: string;
      retryAfterSec?: number | null | undefined;
      resetsAtMs?: number | null | undefined;
      message?: string | null | undefined;
      now?: number | undefined;
    },
  ): AccountPoolMemberHealth | null {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) return null;
    const member = pool.members.find((m) => m.id === memberId);
    if (!member) return null;
    const now = info.now ?? this.#now();
    const prev = pool.health?.[memberId];
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;

    let status: AccountPoolMemberHealth["status"] = "cooling_down";
    let cooldownUntil: number | null = null;

    if (info.code === "auth_required") {
      status = "invalid";
      cooldownUntil = null;
    } else {
      if (info.resetsAtMs !== undefined && info.resetsAtMs !== null && info.resetsAtMs > now) {
        cooldownUntil = Math.trunc(info.resetsAtMs);
      } else if (info.retryAfterSec !== undefined && info.retryAfterSec !== null && info.retryAfterSec > 0) {
        cooldownUntil = Math.trunc(now + info.retryAfterSec * 1000);
      } else {
        // Fallback to cached profile window reset time if available, else exponential backoff (5m -> 15m -> 60m).
        let profileReset: number | null = null;
        if (member.target.kind === "isolated_profile") {
          const prof = this.#repo.agentProfile(member.target.profileId);
          const futureResets = (prof?.lastAccountSummary?.rateLimits?.windows ?? [])
            .map((w) => w.resetsAt)
            .filter((ts): ts is number => ts !== null && ts > now);
          if (futureResets.length > 0) profileReset = Math.min(...futureResets);
        }
        const backoff =
          BACKOFF_COOLDOWN_MS[Math.min(consecutiveFailures - 1, BACKOFF_COOLDOWN_MS.length - 1)] ??
          BACKOFF_COOLDOWN_MS[BACKOFF_COOLDOWN_MS.length - 1] ??
          3_600_000;
        cooldownUntil = profileReset ?? now + backoff;
      }
    }

    const next: AccountPoolMemberHealth = {
      poolId,
      memberId,
      status,
      cooldownUntil,
      lastErrorCode: info.code.slice(0, 64),
      lastErrorMessage: null,
      lastRateLimitedAt: info.code === "rate_limited" ? now : (prev?.lastRateLimitedAt ?? null),
      consecutiveFailures,
      lastUsedAt: prev?.lastUsedAt ?? now,
      updatedAt: now,
    };
    this.#repo.write(() => this.#repo.saveAccountPoolMemberHealth(next, { emit: true }));
    return next;
  }

  recordSuccess(poolId: string, memberId: string, now = this.#now()): void {
    const pool = this.#repo.accountPool(poolId);
    if (!pool || !pool.members.some((m) => m.id === memberId)) return;
    const prev = pool.health?.[memberId];
    const wasUnhealthy = Boolean(prev && (prev.status !== "healthy" || prev.consecutiveFailures > 0));
    const next: AccountPoolMemberHealth = {
      poolId,
      memberId,
      status: "healthy",
      cooldownUntil: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastRateLimitedAt: prev?.lastRateLimitedAt ?? null,
      consecutiveFailures: 0,
      lastUsedAt: now,
      updatedAt: now,
    };
    this.#repo.write(() => this.#repo.saveAccountPoolMemberHealth(next, { emit: wasUnhealthy }));
  }

  clearCooldown(poolId: string, memberId: string): AccountPool {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) throw new AccountPoolError(404, "not_found", "Account pool not found");
    if (!pool.members.some((m) => m.id === memberId)) {
      throw new AccountPoolError(404, "member_not_found", "Account pool member not found");
    }
    if (pool.health?.[memberId]?.status === "invalid") {
      throw new AccountPoolError(409, "invalid_login", "Repair the login and check the account again.");
    }
    this.#repo.write(() => this.#repo.clearAccountPoolMemberHealth(poolId, memberId));
    return this.#repo.accountPool(poolId) ?? pool;
  }

  #probeIdentity(executor: string, target: AccountPoolMemberTarget) {
    if (target.kind === "host_credential") {
      const row = this.#repo.vaultCredential(target.credentialId);
      return row?.configRevision ?? row?.updatedAt;
    }
    if (target.kind === "isolated_profile") return this.#repo.agentProfile(target.profileId)?.configRevision;
    const info = this.#executors?.info(executor);
    const binding = this.#repo.executorBindings(executor).find((b) => b.scope.kind === "executor_default");
    return JSON.stringify([binding?.updatedAt, info?.auth?.activeAccountId, info?.auth?.state]);
  }

  async probeAll(poolId: string, signal?: AbortSignal, opts: { force?: boolean } = {}): Promise<AccountPool> {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) throw new AccountPoolError(404, "not_found", "Account pool not found");
    signal?.throwIfAborted();
    const identities = pool.members.map((m) => this.#probeIdentity(pool.executor, m.target));
    const key = JSON.stringify([pool.configRevision ?? pool.updatedAt, identities]);
    const last = this.#lastProbeAt.get(poolId);
    if (!opts.force && last?.key === key && this.#now() - last.at < PROBE_POOL_TTL_MS) {
      return pool;
    }
    const existing = this.#probeInFlight.get(poolId);
    if (existing?.key === key && !existing.signal?.aborted) return existing.promise;

    const run = (async () => {
      let stale = false;
      let probedProfile = false;
      let probedNative = false;
      await Promise.all(
        pool.members.map(async (member, index) => {
          if (signal?.aborted || !member.enabled) return;
          // A reused member ID can point at a different credential after an edit.
          // A turn may also have recorded a newer access failure while we waited.
          const current = () => {
            const live = this.#repo.accountPool(poolId);
            if (
              !signal?.aborted &&
              live &&
              (live.configRevision ?? live.updatedAt) === (pool.configRevision ?? pool.updatedAt) &&
              this.#probeIdentity(pool.executor, member.target) === identities[index] &&
              isDeepStrictEqual(live.health?.[member.id], pool.health?.[member.id])
            )
              return true;
            stale = true;
            return false;
          };
          if (member.target.kind === "isolated_profile") {
            try {
              const res = await this.#profiles.probe(member.target.profileId, signal, { emit: false });
              if (!current()) return;
              probedProfile = true;
              if (res.state === "unauthenticated") {
                this.recordFailure(poolId, member.id, {
                  code: "auth_required",
                  message: "Profile is not signed in",
                });
              } else if (res.account?.rateLimits?.ordinaryUsageAllowed === false) {
                const resets = res.account.rateLimits.windows
                  .map((w) => w.resetsAt)
                  .filter((ts): ts is number => ts !== null && ts > this.#now());
                this.recordFailure(poolId, member.id, {
                  code: "rate_limited",
                  resetsAtMs: resets.length > 0 ? Math.min(...resets) : null,
                  message: "Rate limit reached",
                });
              } else if (res.state === "authenticated") {
                const prev = this.#repo.accountPoolHealth(poolId)[member.id];
                if (
                  prev?.status === "invalid" ||
                  (prev?.status === "cooling_down" && res.account?.rateLimits?.ordinaryUsageAllowed === true)
                ) {
                  this.recordSuccess(poolId, member.id);
                }
              }
            } catch {
              // ignore transient probe errors
            }
          } else if (member.target.kind === "host_credential") {
            try {
              const res = await this.#vault.verify(member.target.credentialId, signal);
              if (!current()) return;
              if (!res.ok && res.status === "invalid") {
                this.recordFailure(poolId, member.id, { code: "auth_required", message: res.message });
              } else if (res.ok) {
                const prev = this.#repo.accountPoolHealth(poolId)[member.id];
                if (
                  prev?.status === "invalid" ||
                  (prev?.status === "cooling_down" && prev.cooldownUntil !== null && prev.cooldownUntil <= this.#now())
                ) {
                  this.recordSuccess(poolId, member.id);
                }
              }
            } catch {
              // ignore transient verify errors
            }
          } else if (member.target.kind === "native_default" && this.#executors) {
            try {
              const adapter = this.#executors.adapter(pool.executor);
              const runtimeEnv = accountCommandEnv(this.#repo, pool.executor, this.#executors.runtimeEnv());
              if (adapter?.auth?.probeProfile) {
                const res = await adapter.auth.probeProfile(runtimeEnv, undefined, signal);
                if (!current()) return;
                probedNative = true;
                if (res.account?.rateLimits) {
                  this.#onNativeRateLimit?.(pool.executor, res.account.rateLimits);
                }
                if (res.state === "unauthenticated") {
                  this.recordFailure(poolId, member.id, {
                    code: "auth_required",
                    message: "Native default login is not signed in",
                  });
                } else if (res.account?.rateLimits?.ordinaryUsageAllowed === false) {
                  const resets = res.account.rateLimits.windows
                    .map((w) => w.resetsAt)
                    .filter((ts): ts is number => ts !== null && ts > this.#now());
                  this.recordFailure(poolId, member.id, {
                    code: "rate_limited",
                    resetsAtMs: resets.length > 0 ? Math.min(...resets) : null,
                    message: "Rate limit reached",
                  });
                } else if (res.state === "authenticated") {
                  const prev = this.#repo.accountPoolHealth(poolId)[member.id];
                  if (
                    prev?.status === "invalid" ||
                    (prev?.status === "cooling_down" && res.account?.rateLimits?.ordinaryUsageAllowed === true)
                  ) {
                    this.recordSuccess(poolId, member.id);
                  }
                }
              }
            } catch {
              // ignore transient native probe errors
            }
          }
        }),
      );
      const live = this.#repo.accountPool(poolId);
      if (!live) throw new AccountPoolError(404, "not_found", "Account pool not found");
      if (signal?.aborted || (live.configRevision ?? live.updatedAt) !== (pool.configRevision ?? pool.updatedAt))
        return live;
      this.#onProbeComplete?.();
      if (probedProfile) {
        this.#repo.emitProfilesUpdated();
      } else if (probedNative) {
        this.#repo.emitAccountPoolsUpdated();
      }
      if (!stale) this.#lastProbeAt.set(poolId, { key, at: this.#now() });
      return live;
    })();

    this.#probeInFlight.set(poolId, { key, signal, promise: run });
    try {
      return await run;
    } finally {
      if (this.#probeInFlight.get(poolId)?.promise === run) this.#probeInFlight.delete(poolId);
    }
  }
}
