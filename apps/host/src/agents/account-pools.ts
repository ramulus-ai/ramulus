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
  type AccountSummary,
  accountPoolMemberTargetKey,
  isVerifiedMeteredCredential,
  type PoolModelCooldown,
  planAccountPool,
  poolModelCooldowns,
  previewAccountPool,
  type QuotaWindowMetadata,
  quotaHeadroom,
  quotaSubjectMatches,
  type RateLimitSummary,
  sameLoginIdentity,
} from "@ramulus/core";
import { hasSharedLoginProbe, poolExhaustion } from "../application/agents/account-target.ts";
import type { Executors } from "../application/agents/executors.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import { newId } from "../util/ids.ts";
import {
  type ClaudeObservation,
  claudeDenial,
  reviewedClaudeReading,
  stageClaudeReading,
} from "./claude-subscription.ts";
import type { ProfileService } from "./profiles.ts";
import { accountCommandEnv, currentProbeQuota, ProfileError } from "./profiles.ts";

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

// Family selectors for the quota matcher only. Discovery never sends a request
// to a model or sets the default model for a conversation.
const quotaFamilySelectors: Record<NonNullable<QuotaWindowMetadata["modelFamily"]>, string> = {
  spark: "spark",
  gemini: "gemini",
  claude_gpt: "gpt",
  claude_opus: "claude-opus",
  claude_sonnet: "claude-sonnet",
};

function quotaSelectors(limits: RateLimitSummary | null | undefined, cooldowns: readonly PoolModelCooldown[]) {
  const models = new Set<string>();
  const families = new Set<string>();
  for (const window of limits?.windows ?? []) {
    if (window.scope === "unknown") continue;
    if (window.modelIds) {
      for (const id of window.modelIds) models.add(id);
    } else if (window.modelFamily) families.add(quotaFamilySelectors[window.modelFamily]);
  }
  // Evaluate the rest of each family independently of every exact model.
  // A window or cooldown for the literal "spark" only limits that ID.
  const reserved = new Set(cooldowns.map((entry) => entry.model));
  for (const family of families) {
    let selector = family;
    for (let i = 1; models.has(selector) || reserved.has(selector); i++) selector = `${family}-${i}`;
    models.add(selector);
  }
  return models;
}

type Assignment = NonNullable<import("@ramulus/core").Turn["poolRecovery"]>;

function globalQuota(limits: RateLimitSummary | null | undefined) {
  if (!limits) return null;
  // Model-free probes must never promote an ordinary or specialized window
  // to a denial of every model. Ungrouped legacy windows apply to all models.
  return {
    ...limits,
    windows: limits.windows.filter(
      (window) =>
        !window.modelIds && !window.modelFamily && (window.scope === "global" || (!window.scope && !window.group)),
    ),
  };
}

export { accountPoolMemberTargetKey };

interface NativeQuotaProbe {
  current(): boolean;
  publish(account: AccountSummary, startedAt: number): boolean;
}

export type PoolSelectionResult =
  | {
      kind: "selected";
      pool: AccountPool;
      member: AccountPoolMember;
      targetKey: string;
      label: string;
      sticky: boolean;
      identity: string | null;
      revision: string | null;
    }
  | {
      kind: "exhausted";
      pool: AccountPool;
      earliestRecoveryAt: number | null;
      earliestMemberId: string | null;
      earliestMemberLabel: string | null;
      reasons: AccountExclusion[];
    };

export interface AccountPoolServiceDeps {
  repo: Repo;
  profiles: ProfileService;
  vault: SecretVault;
  executors?: Executors;
  beginNativeQuotaProbe?: (executor: string) => NativeQuotaProbe | undefined;
  now?: () => number;
}

export class AccountPoolService {
  readonly #repo: Repo;
  readonly #profiles: ProfileService;
  readonly #vault: SecretVault;
  readonly #executors: Executors | null;
  readonly #beginNativeQuotaProbe: AccountPoolServiceDeps["beginNativeQuotaProbe"];
  readonly #now: () => number;
  readonly #probeInFlight = new Map<string, { current: () => boolean; promise: Promise<boolean> }>();
  readonly #lastProbeAt = new Map<string, { key: string; at: number }>();

