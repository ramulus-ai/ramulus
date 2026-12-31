import { createHash } from "node:crypto";
import {
  type AccountCandidate,
  type AccountPool,
  type AccountSummary,
  type Agent,
  type AgentProfile,
  accountPoolMemberTargetKey,
  accountQuotaDenied,
  type ExecutorBinding,
  type ExecutorBindingTarget,
  type ExecutorInfo,
  type HostCredential,
  isVerifiedMeteredCredential,
  orderedExecutorBindings,
  paidFallbackExclusion,
  planAccountPool,
  probesSharedLogin,
  verifiedNativePin,
} from "@ramulus/core";
import { hostText } from "../../i18n.ts";
import { CommandError } from "../command-error.ts";
import type { AgentRuntimeStore, CommandStore } from "../ports.ts";
import { accountReadback, probesNativeAccount } from "./account-change.ts";
import { findEffectiveBinding } from "./library-account.ts";
import type { AgentRuntime } from "./runtime.ts";

export function accountHash(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

export function accountIdentity(account: AccountSummary | null | undefined) {
  return account?.id?.trim() && account.provider?.trim() && account.stableIdentity
    ? accountHash([account.provider, account.id, account.workspaceAccountId, account.organizationId])
    : null;
}

/** Keep older unclassified native subjects comparable on their original
 * executor. Only a positively verified account may serve as handoff proof. */
export function sharedSubjectIdentity(account: AccountSummary | null | undefined) {
  return account?.stableIdentity === undefined && account?.id
    ? accountHash([account.provider, account.id, account.workspaceAccountId, account.organizationId])
    : accountIdentity(account);
}

/** The executor catalog follows the executor default, even when a narrower rule selects the shared CLI. */
export function hasSharedLoginProbe(
  repo: Pick<CommandStore, "executorBindings" | "accountPool">,
  executor: string,
  info: ExecutorInfo | null | undefined,
) {
  const binding = repo.executorBindings(executor).find((item) => item.scope.kind === "executor_default");
  return (
    !info?.auth?.accounts.some((item) => item.source === "isolated_profile") &&
    probesSharedLogin(binding?.target, (id) => repo.accountPool(id))
  );
}

export function sharedLoginConflict(info: ExecutorInfo | null | undefined, now: number) {
  const auth = info?.auth;
  if (!auth) return false;
  const accounts = auth.accounts.filter((item) => item.source === "native_store");
  if (!accounts.length) return false;
  const active = accounts.filter((item) => item.isActive);
  const account = active[0];
  return (
    active.length !== 1 ||
    !account ||
    auth.state === "unauthenticated" ||
    (auth.activeAccountId !== null && auth.activeAccountId !== account.id) ||
    account.status === "expired" ||
    account.status === "invalid" ||
    (account.expiresAt != null && account.expiresAt <= now)
  );
}

/** A launch-only binding can inherit authentication all the way to the shared login. */
export function accountSource(
  override: ExecutorBindingTarget | null | undefined,
  binding: (ExecutorBinding & { inheritAuth?: boolean | undefined }) | null,
) {
  return override ? "conversation" : binding?.inheritAuth ? "native" : (binding?.scope.kind ?? "native");
}

type NativePin = Extract<ExecutorBindingTarget, { kind: "native_account" }>;

/** Older clients may constrain the shared login by ID alone. This cannot select another account. */
export function matchesSharedReference(
  repo: Pick<CommandStore, "executorBindings" | "workspace">,
  info: ExecutorInfo | null | undefined,
  executor: Agent["executor"],
  workspaceId: string,
  target: NativePin,
) {
  if (
    target.provider ||
    target.workspaceAccountId ||
    target.organizationId ||
    !info?.auth ||
    info.readiness.catalogFallback ||
    info.readiness.probeFailure ||
    !probesNativeAccount(repo, executor)
  )
    return false;
  // A narrower launch override can redirect a login inherited from a parent.
  const binding = orderedExecutorBindings(
    repo.executorBindings(executor),
    executor,
    workspaceId,
    workspaceId ? repo.workspace(workspaceId)?.projectId : null,
  ).find((row) => row !== undefined);
  if (
    binding &&
    binding.scope.kind !== "executor_default" &&
    (binding.customBinary || Object.keys(binding.envOverrides).length)
  )
    return false;
  const matches = info.auth.accounts.filter((item) => item.id === target.accountId);
  return (
    matches.length === 1 &&
    matches[0]?.source === "native_store" &&
    matches[0].stableIdentity !== false &&
    accountReadback("switch", target, info.auth) === "observed"
  );
}

export function nativePinKey(pin: NativePin) {
  return `native:${JSON.stringify([pin.provider, pin.accountId, pin.workspaceAccountId, pin.organizationId])}`;
}

export function nativePinSubject(executor: string, account: AccountSummary) {
  const key = nativePinKey({
    kind: "native_account",
    provider: account.provider,
    accountId: account.id,
    organizationId: account.organizationId ?? null,
    workspaceAccountId: account.workspaceAccountId ?? null,
  });
  return accountHash([executor, key, null, null]);
}

export function profileReady(profile: AgentProfile | null | undefined, executor: string, now: number) {
  const account = profile?.lastAccountSummary;
  return Boolean(
    profile &&
      profile.executor === executor &&
      !profile.loginUnconfirmed &&
      profile.configRevision &&
      account?.stableIdentity &&
      account.id.trim() &&
      account.provider.trim() &&
      (account.status === "active" || account.status === "available") &&
      (account.expiresAt == null || account.expiresAt > now),
  );
}

type ConcreteTarget = Exclude<ExecutorBindingTarget, { kind: "account_pool" }>;
type AccountStore = Pick<
  CommandStore,
  "workspace" | "executorBindings" | "agentProfile" | "vaultCredential" | "accountPool"
>;
type Selection = Pick<Agent, "workspaceId" | "executor" | "model" | "authBindingOverride" | "poolLease">;

/** A binding-only edit in older clients could drop the current lease but retain the last delivery. */
export function conversationLease(agent: Agent, poolId: string) {
  if (agent.poolLease || agent.accountTransfer || agent.pendingExecutorSwitch) return agent.poolLease;
  const history = agent.accountHistory;
  return history?.executor === agent.executor && history.lease?.poolId === poolId ? history.lease : null;
}

export function poolLeaseReview(
  repo: Pick<AgentRuntimeStore, "vaultCredential">,
  pool: AccountPool | null,
  lease: Agent["poolLease"],
  scope: { workspaceId: string; projectId?: string | undefined },
) {
  if (!lease) return null;
  const member = pool?.members.find((item) => item.id === lease.memberId);
  if (!pool || pool.id !== lease.poolId || !member || lease.targetKey !== accountPoolMemberTargetKey(member.target))
    return {
      reason: "changed",
      message: hostText(
        "The account assigned to this conversation changed. Review the pool before sending.",
        "此对话分配的账号已变更。请核对账号池后再发送。",
      ),
    };
  if (!member.enabled)
    return {
      reason: "disabled",
      message: hostText(
        "The account assigned to this conversation was disabled. Review the pool before sending.",
        "此对话分配的账号已停用。请核对账号池后再发送。",
      ),
    };
  if (member.target.kind !== "host_credential") return null;
  // Rotation can leave the lease and its approval in agreement about an obsolete revision.
  const credential = repo.vaultCredential?.(member.target.credentialId);
  const reason =
    credential && lease.revision === credential.configRevision && isVerifiedMeteredCredential(credential)
      ? paidFallbackExclusion(pool.policy, credential.id, credential.configRevision ?? null, scope)
      : "paid_consent";
  if (!reason) return null;
  return {
    reason,
    message: hostText(
      "Review the account pool's billing approval and scope before sending.",
      "请核对账号池的费用许可与适用范围后再发送。",
    ),
  };
}

/** Return only pool-local references and known retry times to the caller. */
export function poolExhaustion(candidates: AccountCandidate[]) {
  const first = candidates
    .filter((candidate) => candidate.member.enabled && candidate.resetAt !== null)
    .sort((left, right) => (left.resetAt ?? 0) - (right.resetAt ?? 0))[0];
  return {
    earliestRecoveryAt: first?.resetAt ?? null,
    earliestMemberId: first?.member.id ?? null,
    reasons: [...new Set(candidates.flatMap((candidate) => (candidate.excluded ? [candidate.excluded] : [])))],
  };
}

/** Before a new Agent exists use the pure planner. At claim the runtime also knows concurrent lease counts. */
export function previewTarget(
  repo: AccountStore,
  info: ExecutorInfo,
  selection: Selection,
  now: number,
  claim?: { runtime: Pick<AgentRuntime, "previewPoolMember">; agent: Agent },
) {
  const { executor, workspaceId, model, poolLease } = selection;
  const workspace = repo.workspace(workspaceId);
  if (!workspace || workspace.archived || workspace.unavailable)
    throw new CommandError("workspace_unavailable", "The destination workspace is unavailable.");
  if (!["ready", "partial", "needs-login"].includes(info.readiness.status))
    throw new CommandError("executor_not_ready", "The selected executor is unavailable.");
  const binding = findEffectiveBinding(repo, workspaceId, executor);
  const sharedProbe = hasSharedLoginProbe(repo, executor, info);
  const active = sharedProbe
    ? info.auth?.accounts.filter((account) => account.source === "native_store" && account.isActive)
    : undefined;
  const shared = active?.length === 1 ? active[0] : null;
  const target = selection.authBindingOverride ?? binding?.target ?? { kind: "native_default" as const };
  let concrete: ConcreteTarget;
  let memberId: string | null = null;
  let memberTargetKey: string | null = null;
  let poolRevision: string | null = null;
  if (target.kind === "account_pool") {
    const pool = repo.accountPool(target.poolId);
    if (!pool || pool.executor !== executor) throw new CommandError("account_changed", "Account pool unavailable.");
    poolRevision = pool.configRevision ?? null;
    const plan = claim
      ? null
      : planAccountPool(pool, {
          workspaceId,
          projectId: workspace.projectId,
          model,
          currentLease: poolLease,
          now,
          native: shared,
          profile: (id) => repo.agentProfile(id),
          credential: (id) => repo.vaultCredential(id),
        });
    const live = claim?.runtime.previewPoolMember(claim.agent, pool.id);
    const selected = live?.kind === "selected" ? live : plan?.selected;
    if (!selected) {
      const unavailable = live?.kind === "exhausted" ? live : plan ? poolExhaustion(plan.candidates) : null;
      const at = unavailable?.earliestRecoveryAt;
      const member = unavailable?.earliestMemberId;
      const detail: Record<string, string> =
        at != null && member ? { earliestRecoveryAt: String(at), earliestMemberId: member } : {};
      const reason = unavailable?.reasons.includes("exhausted")
        ? hostText("Account pool quota exhausted.", "账号池额度已耗尽。")
        : hostText("No eligible account in the selected pool.", "所选账号池没有符合条件的账号。");
      const advice =
        at != null && member
          ? hostText(
              ` Earliest quota recheck around ${new Date(at).toLocaleString("en-US")}.`,
              ` 最早可在 ${new Date(at).toLocaleString("zh-CN")} 左右复查额度。`,
            )
          : hostText(" Review the account pool.", " 请检查账号池。");
      throw new CommandError("executor_not_ready", reason + advice, {
        poolId: pool.id,
        reasons: unavailable?.reasons.join(",") ?? "",
        ...detail,
      });
    }
    memberId = selected.member.id;
    memberTargetKey = selected.targetKey;
    concrete = selected.member.target;
  } else {
    concrete = target;
  }
  const profile = concrete.kind === "isolated_profile" ? repo.agentProfile(concrete.profileId) : null;
  const credential = concrete.kind === "host_credential" ? repo.vaultCredential(concrete.credentialId) : null;
  const override = selection.authBindingOverride;
  const revision = profile?.configRevision ?? credential?.configRevision ?? null;
  if (
    override &&
    "expectedRevision" in override &&
    override.expectedRevision !== undefined &&
    override.expectedRevision !== (override.kind === "account_pool" ? poolRevision : revision)
  )
    throw new CommandError("account_changed", "The selected account changed. Review it before sending.");
  if ((concrete.kind === "native_default" || concrete.kind === "native_account") && !sharedProbe)
    throw new CommandError(
      "account_changed",
      hostText(
        "The executor checked a different login. Select a verified account or restore the shared login and check again.",
        "执行器检查的是另一个登录位置。请选择已确认的账号，或恢复共享登录后重新检查。",
      ),
    );
  if (concrete.kind === "native_default" && sharedLoginConflict(info, now))
    throw new CommandError("account_changed", "Check the shared login before sending.");
  const isolatedReady = profileReady(profile, executor, now);
  if (concrete.kind === "isolated_profile" && !isolatedReady)
    throw new CommandError("account_changed", "The isolated account is unavailable. Check its login.");
  if (
    concrete.kind === "host_credential" &&
    (!credential || credential.kind === "mcp_secret" || credential.verifyStatus === "invalid")
  )
    throw new CommandError("account_changed", "The selected credential is unavailable.");
  const pinned = concrete.kind === "native_account" ? verifiedNativePin(info, concrete, now) : null;
  if (
    concrete.kind === "native_account" &&
    !pinned &&
    !matchesSharedReference(repo, info, executor, workspaceId, concrete)
  )
    throw new CommandError(
      "account_changed",
      hostText(
        "Cannot verify the selected native account. Review the login before sending.",
        "无法核实所选原生账号。请核对登录后再发送。",
      ),
    );
  const selectedAccount =
    concrete.kind === "native_default"
      ? shared
      : concrete.kind === "native_account"
        ? (pinned ?? shared)
        : profile?.lastAccountSummary;
  if (target.kind !== "account_pool" && accountQuotaDenied(selectedAccount, model, now))
    throw new CommandError(
      "executor_not_ready",
      hostText("Check the selected account's usage limits.", "请检查所选账号的用量限制。"),
    );
  const independent =
    isolatedReady || Boolean(pinned) || Boolean(credential && isVerifiedMeteredCredential(credential));
  if (info.readiness.status === "needs-login" && !independent)
    throw new CommandError(
      "executor_not_ready",
      "The selected login is unavailable. Check the account before sending.",
    );
  return {
    concrete,
    profile,
    credential,
    projectId: workspace.projectId,
    shared: concrete.kind === "native_default" ? shared : null,
    scope: accountSource(selection.authBindingOverride, binding),
    bindingId: binding?.id ?? null,
    bindingUpdatedAt: binding?.updatedAt ?? null,
    launchSettings: binding ? accountHash([binding.customBinary, Object.entries(binding.envOverrides).sort()]) : null,
    poolId: target.kind === "account_pool" ? target.poolId : null,
    poolRevision,
    memberId,
    memberTargetKey,
    revision,
  };
}

export type TargetPreview = ReturnType<typeof previewTarget>;

export function profileSubject(profile: AgentProfile) {
  // Keep the v1 subject for existing conversations. Profiles rotate their
  // configRevision on identity changes. A carry also verifies the current identity.
  return accountHash([profile.executor, `profile:${profile.id}`, profile.configRevision ?? null, null]);
}

export function credentialSubject(executor: string, credential: HostCredential) {
  return accountHash([executor, `cred:${credential.id}`, credential.configRevision ?? null, null]);
}
