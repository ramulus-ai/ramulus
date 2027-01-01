import { isDeepStrictEqual } from "node:util";
import {
  type AccountPool,
  type AccountPoolMember,
  type AccountSummary,
  type AgentProfile,
  type ClaudeSubscriptionEvidence,
  type ClaudeSubscriptionWindow,
  type PoolModelCooldown,
  poolModelCooldowns,
  quotaHeadroom,
  quotaSubjectMatches,
  RateLimitNotice,
  sameLoginIdentity,
  type Turn,
  type TurnAccountAttempt,
} from "@ramulus/core";
import { accountIdentity, profileSubject } from "../application/agents/account-target.ts";
import type { AgentRuntimeStore } from "../application/ports.ts";
import type { Repo } from "../storage/repo.ts";

const weekly = {
  seven_day_opus: { id: "runtime-opus", family: "claude_opus", model: /^claude-opus-\d+(?:[-.]\d+)*$/ },
  seven_day_sonnet: { id: "runtime-sonnet", family: "claude_sonnet", model: /^claude-sonnet-\d+(?:[-.]\d+)*$/ },
} as const;
const week = 7 * 86_400_000;
type Denial = NonNullable<PoolModelCooldown["claude"]>;
type Reading = NonNullable<Denial["reading"]>;
export type ClaudeObservation = ClaudeSubscriptionEvidence & {
  attempt: TurnAccountAttempt;
  receivedAt: number;
  usedPercent: number | null;
};

/** Host-only metadata accompanies the in-process adapter event. A projected/legacy notice lacks proof. */
export function claudeObservation(turn: Turn, notice: unknown, now: number): ClaudeObservation | null {
  const parsed = RateLimitNotice.safeParse(notice);
  if (!parsed.success) return null;
  const { claudeSubscription: evidence, rateLimitStatus: status, rateLimitType, usedPercent } = parsed.data;
  const attempt = turn.accountAttempts?.at(-1);
  if (
    !evidence ||
    turn.executor !== "claude" ||
    evidence.window !== rateLimitType ||
    !weekly[evidence.window].model.test(evidence.model) ||
    turn.model !== evidence.model ||
    (turn.runtimeModel && turn.runtimeModel.model !== evidence.model) ||
    !attempt?.reference ||
    !attempt.revision ||
    attempt.submitted === false ||
    attempt.route !== "isolated_profile" ||
    attempt.billing !== "subscription" ||
    attempt.at < turn.startedAt ||
    evidence.observedAt < attempt.at ||
    evidence.observedAt > now ||
    evidence.resetsAt <= now ||
    evidence.resetsAt > evidence.observedAt + week
  )
    return null;
  if (status === "rejected" && attempt.poolId && attempt.memberId && !evidence.nativeTurnId)
    return { ...evidence, attempt, receivedAt: now, usedPercent: null };
  if (
    status !== "allowed" ||
    usedPercent == null ||
    usedPercent >= 100 ||
    !evidence.nativeTurnId ||
    evidence.nativeTurnId !== turn.nativeTurnId ||
    attempt.source !== "conversation" ||
    attempt.poolId ||
    attempt.memberId ||
    turn.poolRecovery ||
    turn.accountAttempts?.length !== 1 ||
    (turn.origin ?? "user") !== "user"
  )
    return null;
  return { ...evidence, attempt, receivedAt: now, usedPercent };
}

function subscription(account: AccountSummary | null | undefined, now: number): account is AccountSummary {
  return Boolean(
    account?.isActive &&
      account.stableIdentity &&
      account.id.trim() &&
      account.source === "isolated_profile" &&
      account.authKind === "subscription_oauth" &&
      (account.provider === "anthropic" || account.provider === "firstParty") &&
      !account.endpoint &&
      (account.status === "active" || account.status === "available") &&
      (account.expiresAt === null || account.expiresAt > now),
  );
}

function rejectedWindow(
  profile: AgentProfile,
  window: ClaudeSubscriptionWindow,
  rejectedAt: number,
  resetsAt: number,
  now: number,
) {
  const account = profile.lastAccountSummary;
  const limits = account?.rateLimits;
  if (
    profile.executor !== "claude" ||
    profile.loginUnconfirmed ||
    profile.importRecovery ||
    !profile.configRevision ||
    !subscription(account, now) ||
    !limits ||
    limits.stale ||
    limits.updatedAt > now ||
    !quotaSubjectMatches(limits, account) ||
    limits.ordinaryUsageAllowed === false ||
    limits.spendControlReached
  )
    return null;
  const { id, family } = weekly[window];
  const matches = limits.windows.filter((w) => w.id === id || w.modelFamily === family);
  const denied = matches[0];
  if (
    matches.length !== 1 ||
    !denied ||
    denied.id !== id ||
    denied.modelFamily !== family ||
    denied.usedPercent !== 100 ||
    denied.rejectedAt !== rejectedAt ||
    denied.resetsAt !== resetsAt ||
    denied.aside ||
    denied.notReadSince != null ||
    denied.modelIds ||
    denied.scope
  )
    return null;
  return denied;
}