  constructor(deps: AccountPoolServiceDeps) {
    this.#repo = deps.repo;
    this.#profiles = deps.profiles;
    this.#vault = deps.vault;
    this.#executors = deps.executors ?? null;
    this.#beginNativeQuotaProbe = deps.beginNativeQuotaProbe;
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
    this.#validatePolicy(pool, undefined, input.previewModel);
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
    if (patch.members) this.#checkActiveLeases(existing, nextMembers);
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
    this.#validatePolicy(next, existing, patch.previewModel);
    return isDeepStrictEqual(existing, next)
      ? existing
      : { ...next, configRevision: newId("cfg"), updatedAt: this.#now() };
  }

  #checkActiveLeases(pool: AccountPool, members: AccountPoolMember[]) {
    const targets = new Map(members.map((m) => [m.id, accountPoolMemberTargetKey(m.target)]));
    const removed = new Set(
      pool.members.filter((m) => targets.get(m.id) !== accountPoolMemberTargetKey(m.target)).map((m) => m.id),
    );
    if (!removed.size) return;
    for (const agent of this.#repo.agents()) {
      const lease = agent.poolLease;
      if (lease?.poolId !== pool.id || !removed.has(lease.memberId)) continue;
      if (
        agent.accountTransfer ||
        !["idle", "done", "failed"].includes(agent.state) ||
        ["running", "unknown"].includes(this.#repo.latestTurn(agent.id)?.status ?? "")
      ) {
        throw new AccountPoolError(
          409,
          "account_referenced",
          "Resolve active conversations before removing or replacing their assigned pool members.",
        );
      }
    }
  }

  update(id: string, patch: AccountPoolUpdateInput): AccountPool {
    const existing = this.#repo.accountPool(id);
    if (!existing) throw new AccountPoolError(404, "not_found", "Account pool not found");
    const next = this.prepareUpdate(existing, patch);
    if (next === existing) return existing;
    const oldTargets = new Map(existing.members.map((m) => [m.id, accountPoolMemberTargetKey(m.target)]));
    const retained = poolModelCooldowns(existing).filter((entry) =>
      next.members.some(
        (member) =>
          member.id === entry.memberId && oldTargets.get(member.id) === accountPoolMemberTargetKey(member.target),
      ),
    );
    this.#repo.write(() => {
      for (const member of next.members) {
        if (existing.health?.[member.id] && oldTargets.get(member.id) !== accountPoolMemberTargetKey(member.target))
          this.#repo.clearAccountPoolMemberHealth(id, member.id);
      }
      const updated =
        retained.length || poolModelCooldowns(existing).length ? { ...next, modelCooldowns: retained } : next;
      this.#repo.saveAccountPool(updated);
    });
    this.#lastProbeAt.delete(id);
    return this.#repo.accountPool(id) ?? next;
  }

  #validatePolicy(pool: AccountPool, previous?: AccountPool, previewModel?: string): void {
    const plan = previewAccountPool(pool, this.#context(pool, { model: previewModel ?? null }));
    const policy = pool.policy;
    if (policy) {
      for (const entry of policy.paidFallbacks) {
        const previousApproval = previous?.policy?.paidFallbacks.find(
          (grant) => grant.credentialId === entry.credentialId && grant.revision === entry.revision,
        );
        const paidMember = (candidate: AccountPool | undefined) =>
          candidate?.members.find(
            (member) => member.target.kind === "host_credential" && member.target.credentialId === entry.credentialId,
          );
        if (
          !entry.revision ||
          Object.keys(entry).some((key) => key !== "credentialId" && key !== "revision") ||
          policy.paidFallbacks.filter((grant) => grant.credentialId === entry.credentialId).length !== 1 ||
          (previousApproval &&
            (!isDeepStrictEqual(previous?.policy?.scope, policy.scope) ||
              paidMember(previous)?.id !== paidMember(pool)?.id ||
              !isDeepStrictEqual(previousApproval, entry))) ||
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
      (pool.autoSwitchOnRateLimit && !previous?.autoSwitchOnRateLimit && !plan.canSwitchOnRateLimit) ||
      (pool.autoSwitchOnAuthFailure && !previous?.autoSwitchOnAuthFailure && !plan.canSwitchOnAuthFailure)
    ) {
      throw new AccountPoolError(
        400,
        "no_backup",
        "Automatic switching requires an authorized backup in the same organization.",
      );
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
    return planAccountPool(pool, this.#context(pool, options));
  }

  #context(pool: AccountPool, options: Parameters<AccountPoolService["plan"]>[1] = {}): AccountRoutingContext {
    const info = this.#executors?.info(pool.executor);
    const current = hasSharedLoginProbe(this.#repo, pool.executor, info)
      ? info?.auth?.accounts.filter((account) => account.isActive && account.source === "native_store")
      : undefined;
    const scope = pool.policy?.scope;
    return {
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
    };
  }

  // A model-free catalog check normally uses the ordinary route. If it is
  // exhausted, a verified subscription can still have a usable special window.
  // Check the same pool rules against a single snapshot, without metered keys.
  #discoveryMember(pool: AccountPool) {
    const context = this.#context(pool, { workspaceId: "" });
    for (const { target, enabled, id } of pool.members) {
      if (!enabled || target.kind === "host_credential") continue;
      const profile = target.kind === "isolated_profile" ? context.profile(target.profileId) : undefined;
      const native = target.kind === "native_default" ? context.native : undefined;
      const account = profile?.lastAccountSummary ?? native;
      const models = quotaSelectors(account?.rateLimits, poolModelCooldowns(pool, id, profile?.configRevision ?? null));
      for (const model of models) {
        // Keep the full pool for eligibility checks, but only consider the
        // login that supplied this scope. Other members cannot borrow it.
        const { selected } = planAccountPool(pool, {
          ...context,
          model,
          native,
          profile: (id) => (id === profile?.id ? profile : undefined),
          credential: () => null,
        });
        if (selected?.billing === "subscription" && (selected.remaining ?? 0) > 0) return selected;
      }
    }
    return undefined;
  }

  selectMember(
    poolId: string,
    opts: Parameters<AccountPoolService["plan"]>[1] = {},
    purpose: "dispatch" | "discovery" = "dispatch",
  ): PoolSelectionResult | null {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) return null;
    const plan = this.plan(pool, { ...opts, workspaceId: opts.workspaceId ?? "" });
    const { sticky, candidates } = plan;
    const selected = plan.selected ?? (purpose === "discovery" ? this.#discoveryMember(pool) : undefined);
    if (selected) {
      return {
        kind: "selected",
        pool,
        member: selected.member,
        targetKey: selected.targetKey,
        label: this.describeMember(selected.member),
        sticky,
        identity: selected.identity,
        revision: selected.revision,
      };
    }
    const unavailable = poolExhaustion(candidates);
    const recovery = pool.members.find((member) => member.id === unavailable.earliestMemberId);
    return {
      kind: "exhausted",
      pool,
      ...unavailable,
      earliestMemberLabel: recovery ? this.describeMember(recovery) : null,
    };
  }

  #matches(pool: AccountPool, member: AccountPoolMember, assignment: Assignment): boolean {
    return (
      pool.id === assignment.poolId &&
      (pool.configRevision ?? null) === assignment.poolRevision &&
      member.id === assignment.memberId &&
      (member.target.kind === "native_default" ? null : (this.#probeIdentity(pool.executor, member.target) ?? null)) ===
        assignment.memberRevision
    );
  }

  // Consume rotation at dispatch, never on previews, probes or completion. A
  // late success then cannot move a member forward or remove a newer denial.
  recordUse(assignment: Assignment, model?: string | null): boolean {
    const pool = this.get(assignment.poolId);
    const member = pool?.members.find((item) => item.id === assignment.memberId);
    if (!pool || !member || !this.#matches(pool, member, assignment)) return false;
    const previous = pool.health?.[member.id];
    if (previous && previous.status !== "healthy") return false;
    if (poolModelCooldowns(pool, member.id, assignment.memberRevision).some((entry) => entry.model === (model ?? null)))
      return false;
    const now = this.#now();
    const lastUsedAt = Math.max(now, ...Object.values(pool.health ?? {}).map((item) => (item.lastUsedAt ?? 0) + 1));
    this.#repo.write(() =>
      this.#repo.saveAccountPoolMemberHealth(
        {
          poolId: pool.id,
          memberId: member.id,
          status: "healthy",
          cooldownUntil: null,
          // Dispatch on another model cannot confirm a pending quota check.
          lastErrorCode: previous?.lastErrorCode === "probe_unconfirmed" ? "probe_unconfirmed" : null,
          lastErrorMessage: null,
          lastRateLimitedAt: previous?.lastRateLimitedAt ?? null,
          consecutiveFailures: 0,
          lastUsedAt,
          updatedAt: now,
        },
        { emit: pool.strategy === "round_robin" },
      ),
    );
    return true;
  }

  #replaceModelCooldowns(pool: AccountPool, memberId: string, entries: PoolModelCooldown[]) {
    // Other members may have completed independent probes since this one began.
    const live = this.get(pool.id);
    if (!live || isDeepStrictEqual(poolModelCooldowns(live, memberId), entries)) return;
    const updated = {
      ...live,
      modelCooldowns: [...poolModelCooldowns(live).filter((entry) => entry.memberId !== memberId), ...entries],
    };
    this.#repo.write(() => this.#repo.saveAccountPool(updated));
  }

  stageClaudeReading(turn: import("@ramulus/core").Turn, observation: ClaudeObservation) {
    this.#repo.write(() => stageClaudeReading(this.#repo, turn, observation));
  }

  recordFailure(
    poolId: string,
    memberId: string,
    info: {
      code: string;
      assignment?: Assignment;
      claude?: ClaudeObservation | null | undefined;
      model?: string | null | undefined;
      retryAfterSec?: number | null | undefined;
      resetsAtMs?: number | null | undefined;
      message?: string | null | undefined;
      now?: number | undefined;
    },
  ): AccountPoolMemberHealth | null {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) return null;
    const member = pool.members.find((m) => m.id === memberId);
    if (!member || (info.assignment && !this.#matches(pool, member, info.assignment))) return null;
    if (!["auth_required", "billing_required", "rate_limited"].includes(info.code)) return null;
    const now = info.now ?? this.#now();
    const prev = pool.health?.[memberId];
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;

    let modelCooldowns: PoolModelCooldown[] | undefined;
    let status: AccountPoolMemberHealth["status"] = "cooling_down";
    let cooldownUntil: number | null = null;

    if (info.code === "auth_required") {
      status = "invalid";
      cooldownUntil = null;
    } else {
      const account =
        member.target.kind === "isolated_profile"
          ? this.#repo.agentProfile(member.target.profileId)?.lastAccountSummary
          : member.target.kind === "native_default"
            ? this.#context(pool).native
            : null;
      const limits =
        account?.rateLimits && quotaSubjectMatches(account.rateLimits, account) ? account.rateLimits : null;
      const global = globalQuota(limits);
      const scoped =
        info.code === "rate_limited" &&
        info.model !== undefined &&
        (info.model != null || limits?.windows.some((window) => window.scope === "ordinary")) &&
        account?.status !== "rate_limited" &&
        !quotaHeadroom(global, now).exhausted;
      const identity =
        member.target.kind === "native_default" ? null : this.#probeIdentity(pool.executor, member.target);
      const revision = typeof identity === "string" ? identity : null;
      const current = poolModelCooldowns(pool, memberId, revision);
      const model = info.model ?? null;
      const previous = scoped ? current.find((entry) => entry.model === model) : prev;
      const until = Math.max(
        previous?.cooldownUntil ?? 0,
        quotaHeadroom(scoped ? limits : global, now, model).resetAt ?? 0,
        info.resetsAtMs ?? 0,
        now + (info.retryAfterSec ?? 0) * 1000,
      );
      const backoff = BACKOFF_COOLDOWN_MS[consecutiveFailures - 1] ?? 3_600_000;
      cooldownUntil = Number.isSafeInteger(Math.trunc(until)) && until > now ? Math.trunc(until) : now + backoff;
      if (scoped) {
        const claude =
          info.claude && info.assignment && member.target.kind === "isolated_profile"
            ? claudeDenial(pool, member, this.#repo.agentProfile(member.target.profileId), model, info.claude, now)
            : undefined;
        modelCooldowns = [
          ...current.filter((entry) => entry.model !== model),
          { memberId, model, revision, cooldownUntil, updatedAt: now, ...(claude ? { claude } : {}) },
        ];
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
      lastUsedAt: prev?.lastUsedAt ?? null,
      updatedAt: now,
    };
    if (modelCooldowns) this.#replaceModelCooldowns(pool, memberId, modelCooldowns);
    else this.#repo.write(() => this.#repo.saveAccountPoolMemberHealth(next, { emit: true }));
    return next;
  }

  recordSuccess(poolId: string, memberId: string, now = this.#now()): void {
    const pool = this.#repo.accountPool(poolId);
    if (!pool || !pool.members.some((m) => m.id === memberId)) return;
    const prev = pool.health?.[memberId];
    const wasUnhealthy = Boolean(
      prev && (prev.status !== "healthy" || prev.consecutiveFailures > 0 || prev.lastErrorCode),
    );
    const next: AccountPoolMemberHealth = {
      poolId,
      memberId,
      status: "healthy",
      cooldownUntil: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastRateLimitedAt: prev?.lastRateLimitedAt ?? null,
      consecutiveFailures: 0,
      lastUsedAt: prev?.lastUsedAt ?? null,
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
    const health = pool.health?.[memberId];
    if (
      health?.lastErrorCode === "probe_unconfirmed" ||
      (health?.status === "cooling_down" && (health.cooldownUntil ?? 0) <= this.#now())
    )
      throw new AccountPoolError(409, "recheck_required", "Check this account again before using it.");
    if (health?.status !== "cooling_down") return pool;
    // A manual reset ends the wait, but supplies no evidence of access. Preserve
    // the denial and rotation position until a fresh member check succeeds.
    this.#repo.write(() =>
      this.#repo.saveAccountPoolMemberHealth(
        { ...health, cooldownUntil: null, lastErrorCode: "recheck_pending", updatedAt: this.#now() },
        { emit: true },
      ),
    );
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

  #applyProbe(
    pool: AccountPool,
    member: AccountPoolMember,
    state: string,
    account: AccountSummary | null,
    startedAt: number,
    expected: AccountSummary | null | undefined,
    nativeProbe?: NativeQuotaProbe,
  ) {
    if (state === "unauthenticated") {
      this.recordFailure(pool.id, member.id, { code: "auth_required" });
      return true;
    }
    const now = this.#now();
    const limits = account?.rateLimits;
    const previous = pool.health?.[member.id];
    const scoped = poolModelCooldowns(pool, member.id);
    if (
      state !== "authenticated" ||
      !account?.stableIdentity ||
      !account.isActive ||
      !account.id.trim() ||
      !account.provider.trim() ||
      account.status === "invalid" ||
      account.status === "expired" ||
      (account.expiresAt !== null && account.expiresAt <= now) ||
      (expected?.stableIdentity && !sameLoginIdentity(expected, account)) ||
      (member.target.kind === "native_default" && account.source !== "native_store") ||
      (limits && !quotaSubjectMatches(limits, account))
    ) {
      return this.#unconfirmedProbe(pool, member.id);
    }
    if (
      limits &&
      (!currentProbeQuota(limits, expected, startedAt, now) ||
        ((previous?.status === "cooling_down" || scoped.length > 0) && limits.updatedAt < (previous?.updatedAt ?? 0)) ||
        (nativeProbe && !nativeProbe.publish(account, startedAt)))
    ) {
      return this.#unconfirmedQuota(pool, member);
    }
    if (!limits && (expected?.rateLimits || scoped.length)) return this.#unconfirmedQuota(pool, member);
    const global = quotaHeadroom(globalQuota(limits), now);
    if (account.status === "rate_limited" || global.exhausted) {
      this.recordFailure(pool.id, member.id, {
        code: "rate_limited",
        resetsAtMs: global.resetAt,
      });
      return true;
    }
    // A fresh Codex account/rateLimits/read can carry only percentage
    // windows. Use the same applicability and freshness rules as allocation.
    const available = (model?: string | null) => {
      if (!limits || limits.updatedAt < startedAt) return false;
      const headroom = quotaHeadroom(limits, now, model);
      if (headroom.expired || headroom.exhausted) return false;
      if (model !== undefined && headroom.remaining === null) return false;
      return (
        (limits.ordinaryUsageAllowed === true && (!limits.windows.length || headroom.remaining !== null)) ||
        (pool.executor === "codex" && (headroom.remaining ?? 0) > 0)
      );
    };
    const remaining = scoped.filter((entry) => entry.cooldownUntil > startedAt || !available(entry.model));
    if (remaining.length !== scoped.length) this.#replaceModelCooldowns(pool, member.id, remaining);
    if (previous?.status === "invalid") {
      this.recordSuccess(pool.id, member.id);
    } else if (previous?.status === "cooling_down") {
      const confirmedScope = previous.cooldownUntil === null && remaining.length < scoped.length;
      const ordinary = quotaHeadroom(limits ?? null, now);
      // A fresh multi-window reading can replace a past global denial with
      // ordinary-only exhaustion. Dispatch still checks each model's windows.
      const confirmedWindows =
        pool.executor === "codex" &&
        ordinary.remaining === 0 &&
        [...quotaSelectors(limits, remaining)].some(
          (model) => !remaining.some((entry) => entry.model === model) && available(model),
        );
      if (
        (!confirmedScope && !confirmedWindows && !available()) ||
        (limits?.updatedAt ?? 0) <= (previous.lastRateLimitedAt ?? 0)
      )
        return this.#unconfirmedProbe(pool, member.id);
      if ((previous.cooldownUntil ?? 0) > startedAt) {
        // An early positive read cannot shorten the provider's deadline or
        // justify a metered fallback while the two observations disagree.
        this.#holdForRecheck(pool, member.id, "recheck_pending");
        return true;
      }
      this.recordSuccess(pool.id, member.id);
    } else if (previous?.lastErrorCode === "probe_unconfirmed" && scoped.length && !remaining.length) {
      this.recordSuccess(pool.id, member.id);
    } else if (!previous && (available() || remaining.length < scoped.length)) {
      this.recordSuccess(pool.id, member.id);
    }
    return true;
  }

  #unconfirmedProbe(pool: AccountPool, memberId: string) {
    this.#holdForRecheck(pool, memberId, "probe_unconfirmed");
    return false;
  }

  #unconfirmedQuota(pool: AccountPool, member: AccountPoolMember) {
    const { id, target } = member;
    const previous = pool.health?.[id];
    const profile = target.kind === "isolated_profile" ? this.#repo.agentProfile(target.profileId) : null;
    const account = target.kind === "native_default" ? this.#context(pool).native : profile?.lastAccountSummary;
    // A failed model recheck is not evidence against the other windows. Keep
    // the denial and the paid hold, without promoting it to a global cooldown.
    const scopedOnly = Boolean(
      (!previous || previous.status === "healthy") &&
        poolModelCooldowns(pool, id, profile?.configRevision ?? null).length &&
        !profile?.loginUnconfirmed &&
        account?.isActive &&
        account.stableIdentity &&
        account.authKind === "subscription_oauth" &&
        (account.status === "active" || account.status === "available") &&
        (account.expiresAt === null || account.expiresAt > this.#now()) &&
        (!account.rateLimits || quotaSubjectMatches(account.rateLimits, account)) &&
        !quotaHeadroom(globalQuota(account.rateLimits), this.#now()).exhausted,
    );
    this.#holdForRecheck(pool, id, "probe_unconfirmed", scopedOnly);
    return false;
  }

  #holdForRecheck(
    pool: AccountPool,
    memberId: string,
    reason: "probe_unconfirmed" | "recheck_pending",
    scopedOnly = false,
  ) {
    const previous = pool.health?.[memberId];
    // The last known balance remains available for display. Its previous
    // exhaustion must not turn a failed subscription read into paid consent.
    this.#repo.write(() =>
      this.#repo.saveAccountPoolMemberHealth(
        {
          poolId: pool.id,
          memberId,
          status: scopedOnly ? "healthy" : previous?.status === "invalid" ? "invalid" : "cooling_down",
          cooldownUntil: previous?.cooldownUntil ?? null,
          lastErrorCode: reason,
          lastErrorMessage: null,
          lastRateLimitedAt: previous?.lastRateLimitedAt ?? null,
          consecutiveFailures: previous?.consecutiveFailures ?? 0,
          lastUsedAt: previous?.lastUsedAt ?? null,
          updatedAt: this.#now(),
        },
        { emit: true },
      ),
    );
  }

  async #probeMember(
    pool: AccountPool,
    member: AccountPoolMember,
    signal?: AbortSignal,
    force = false,
    reviewClaude = false,
  ): Promise<boolean> {
    const { id, target } = member;
    const startedAt = this.#now();
    const identity = this.#probeIdentity(pool.executor, target);
    const health = pool.health?.[id];
    const scoped = poolModelCooldowns(pool, id);
    const due =
      (health?.status === "cooling_down" && (health.cooldownUntil ?? 0) <= startedAt) ||
      scoped.some((entry) => entry.cooldownUntil <= startedAt);
    const key = JSON.stringify([
      pool.id,
      pool.configRevision ?? pool.updatedAt,
      id,
      identity,
      health,
      scoped,
      due,
      reviewClaude,
    ]);
    const existing = this.#probeInFlight.get(key);
    if (existing?.current()) return existing.promise;

    let nativeProbe: NativeQuotaProbe | undefined;
    const auth = target.kind === "native_default" ? this.#executors?.info(pool.executor)?.auth : undefined;
    // A late probe cannot clear a newer denial, including one on a replacement
    // account that reused the same member ID.
    const current = () => {
      const live = this.get(pool.id);
      return (
        !signal?.aborted &&
        live !== null &&
        (live.configRevision ?? live.updatedAt) === (pool.configRevision ?? pool.updatedAt) &&
        this.#probeIdentity(pool.executor, target) === identity &&
        (target.kind !== "native_default" || this.#executors?.info(pool.executor)?.auth === auth) &&
        nativeProbe?.current() !== false &&
        isDeepStrictEqual(poolModelCooldowns(live, id), scoped) &&
        isDeepStrictEqual(live.health?.[id], health)
      );
    };
    const run = (async () => {
      if (target.kind === "host_credential") {
        const res = await this.#vault.verify(target.credentialId, signal);
        if (!current()) return false;
        if (!res.ok && res.status === "invalid") this.recordFailure(pool.id, id, { code: "auth_required" });
        else if (res.ok && health?.status === "invalid") {
          const credential = this.#repo.vaultCredential(target.credentialId);
          if (
            !credential ||
            !isVerifiedMeteredCredential(credential) ||
            res.checkedAt < startedAt ||
            credential.lastVerifiedAt !== res.checkedAt
          )
            return false;
          this.recordSuccess(pool.id, id);
        } else if (health?.status === "cooling_down") {
          // A readable model list proves neither quota nor permission to spend.
          return this.#unconfirmedProbe(pool, id);
        }
        return res.ok;
      }
      if (target.kind === "isolated_profile") {
        const expected = this.#repo.agentProfile(target.profileId)?.lastAccountSummary;
        const options = {
          // A login change retires this pool revision before the batch can publish its profile updates.
          emit: "login_changes" as const,
          force: force || due,
          stillCurrent: current,
          quotaStartedAt: startedAt,
        };
        const res = await this.#profiles.probe(target.profileId, signal, options);
        if (!current()) return false;
        const latest = this.#repo.agentProfile(target.profileId)?.lastAccountSummary;
        if (!isDeepStrictEqual(latest, expected) && !isDeepStrictEqual(latest, res.account)) return false;
        // A Claude login can confirm ownership of an earlier native reading. It cannot measure quota.
        if (
          pool.executor === "claude" &&
          scoped.some((entry) => entry.revision === identity) &&
          res.state !== "unauthenticated"
        ) {
          const reviewed =
            reviewClaude &&
            res.state === "authenticated" &&
            reviewedClaudeReading(this.#repo, pool, member, expected, res.account, startedAt, this.#now());
          if (!reviewed) return this.#unconfirmedQuota(pool, member);
          this.#repo.write(() => {
            this.#repo.saveAgentProfile(reviewed.profile, { emit: false });
            this.#replaceModelCooldowns(pool, id, reviewed.remaining);
            if (!reviewed.remaining.length && health?.lastErrorCode === "probe_unconfirmed")
              this.recordSuccess(pool.id, id);
          });
          return true;
        }
        return this.#applyProbe(pool, member, res.state, res.account, startedAt, expected);
      }
      const adapter = this.#executors?.adapter(pool.executor);
      if (!this.#executors || !adapter?.auth?.probeProfile) return this.#unconfirmedProbe(pool, id);
      const expected = this.#context(pool).native;
      nativeProbe = this.#beginNativeQuotaProbe?.(pool.executor);
      if (expected && this.#beginNativeQuotaProbe && !nativeProbe) return this.#unconfirmedProbe(pool, id);
      const binding = this.#repo.executorBindings(pool.executor).find((row) => row.scope.kind === "executor_default");
      const runtimeEnv = accountCommandEnv(this.#repo, pool.executor, {
        ...this.#executors.runtimeEnv(),
        ...binding?.envOverrides,
      });
      const res = await adapter.auth.probeProfile(runtimeEnv, undefined, signal);
      if (!current()) return false;
      return this.#applyProbe(pool, member, res.state, res.account, startedAt, expected, nativeProbe);
    })().catch((error) => {
      if (!current() || (error instanceof ProfileError && error.code === "quota_changed")) return false;
      return error instanceof ProfileError || target.kind === "host_credential"
        ? this.#unconfirmedProbe(pool, id)
        : this.#unconfirmedQuota(pool, member);
    });
    this.#probeInFlight.set(key, { current, promise: run });
    try {
      return await run;
    } finally {
      if (this.#probeInFlight.get(key)?.promise === run) this.#probeInFlight.delete(key);
    }
  }

  async probeAll(
    poolId: string,
    signal?: AbortSignal,
    opts: { force?: boolean; memberId?: string | undefined; expectedRevision?: string | undefined } = {},
  ): Promise<AccountPool> {
    const pool = this.get(poolId);
    if (!pool) throw new AccountPoolError(404, "not_found", "Account pool not found");
    if (
      (opts.memberId !== undefined && !opts.expectedRevision) ||
      (opts.expectedRevision !== undefined && opts.expectedRevision !== pool.configRevision)
    )
      throw new AccountPoolError(409, "pool_changed", "Review the current pool before checking this account.");
    const members = pool.members.filter(
      (member) => member.enabled && (opts.memberId === undefined || member.id === opts.memberId),
    );
    if (opts.memberId !== undefined && !members.length)
      throw new AccountPoolError(404, "member_not_found", "Account pool member not found");
    signal?.throwIfAborted();
    const key = JSON.stringify([
      pool.configRevision ?? pool.updatedAt,
      members.map((member) => {
        const health = pool.health?.[member.id];
        const scoped = poolModelCooldowns(pool, member.id);
        return [
          this.#probeIdentity(pool.executor, member.target),
          health,
          (health?.cooldownUntil ?? 0) <= this.#now(),
          scoped,
          scoped.some((entry) => entry.cooldownUntil <= this.#now()),
        ];
      }),
    ]);
    const last = this.#lastProbeAt.get(poolId);
    if (!opts.force && opts.memberId === undefined && last?.key === key && this.#now() - last.at < PROBE_POOL_TTL_MS)
      return pool;
    // Batch ordinary profile updates. A superseded probe performed no write
    // and must not echo a concurrent Usage event.
    const profiles = members.flatMap(({ target }) =>
      target.kind === "isolated_profile"
        ? [{ id: target.profileId, updatedAt: this.#repo.agentProfile(target.profileId)?.updatedAt }]
        : [],
    );
    const results = await Promise.all(
      members.map((member) =>
        this.#probeMember(
          pool,
          member,
          signal,
          opts.memberId !== undefined || opts.force,
          pool.executor === "claude" && opts.memberId === member.id && opts.expectedRevision !== undefined,
        ),
      ),
    );
    const live = this.get(poolId);
    if (!live) throw new AccountPoolError(404, "not_found", "Account pool not found");
    if (signal?.aborted || (live.configRevision ?? live.updatedAt) !== (pool.configRevision ?? pool.updatedAt))
      return live;
    if (profiles.some(({ id, updatedAt }) => this.#repo.agentProfile(id)?.updatedAt !== updatedAt))
      this.#repo.emitProfilesUpdated();
    if (
      members.some(
        ({ id, target }) =>
          target.kind === "native_default" && !pool.health?.[id] && live.health?.[id]?.status === "healthy",
      )
    )
      this.#repo.emitAccountPoolsUpdated();
    if (opts.memberId === undefined && results.every(Boolean)) this.#lastProbeAt.set(poolId, { key, at: this.#now() });
    return live;
  }
}