/** Capture the exact dispatch and denial. A retry hint alone must never create a recoverable denial. */
export function claudeDenial(
  pool: AccountPool,
  member: AccountPoolMember,
  profile: AgentProfile | null,
  model: string | null,
  observation: ClaudeObservation,
  now: number,
): Denial | undefined {
  const { attempt, window, resetsAt, receivedAt } = observation;
  const identity = accountIdentity(profile?.lastAccountSummary);
  if (
    !identity ||
    !profile ||
    !pool.configRevision ||
    pool.executor !== "claude" ||
    !member.enabled ||
    member.target.kind !== "isolated_profile" ||
    member.target.profileId !== profile.id ||
    observation.usedPercent !== null ||
    model !== observation.model ||
    receivedAt > now ||
    attempt.poolId !== pool.id ||
    attempt.memberId !== member.id ||
    attempt.reference !== profile.id ||
    attempt.revision !== profile.configRevision ||
    attempt.subject !== profileSubject(profile) ||
    !rejectedWindow(profile, window, receivedAt, resetsAt, now)
  )
    return;
  return { window, resetsAt, rejectedAt: receivedAt, poolRevision: pool.configRevision, identity };
}

/** A later direct account rejection without a trustworthy reset invalidates the old linkage.
 * Do not change the pool assignment, clear its denial, or guess a new recovery time. */
export function invalidateClaudeReview(repo: AgentRuntimeStore, turn: Turn, now: number) {
  const attempt = turn.accountAttempts?.at(-1);
  if (
    attempt?.reason !== "rate_limited" ||
    attempt.poolId ||
    attempt.submitted === false ||
    attempt.route !== "isolated_profile" ||
    !attempt.reference ||
    attempt.billing !== "subscription"
  )
    return;
  const profile = repo.agentProfile?.(attempt.reference);
  const account = profile?.lastAccountSummary;
  const limits = account?.rateLimits;
  if (
    !profile ||
    !account ||
    !limits ||
    profile.configRevision !== attempt.revision ||
    profileSubject(profile) !== attempt.subject
  )
    return;
  const model = turn.runtimeModel?.model ?? turn.model;
  const scope = Object.values(weekly).find((item) => model && item.model.test(model));
  const windows = limits.windows.map((w) => {
    if (w.rejectedAt == null || (scope && scope.id !== w.id)) return w;
    const { rejectedAt: _previous, ...denied } = w;
    return denied;
  });
  if (windows.some((w, index) => w !== limits.windows[index])) {
    repo.saveAgentProfile?.({
      ...profile,
      updatedAt: Math.max(now, profile.updatedAt + 1),
      lastAccountSummary: { ...account, rateLimits: { ...limits, windows, updatedAt: now } },
    });
  }
}

/** A direct turn names a profile, never a pool. Refuse to guess which member it would authorize. */
function uniqueMember(repo: Repo, profileId: string) {
  const matches = repo
    .accountPools("claude")
    .flatMap((pool) =>
      pool.members
        .filter((member) => member.target.kind === "isolated_profile" && member.target.profileId === profileId)
        .map((member) => ({ pool, member })),
    );
  return matches.length === 1 && matches[0]?.member.enabled ? matches[0] : null;
}

function currentWindow(
  pool: AccountPool,
  profile: AgentProfile,
  entry: PoolModelCooldown,
  reading: Reading,
  now: number,
) {
  const denial = entry.claude;
  const health = pool.health?.[entry.memberId];
  if (
    !denial ||
    !entry.model ||
    !weekly[denial.window].model.test(entry.model) ||
    entry.revision !== profile.configRevision ||
    denial.identity !== accountIdentity(profile.lastAccountSummary) ||
    denial.poolRevision !== pool.configRevision ||
    (health && (health.status !== "healthy" || health.cooldownUntil != null)) ||
    reading.startedAt <=
      Math.max(
        denial.rejectedAt,
        denial.resetsAt,
        entry.updatedAt,
        entry.cooldownUntil,
        health?.lastRateLimitedAt ?? 0,
      ) ||
    reading.startedAt > reading.observedAt ||
    reading.observedAt > reading.completedAt ||
    reading.completedAt > now ||
    reading.resetsAt <= now ||
    reading.resetsAt > reading.observedAt + week
  )
    return null;
  return rejectedWindow(profile, denial.window, denial.rejectedAt, denial.resetsAt, now);
}

/** Called only after settlement. Persist evidence without changing dispatch eligibility. */
export function stageClaudeReading(repo: Repo, turn: Turn, observation: ClaudeObservation) {
  const { attempt, usedPercent, model, nativeTurnId, window, resetsAt } = observation;
  const finished = turn.accountAttempts?.[0];
  if (
    usedPercent === null ||
    !attempt.reference ||
    !finished ||
    turn.accountAttempts?.length !== 1 ||
    finished.outcome !== "completed" ||
    finished.submitted === false ||
    finished.at !== attempt.at ||
    finished.subject !== attempt.subject ||
    turn.status !== "completed" ||
    turn.nativeDispatched !== true ||
    turn.interruptionKind ||
    turn.nativeTurnId !== nativeTurnId ||
    turn.model !== model ||
    (turn.runtimeModel && turn.runtimeModel.model !== model) ||
    turn.endedAt === null ||
    observation.receivedAt > turn.endedAt
  )
    return;
  const profile = repo.agentProfile(attempt.reference);
  if (!profile || attempt.revision !== profile.configRevision || attempt.subject !== profileSubject(profile)) return;
  const target = uniqueMember(repo, profile.id);
  if (!target) return;
  const { pool, member } = target;
  const entries = poolModelCooldowns(pool, member.id, profile.configRevision).filter(
    (entry) => entry.model === model || entry.claude?.window === window,
  );
  const entry = entries[0];
  const reading = {
    startedAt: turn.startedAt,
    observedAt: observation.observedAt,
    completedAt: turn.endedAt,
    resetsAt,
    usedPercent,
  };
  if (
    entries.length !== 1 ||
    !entry?.claude ||
    entry.model !== model ||
    entry.claude.window !== window ||
    (entry.claude.reading && entry.claude.reading.startedAt >= turn.startedAt) ||
    !currentWindow(pool, profile, entry, reading, turn.endedAt)
  )
    return;
  const updated = { ...entry, claude: { ...entry.claude, reading } };
  repo.saveAccountPool({
    ...pool,
    modelCooldowns: poolModelCooldowns(pool).map((item) => (item === entry ? updated : item)),
  });
}

/** Consume one matching observation only after a fresh, targeted login check. */
export function reviewedClaudeReading(
  repo: Repo,
  pool: AccountPool,
  member: AccountPoolMember,
  expected: AccountSummary | null | undefined,
  login: AccountSummary | null,
  startedAt: number,
  now: number,
) {
  if (
    member.target.kind !== "isolated_profile" ||
    !subscription(login, now) ||
    login.rateLimits ||
    !expected ||
    !sameLoginIdentity(expected, login)
  )
    return null;
  const profile = repo.agentProfile(member.target.profileId);
  const account = profile?.lastAccountSummary;
  const limits = account?.rateLimits;
  if (
    !profile ||
    !account ||
    !limits ||
    !isDeepStrictEqual(account, expected) ||
    uniqueMember(repo, profile.id)?.member.id !== member.id
  )
    return null;
  const entries = poolModelCooldowns(pool, member.id);
  const pending = entries.filter((entry) => entry.claude?.reading && entry.claude.reading.resetsAt > now);
  const entry = pending[0];
  const reading = entry?.claude?.reading;
  if (
    pending.length !== 1 ||
    !entry ||
    !reading ||
    reading.completedAt > startedAt ||
    startedAt > now ||
    limits.updatedAt > reading.observedAt ||
    entries.some(
      (other) => other !== entry && (other.model === entry.model || other.claude?.window === entry.claude?.window),
    )
  )
    return null;
  const denied = currentWindow(pool, profile, entry, reading, now);
  if (!denied) return null;
  const windows = limits.windows.map((w) =>
    w === denied
      ? {
          id: w.id,
          label: w.label,
          modelFamily: w.modelFamily,
          usedPercent: reading.usedPercent,
          resetsAt: reading.resetsAt,
        }
      : w,
  );
  const rateLimits = { ...limits, windows, updatedAt: reading.observedAt };
  const quota = quotaHeadroom(rateLimits, now, entry.model);
  if (quota.expired || quota.exhausted || (quota.remaining ?? 0) <= 0) return null;
  return {
    profile: {
      ...profile,
      updatedAt: Math.max(now, profile.updatedAt + 1),
      lastAccountSummary: { ...login, rateLimits },
    },
    remaining: entries.filter((other) => other !== entry),
  };
}
