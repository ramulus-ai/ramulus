// Shared per-conversation account, isolated profile, and Vault credential resolution & menu builder.
// Used by Conversation (explicit non-default badges, error-card retry switcher, context menu),
// agentMenuItems (topbar/tab/sidebar menus), and Right Inspector without cluttering normal threads.
import {
  type AccountPool,
  type AccountSummary,
  type Agent,
  type AgentAuthOverride,
  type AgentProfile,
  type ExecutorBinding,
  type ExecutorInfo,
  effectiveAccountBinding,
  getProviderLinks,
  type HostCredential,
  isExecutorCompatibleWithProvider,
  planAccountPool,
  quotaHeadroom,
  type TurnAccountAttempt,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { runCommand } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import { accountStatus } from "../../settings/accounts/account-quotas.ts";
import type { ShellApi } from "../../shell/api.ts";
import { rawExecutorKey } from "../../state/permissions.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { handoffDescription } from "../AccountLabel.tsx";
import {
  accountMenuItems,
  accountRulePreview,
  choiceLabel,
  choiceQuota,
  credentialRisk,
  credentialSummary,
  defaultScopeLabel,
  matchesNativeTarget,
  memberBlockReason,
  memberDetails,
  nativeAccountLabel,
  nativeTarget,
  poolChoicePreview,
  poolOption,
  sharedAccount,
  switchSharedLogin,
} from "./account-choice.ts";

export const EMPTY_AGENT_PROFILES: readonly AgentProfile[] = [];
export const EMPTY_VAULT_CREDENTIALS: readonly HostCredential[] = [];
export const EMPTY_EXECUTOR_BINDINGS: readonly ExecutorBinding[] = [];
export const EMPTY_ACCOUNT_POOLS: readonly AccountPool[] = [];
export const EMPTY_AUTH_ACCOUNTS: readonly AccountSummary[] = [];

export interface ResolveAgentAuthInput {
  agent: Agent | null | undefined;
  workspace: Workspace | null | undefined;
  exec: ExecutorInfo | null | undefined;
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  bindings: readonly ExecutorBinding[];
  pools?: readonly AccountPool[];
  hostKey: string;
  canRun: boolean;
  t: T;
}

export interface ResolvedAgentAuth {
  inheritedTarget: ExecutorBinding["target"] | undefined;
  hostKey: string;
  execRawId: string;
  exec: ExecutorInfo | null;
  isolatedProfile: AgentProfile | null;
  isolatedProfileName: string | null;
  /** Login must use the same profile as the current turn, including inherited scopes. */
  loginProfileId: string | null;
  customCredential: HostCredential | null;
  billingNotice: string | null;
  reviewRequired: boolean;
  handoffRequired: boolean;
  effectivePool: AccountPool | null;
  assignedMemberId: string | null;
  matchingPools: readonly AccountPool[];
  matchingProfiles: readonly AgentProfile[];
  matchingCredentials: readonly HostCredential[];
  nativeAccounts: readonly AccountSummary[];
  switchableNativeAccounts: readonly AccountSummary[];
  activeNativeAccount: AccountSummary | null;
  /** Effective default account/binding label used when `agent.authBindingOverride` is unset. */
  defaultDetail: string;
  invalidDefault: boolean;
  defaultScope: string;
  /** True when a concrete default account/binding name is known (not just generic fallback). */
  hasKnownDefaultAccount: boolean;
  /** Display label of the effective account/override for Inspector rows. */
  activeLabel: string;
  /** Compact right-aligned summary for overflow menus. */
  menuSummary: string;
  /** True when this conversation has an explicit non-default profile or Vault credential override. */
  hasExplicitOverride: boolean;
  /** True when this conversation can switch accounts/profiles/credentials. */
  canSwitch: boolean;
  /** Optional provider billing/quota URL for error recovery links. */
  billingUrl: string | null;
}

function destinationChanged(
  history: NonNullable<Agent["accountHistory"]>,
  destination: AgentProfile | HostCredential | null | undefined,
) {
  return (destination?.id ?? null) !== history.reference || (destination?.configRevision ?? null) !== history.revision;
}

export function resolveAgentAuth(input: ResolveAgentAuthInput): ResolvedAgentAuth {
  const { agent, workspace, exec, profiles, credentials, bindings, hostKey, canRun, t } = input;
  const pools = input.pools ?? EMPTY_ACCOUNT_POOLS;
  const execRawId = agent?.executor ? (rawExecutorKey(agent.executor) ?? "") : "";
  const override = agent?.authBindingOverride ?? null;

  const matchingPools = execRawId ? pools.filter((p) => p.executor === execRawId) : EMPTY_ACCOUNT_POOLS;
  const matchingProfiles = execRawId ? profiles.filter((p) => p.executor === execRawId) : EMPTY_AGENT_PROFILES;
  const matchingCredentials = execRawId
    ? credentials.filter((c) => isExecutorCompatibleWithProvider(execRawId, c.provider, c.kind))
    : EMPTY_VAULT_CREDENTIALS;

  const nativeAccounts = exec?.auth?.accounts ?? EMPTY_AUTH_ACCOUNTS;
  const switchableNativeAccounts =
    exec?.auth?.canPinAccount || (exec?.auth?.canSwitchAccount && nativeAccounts.length > 1)
      ? nativeAccounts.filter(
          (account) =>
            account.source === "native_store" &&
            account.id &&
            (exec.auth?.canPinAccount ? account.stableIdentity : account.stableIdentity !== false),
        )
      : EMPTY_AUTH_ACCOUNTS;
  const activeNativeAccount = sharedAccount(nativeAccounts);

  const rawWsId = workspace ? unscopeIdentifier(workspace.id) : null;
  const rawProjectId = workspace ? unscopeIdentifier(workspace.projectId) : null;
  const effBinding = effectiveAccountBinding(
    bindings.map((binding) => {
      const scope = binding.scope;
      if (scope.kind === "workspace")
        return { ...binding, scope: { ...scope, workspaceId: unscopeIdentifier(scope.workspaceId) } };
      if (scope.kind === "project")
        return { ...binding, scope: { ...scope, projectId: unscopeIdentifier(scope.projectId) } };
      return binding;
    }),
    execRawId,
    rawWsId,
    rawProjectId,
  );

  let resolvedDefaultName = activeNativeAccount ? nativeAccountLabel(activeNativeAccount) : null;
  if (effBinding?.target.kind === "native_account") {
    resolvedDefaultName = choiceLabel(t, effBinding.target, exec, matchingProfiles, matchingCredentials, matchingPools);
  } else if (effBinding?.target.kind === "host_credential") {
    const credId = effBinding.target.credentialId;
    const cred = credentials.find((c) => c.id === credId);
    resolvedDefaultName = cred?.label ?? t("accountChoice.reselect");
  } else if (effBinding?.target.kind === "isolated_profile") {
    const profId = effBinding.target.profileId;
    const prof = profiles.find((p) => p.id === profId);
    resolvedDefaultName = prof?.name ?? t("accountChoice.reselect");
  } else if (effBinding?.target.kind === "account_pool") {
    const poolId = effBinding.target.poolId;
    const pool = pools.find((p) => p.id === poolId);
    resolvedDefaultName = pool ? t("newAgent.authOverridePool", { name: pool.name }) : t("accountChoice.reselect");
  }

  const rule = override ?? effBinding?.target;
  const invalidDefault = Boolean(
    effBinding &&
      effBinding.target.kind !== "native_default" &&
      !choiceLabel(t, effBinding.target, exec, matchingProfiles, matchingCredentials, matchingPools),
  );
  if (invalidDefault) resolvedDefaultName = t("accountChoice.reselect");
  const effectivePool =
    rule?.kind === "account_pool" ? (matchingPools.find((pool) => pool.id === rule.poolId) ?? null) : null;
  const context = {
    profiles: matchingProfiles,
    credentials: matchingCredentials,
    workspace,
    model: agent?.model,
    native: activeNativeAccount,
    conversation: agent,
  };
  const preview = effectivePool ? poolChoicePreview(effectivePool, context) : null;

  const hasKnownDefaultAccount = Boolean(resolvedDefaultName);
  const defaultDetail = resolvedDefaultName ?? t("newAgent.authEffectiveNative");
  const hasExplicitOverride = Boolean(override);
  const explicitLabel = override
    ? choiceLabel(t, override, exec, matchingProfiles, matchingCredentials, matchingPools)
    : null;
  const invalidRule = override ? !explicitLabel : invalidDefault;
  const reviewRequired = invalidRule || Boolean(preview && (preview.review || !preview.selected));
  const leasedTarget = !invalidRule && !preview?.review ? preview?.leased?.member.target : null;
  const loginTarget = leasedTarget ?? rule;
  const loginProfile =
    loginTarget?.kind === "isolated_profile"
      ? matchingProfiles.find(
          (profile) =>
            profile.id === loginTarget.profileId &&
            (override?.kind !== "isolated_profile" ||
              override.expectedRevision === undefined ||
              override.expectedRevision === (profile.configRevision ?? null)),
        )
      : null;
  const loginProfileId = loginProfile?.id ?? null;
  const isolatedProfile = override?.kind === "isolated_profile" ? (loginProfile ?? null) : null;
  const isolatedProfileName = isolatedProfile?.name ?? null;
  const selected = reviewRequired ? null : preview?.selected;
  const target = selected?.member.target ?? rule;
  const customCredential =
    !reviewRequired && target?.kind === "host_credential"
      ? (matchingCredentials.find((credential) => credential.id === target.credentialId) ?? null)
      : null;
  const history = agent?.accountHistory;
  const handoffRequired = Boolean(
    history &&
      !agent?.accountTransfer &&
      !reviewRequired &&
      exec?.accountRoutingVersion &&
      rawExecutorKey(history.executor) === execRawId &&
      (!effectivePool || history.lease?.poolId !== effectivePool.id) &&
      destinationChanged(
        history,
        target?.kind === "isolated_profile"
          ? matchingProfiles.find((profile) => profile.id === target.profileId)
          : customCredential,
      ),
  );
  const activePoolMemberLabel = selected ? memberDetails(t, selected.member, context).label : null;
  const memberLabel =
    activePoolMemberLabel && !preview?.sticky
      ? t("accountChoice.predicted", { name: activePoolMemberLabel })
      : activePoolMemberLabel;
  const blocked = preview?.leased && !preview.review && !preview.selected ? memberBlockReason(t, preview.leased) : null;
  const overrideStatus = invalidRule
    ? t("accountChoice.reselect")
    : reviewRequired
      ? blocked && preview?.leased
        ? [memberDetails(t, preview.leased.member, context).label, blocked].join(" · ")
        : t("accountChoice.review")
      : override?.kind === "native_account"
        ? explicitLabel
        : null;
  const poolDisplayLabel = effectivePool
    ? memberLabel
      ? t("conv.poolBadge", { member: memberLabel, pool: effectivePool.name })
      : t("conv.poolBadgeUnleased", { pool: effectivePool.name })
    : null;
  const activeLabel =
    overrideStatus ??
    (isolatedProfileName
      ? t("flow.isolatedBadge", { name: isolatedProfileName })
      : (poolDisplayLabel ?? customCredential?.label ?? resolvedDefaultName ?? t("newAgent.authOverrideDefault")));
  const menuSummary =
    overrideStatus ??
    isolatedProfileName ??
    memberLabel ??
    customCredential?.label ??
    effectivePool?.name ??
    resolvedDefaultName ??
    t("newAgent.authOverrideDefault");

  const canSwitch = Boolean(
    agent &&
      !agent.nativeSubagent &&
      canRun &&
      !agent.archived &&
      !workspace?.archived &&
      !workspace?.unavailable &&
      (matchingPools.length > 0 ||
        matchingProfiles.length > 0 ||
        matchingCredentials.length > 0 ||
        switchableNativeAccounts.length > 0 ||
        handoffRequired ||
        Boolean(agent.authBindingOverride) ||
        Boolean(effBinding)),
  );

  const links = getProviderLinks(customCredential?.provider ?? execRawId);
  const billingUrl = links.billingUrl ?? links.apiKeyUrl ?? null;
  const describeDestination = (name: string) => {
    if (handoffRequired && !effectivePool) return t("accountChoice.predicted", { name });
    if (agent?.accountTransfer && !reviewRequired) return t("accountChoice.pendingHandoff", { name });
    return name;
  };

  return {
    inheritedTarget: effBinding?.target,
    hostKey,
    execRawId,
    exec: exec ?? null,
    isolatedProfile,
    isolatedProfileName,
    loginProfileId,
    customCredential,
    billingNotice: customCredential ? credentialRisk(t, customCredential) : null,
    reviewRequired: reviewRequired || handoffRequired,
    handoffRequired,
    effectivePool,
    assignedMemberId: preview?.sticky && selected ? selected.member.id : null,
    matchingPools,
    matchingProfiles,
    matchingCredentials,
    nativeAccounts,
    switchableNativeAccounts,
    activeNativeAccount,
    defaultDetail,
    invalidDefault,
    defaultScope: defaultScopeLabel(t, effBinding?.scope),
    hasKnownDefaultAccount,
    activeLabel: describeDestination(activeLabel),
    menuSummary: describeDestination(menuSummary),
    hasExplicitOverride,
    canSwitch,
    billingUrl,
  };
}

export function resolveAgentAuthFromApi(api: ShellApi, agent: Agent, opts?: { canRun?: boolean }): ResolvedAgentAuth {
  const rootState = api.host.getState();
  const workspace = rootState.workspaces.find((w) => w.id === agent.workspaceId);
  const source = workspace ? api.host.directory?.sourceForWorkspace(workspace.id) : undefined;
  const hostKey = source?.key ?? "local";
  const hostState =
    source && !source.local
      ? api.host.directory?.hostState?.(hostKey)
      : (api.host.directory?.hostState?.(hostKey) ?? rootState);
  const exec = rootState.executors.find((e) => e.id === agent.executor);
  const canRun =
    opts?.canRun ?? (!agent.nativeSubagent && (!source?.capabilities || source.capabilities.includes("operate")));

  return resolveAgentAuth({
    agent,
    workspace,
    exec,
    profiles: hostState?.agentProfiles ?? EMPTY_AGENT_PROFILES,
    credentials: hostState?.vaultCredentials ?? EMPTY_VAULT_CREDENTIALS,
    bindings: hostState?.executorBindings ?? EMPTY_EXECUTOR_BINDINGS,
    pools: hostState?.accountPools ?? EMPTY_ACCOUNT_POOLS,
    hostKey,
    canRun,
    t: api.t,
  });
}

function openAccountsSettingsPage(api: ShellApi): void {
  if (typeof api.openSettings === "function") {
    api.openSettings("providers");
    return;
  }
  api.ui.getState().set(() => ({ settings: "providers" }));
}

export async function applyAgentAuthOverride(
  api: ShellApi,
  agent: Agent,
  nextOverride: AgentAuthOverride | null,
  displayLabel: string | null,
  opts?: { onSwitched?: () => void },
): Promise<boolean> {
  const latest = api.host.getState().agents.find((x) => x.id === agent.id) ?? agent;
  const auth = resolveAgentAuthFromApi(api, latest);
  const history = latest.accountHistory;
  const rule = nextOverride ?? auth.inheritedTarget;
  const pool = rule?.kind === "account_pool" && auth.matchingPools.find((item) => item.id === rule.poolId);
  const workspace = api.host.getState().workspaces.find((item) => item.id === latest.workspaceId);
  const selected = pool
    ? planAccountPool(pool, {
        now: Date.now(),
        model: latest.model,
        workspaceId: unscopeIdentifier(latest.workspaceId),
        projectId: workspace?.projectId ? unscopeIdentifier(workspace.projectId) : undefined,
        profile: (id) => auth.matchingProfiles.find((item) => item.id === id),
        credential: (id) => auth.matchingCredentials.find((item) => item.id === id),
        native: auth.activeNativeAccount,
      }).selected
    : null;
  if (rule?.kind === "account_pool" && !selected) {
    api.overlays.toast(api.t("accountChoice.review"), { kind: "err" });
    return false;
  }
  const target = selected?.member.target ?? rule;
  const destination =
    target?.kind === "isolated_profile"
      ? auth.matchingProfiles.find((item) => item.id === target.profileId)
      : target?.kind === "host_credential"
        ? auth.matchingCredentials.find((item) => item.id === target.credentialId)
        : null;
  const transfer =
    history &&
    (destinationChanged(history, destination) || (!destination && target && target.kind !== "native_default"));
  let transferConsent: import("@ramulus/core").CommandOf<"agent.configure">["transferConsent"];
  if (transfer) {
    const organization =
      destination &&
      ("lastAccountSummary" in destination
        ? destination.lastAccountSummary?.organizationId
        : destination.organizationId);
    const source =
      auth.matchingProfiles.find((item) => item.id === history.reference)?.lastAccountSummary?.organizationId ??
      auth.matchingCredentials.find((item) => item.id === history.reference)?.organizationId;
    if (!history.organization || !destination?.configRevision || !organization || (source && organization !== source)) {
      if (
        await api.overlays.confirm({
          title: api.t("accountChoice.org"),
          body: api.t("accountChoice.noTransfer"),
          ok: api.t("accountChoice.newChat"),
        })
      )
        api.actions.newAgent(latest.workspaceId);
      return false;
    }
    const destinationLabel = "name" in destination ? destination.name : destination.label;
    if (
      !(await api.overlays.confirm({
        title: api.t("accountChoice.transfer"),
        body: handoffDescription(
          api.t("accountChoice.transferBody", {
            name: [displayLabel ?? auth.defaultDetail, selected && destinationLabel].filter(Boolean).join(" · "),
          }),
          "kind" in destination ? credentialSummary(api.t, destination) : undefined,
        ),
        ok: api.t("accountChoice.allowOnce"),
        focusCancel: true,
      }))
    )
      return false;
    transferConsent = { from: history.subject, toReference: destination.id, toRevision: destination.configRevision };
  }
  const r = await runCommand(api.host, "agent.configure", {
    agentId: latest.id,
    model: latest.model,
    effort: latest.effort,
    ...(latest.fast !== undefined ? { fast: latest.fast } : {}),
    permissionMode: latest.permissionMode,
    authBindingOverride: nextOverride,
    ...(transferConsent ? { transferConsent } : {}),
  });
  if (r.error) {
    api.overlays.toast(r.error, { kind: "err" });
    return false;
  }
  api.overlays.toast(
    transferConsent
      ? api.t("accountChoice.pendingHandoff", { name: displayLabel ?? auth.defaultDetail })
      : displayLabel
        ? api.t("conv.authSwitchedToast", { label: displayLabel })
        : api.t("conv.authSwitchDefaultToast"),
    { kind: "ok" },
  );
  opts?.onSwitched?.();
  return true;
}

export function accountAttemptItems(
  attempts: readonly TurnAccountAttempt[],
  auth: ResolvedAgentAuth,
  t: T,
  locale: string,
): MenuItem[] {
  const outcome = {
    attempted: "accountChoice.attempt",
    accepted: "accountChoice.accepted",
    completed: "accountChoice.complete",
    failed: "accountChoice.failed",
    interrupted: "accountChoice.stopped",
    unknown: "accountChoice.unresolved",
  } as const;
  const scope = {
    conversation: "newAgent.authOverride",
    workspace: "accounts.scopeWorkspace",
    project: "accounts.scopeProject",
    executor_default: "accounts.scopeDefault",
    native: "accountChoice.sharedLogin",
  } as const;
  return attempts.map((attempt) => {
    const unchanged = (entry: AgentProfile | HostCredential) =>
      entry.id === attempt.reference && (entry.configRevision ?? null) === attempt.revision;
    const name =
      auth.matchingProfiles.find(unchanged)?.name ??
      auth.matchingCredentials.find(unchanged)?.label ??
      (attempt.route === "gateway"
        ? t("accountChoice.gateway")
        : attempt.route === "native_default"
          ? t("accountChoice.sharedLogin")
          : t("accountChoice.hidden"));
    const reason =
      attempt.reason === "rate_limited"
        ? t("accounts.statusRateLimited")
        : attempt.reason === "billing_required"
          ? t("accountChoice.cost")
          : attempt.reason === "auth_required"
            ? t("accounts.relogin")
            : null;
    const time = new Date(attempt.at).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    return {
      label: `${name} · ${t(outcome[attempt.outcome])}`,
      sub: [
        time,
        t(scope[attempt.source]),
        reason,
        attempt.billing === "metered" ? t("accountChoice.cost") : null,
        attempt.route !== "native_account" ? t("accountChoice.hidden") : null,
      ]
        .filter(Boolean)
        .join(" · "),
      disabled: true,
    };
  });
}

export function buildAgentAuthMenuItems(
  api: ShellApi,
  agent: Agent,
  auth: ResolvedAgentAuth,
  opts?: {
    noAlternatesFallback?: boolean;
    forRecovery?: boolean;
    onSwitched?: () => void;
    onOpenAccounts?: () => void;
  },
): MenuItem[] {
  const t = api.t;
  const openAccounts = opts?.onOpenAccounts ?? (() => openAccountsSettingsPage(api));
  const curOverride = agent.authBindingOverride ?? null;
  const targetClient = api.host.directory?.clientForHost?.(auth.hostKey) ?? api.host.client;
  const forRecovery = Boolean(opts?.forRecovery);

  const hasAnyOption =
    auth.matchingPools.length > 0 ||
    auth.matchingProfiles.length > 0 ||
    auth.matchingCredentials.length > 0 ||
    auth.switchableNativeAccounts.length > 0 ||
    Boolean(curOverride) ||
    Boolean(auth.effectivePool);

  if (!hasAnyOption && opts?.noAlternatesFallback) {
    return [
      {
        label: t("conv.authSwitchNoAlternates"),
        icon: "key",
        run: openAccounts,
      },
    ];
  }

  const now = Date.now();
  const acctHealthRank = (account?: AccountSummary | null, profile?: AgentProfile): number => {
    const status = accountStatus(account, profile, now);
    if (status === "expired" || status === "invalid") return -1;
    const headroom = quotaHeadroom(account?.rateLimits ?? null, now, agent.model);
    if (status === "rate_limited" || headroom.exhausted) return 0;
    if (headroom.remaining === null) return 1;
    if (status === "active" || status === "available") return 2;
    return 1;
  };
  const acctStatusTag = (status: AccountSummary["status"] | undefined): string | null => {
    if (status === "expired") return t("accounts.statusExpired");
    if (status === "invalid") return t("newAgent.authCredInvalid");
    return null;
  };

  const sortedNative = [...auth.switchableNativeAccounts].sort((a, b) => {
    const aCurrent = !curOverride && Boolean(a.isActive);
    const bCurrent = !curOverride && Boolean(b.isActive);
    const rankDiff = acctHealthRank(b) - acctHealthRank(a);
    if (rankDiff !== 0) return rankDiff;
    if (forRecovery && aCurrent !== bCurrent) return Number(aCurrent) - Number(bCurrent);
    return Number(bCurrent) - Number(aCurrent);
  });

  const sortedProfiles = [...auth.matchingProfiles].sort((a, b) => {
    const aCurrent = curOverride?.kind === "isolated_profile" && curOverride.profileId === a.id;
    const bCurrent = curOverride?.kind === "isolated_profile" && curOverride.profileId === b.id;
    const rankDiff = acctHealthRank(b.lastAccountSummary, b) - acctHealthRank(a.lastAccountSummary, a);
    if (rankDiff !== 0) return rankDiff;
    if (forRecovery && aCurrent !== bCurrent) return Number(aCurrent) - Number(bCurrent);
    return Number(bCurrent) - Number(aCurrent);
  });

  const sortedCreds = [...auth.matchingCredentials].sort((a, b) => {
    const aCurrent = curOverride?.kind === "host_credential" && curOverride.credentialId === a.id;
    const bCurrent = curOverride?.kind === "host_credential" && curOverride.credentialId === b.id;
    const credScore = (c: HostCredential) =>
      (c.verifyStatus === "invalid" ? -2 : c.verifyStatus === "ok" ? 3 : 1) + (c.kind === "custom_gateway" ? 1 : 0);
    const scoreDiff = credScore(b) - credScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    if (forRecovery && aCurrent !== bCurrent) return Number(aCurrent) - Number(bCurrent);
    return Number(bCurrent) - Number(aCurrent);
  });

  // During rate-limit / auth recovery, highlight the single best healthy non-current alternate.
  let recommendedKey: string | null = null;
  if (forRecovery) {
    const bestNative = auth.exec?.auth?.canPinAccount
      ? sortedNative.find((account) => !matchesNativeTarget(curOverride, account) && acctHealthRank(account) === 2)
      : null;
    const bestProfile = sortedProfiles.find(
      (p) =>
        !(curOverride?.kind === "isolated_profile" && curOverride.profileId === p.id) &&
        acctHealthRank(p.lastAccountSummary, p) === 2,
    );
    if (bestNative) recommendedKey = `native:${bestNative.id}`;
    else if (bestProfile) recommendedKey = `profile:${bestProfile.id}`;
  }

  const items: MenuItem[] = [];
  const locale = (typeof document !== "undefined" && document.documentElement.lang) || "en";
  const state = api.host.getState();
  const attempts = state.conversations?.[agent.id]?.turns.at(-1)?.accountAttempts;
  const busy = ["running", "pending", "waiting", "unknown"].includes(agent.state);
  const available = Boolean(auth.exec?.accountRoutingVersion && auth.canSwitch && !busy);
  const valid = !auth.reviewRequired;
  const workspace = state.workspaces.find((item) => item.id === agent.workspaceId);
  const context = {
    profiles: auth.matchingProfiles,
    credentials: auth.matchingCredentials,
    workspace,
    model: agent.model,
    native: auth.activeNativeAccount,
    nativeAccounts: auth.nativeAccounts,
  };
  if (attempts?.length) {
    const history = accountAttemptItems(attempts, auth, t, locale);
    items.push(
      { label: t("accountChoice.history"), sub: history.at(-1)?.label ?? "", submenu: history },
      { sep: true },
    );
  }
  if (!auth.exec?.accountRoutingVersion) items.push({ label: t("accountChoice.upgrade"), disabled: true });
  else if (busy) items.push({ label: t("accountChoice.waitForTurn"), disabled: true });

  if (auth.effectivePool && auth.effectivePool.members.some((m) => m.enabled)) {
    const activePool = auth.effectivePool;
    const sourceLease = agent.accountHistory?.lease ?? agent.poolLease;
    const planFor = (manualMemberId: string) =>
      planAccountPool(activePool, {
        now,
        model: agent.model,
        workspaceId: unscopeIdentifier(agent.workspaceId),
        manualMemberId,
        confirmTransfer: true,
        native: auth.activeNativeAccount,
        projectId: workspace?.projectId ? unscopeIdentifier(workspace.projectId) : undefined,
        profile: (id) => auth.matchingProfiles.find((item) => item.id === id),
        credential: (id) => auth.matchingCredentials.find((item) => item.id === id),
        currentLease: sourceLease,
      });
    for (const member of activePool.members.filter((item) => item.enabled)) {
      const { label, credential, account } = memberDetails(t, member, context);
      const plan = planFor(member.id);
      const candidate = plan.candidates.find((item) => item.member.id === member.id);
      const needsConsent = sourceLease?.poolId === activePool.id && sourceLease.memberId !== member.id;
      const assigned = auth.assignedMemberId === member.id;
      const returning =
        agent.accountTransfer && sourceLease?.poolId === activePool.id && sourceLease.memberId === member.id;
      const reason = candidate && memberBlockReason(t, candidate, locale);
      const detail = credential ? credentialRisk(t, credential) : choiceQuota(t, locale, account, agent.model);
      items.push({
        label,
        sub: [
          returning && plan.selected
            ? t("accountChoice.withdrawHandoff")
            : assigned && agent.accountTransfer && plan.selected
              ? t("accountChoice.nextManual")
              : t("conv.poolMembersSection", { pool: activePool.name }),
          reason ?? detail,
          needsConsent &&
          plan.selected &&
          sourceLease.targetKey.startsWith("cred:") &&
          candidate?.billing === "subscription"
            ? t("accountChoice.switchBack")
            : null,
        ]
          .filter(Boolean)
          .join(" · "),
        icon: "bolt",
        ...(assigned && !agent.accountTransfer ? { r: t("accountChoice.currentMember") } : {}),
        disabled: !available || !plan.selected,
        run: async () => {
          if (
            needsConsent &&
            !(await api.overlays.confirm({
              title: t("accountChoice.transfer"),
              body: handoffDescription(
                t("accountChoice.transferBody", {
                  name: credential && credential.label !== label ? [label, credential.label].join(" · ") : label,
                }),
                candidate?.billing === "metered" ? t("accountChoice.cost") : undefined,
              ),
              ok: t("accountChoice.allowOnce"),
              focusCancel: true,
            }))
          )
            return;
          const r = await runCommand(api.host, "agent.switchAccount", {
            agentId: agent.id,
            poolId: activePool.id,
            memberId: member.id,
            ...(needsConsent && candidate
              ? {
                  transferConsent: {
                    fromMemberId: sourceLease.memberId,
                    poolRevision: activePool.configRevision ?? null,
                    fromRevision: sourceLease.revision ?? null,
                    toRevision: candidate.revision,
                  },
                }
              : {}),
          });
          if (r.error) {
            api.overlays.toast(r.error, { kind: "err" });
            return;
          }
          api.overlays.toast(
            needsConsent
              ? t("accountChoice.pendingHandoff", { name: label })
              : t("conv.poolSwitchedToast", { member: label }),
            { kind: "ok" },
          );
          opts?.onSwitched?.();
        },
      });
    }
    items.push({ sep: true });
  }

  const defaultOption = auth.invalidDefault
    ? { summary: auth.defaultScope, available: false }
    : accountRulePreview(t, locale, auth.defaultScope, auth.inheritedTarget, auth.matchingPools, {
        ...context,
        conversation: curOverride ? null : agent,
      });
  items.push({
    label: t("newAgent.authEffectiveDefault", { detail: auth.defaultDetail }),
    sub: defaultOption.summary,
    checked: valid && !curOverride,
    disabled: !available || !defaultOption.available,
    run: () => {
      void applyAgentAuthOverride(
        api,
        agent,
        null,
        null,
        opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
      );
    },
  });

  if (auth.matchingPools.length > 0) {
    items.push({ sep: true });
    for (const pool of auth.matchingPools) {
      const label = t("newAgent.authOverridePool", { name: pool.name });
      const option = poolOption(t, locale, pool, {
        ...context,
        conversation: curOverride?.kind === "account_pool" && curOverride.poolId === pool.id ? agent : null,
      });
      items.push({
        label,
        sub: option.summary,
        disabled: !available || !option.available,
        icon: "bolt",
        checked: valid && curOverride?.kind === "account_pool" && curOverride.poolId === pool.id,
        run: () => {
          void applyAgentAuthOverride(
            api,
            agent,
            { kind: "account_pool", poolId: pool.id, expectedRevision: pool.configRevision ?? null },
            label,
            opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
          );
        },
      });
    }
  }

  const canPin = auth.exec?.auth?.canPinAccount;
  if (sortedNative.length && (canPin || targetClient.agentAuth) && auth.execRawId) {
    items.push({ sep: true });
    for (const acct of sortedNative) {
      const acctLabel = nativeAccountLabel(acct);
      const isRec = recommendedKey === `native:${acct.id}`;
      const status = accountStatus(acct, undefined, now);
      const statusTag = acctStatusTag(status);
      const subParts = [
        canPin ? t("accountChoice.fixed") : t("accountChoice.shared"),
        isRec ? t("accounts.statusRecommended") : null,
        statusTag,
        acct.provider,
        acct.plan,
        choiceQuota(t, locale, acct, agent.model),
      ].filter(Boolean);
      items.push({
        label: acctLabel,
        sub: subParts.join(" · ") || t("newAgent.authNativeSection"),
        ...(canPin ? { checked: valid && matchesNativeTarget(curOverride, acct) } : {}),
        disabled: !available || (!canPin && acct.isActive) || status === "expired" || status === "invalid",
        run: async () => {
          if (canPin) {
            await applyAgentAuthOverride(api, agent, nativeTarget(acct), acctLabel, opts);
          } else if (auth.exec) {
            await switchSharedLogin(api, auth.hostKey, auth.exec, auth.execRawId, acct, agent.workspaceId);
          }
        },
      });
    }
  }

  if (sortedProfiles.length > 0) {
    items.push({ sep: true });
    for (const p of sortedProfiles) {
      const isRec = recommendedKey === `profile:${p.id}`;
      const status = accountStatus(p.lastAccountSummary, p, now);
      const statusTag = acctStatusTag(status);
      const acctSub = p.lastAccountSummary?.email ?? p.lastAccountSummary?.displayName ?? null;
      const sub = [
        agent.accountTransfer && !agent.accountHistory?.lease && agent.accountHistory?.reference === p.id && !statusTag
          ? t("accountChoice.withdrawHandoff")
          : null,
        t("accountChoice.fixed"),
        isRec ? t("accounts.statusRecommended") : null,
        statusTag,
        p.lastAccountSummary?.orgOrWorkspace,
        acctSub,
        choiceQuota(t, locale, p.lastAccountSummary, agent.model),
      ]
        .filter(Boolean)
        .join(" · ");
      const label = t("newAgent.authOverrideProfile", { name: p.name });
      items.push({
        label,
        ...(sub ? { sub } : {}),
        checked: valid && curOverride?.kind === "isolated_profile" && curOverride.profileId === p.id,
        disabled: !available || status === "expired" || status === "invalid",
        run: () => {
          void applyAgentAuthOverride(
            api,
            agent,
            { kind: "isolated_profile", profileId: p.id, expectedRevision: p.configRevision ?? null },
            label,
            opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
          );
        },
      });
    }
  }

  if (sortedCreds.length > 0) {
    items.push({ sep: true });
    for (const c of sortedCreds) {
      const label = t("newAgent.authOverrideCred", { name: c.label });
      const sub = [
        agent.accountTransfer &&
        !agent.accountHistory?.lease &&
        agent.accountHistory?.reference === c.id &&
        c.verifyStatus !== "invalid"
          ? t("accountChoice.withdrawHandoff")
          : null,
        credentialSummary(t, c),
        t("accountChoice.fixed"),
        c.provider,
        c.verifyStatus === "invalid" ? t("newAgent.authCredInvalid") : null,
      ]
        .filter(Boolean)
        .join(" · ");
      items.push({
        label,
        sub,
        checked: valid && curOverride?.kind === "host_credential" && curOverride.credentialId === c.id,
        disabled: !available || c.verifyStatus === "invalid",
        run: () => {
          void applyAgentAuthOverride(
            api,
            agent,
            { kind: "host_credential", credentialId: c.id, expectedRevision: c.configRevision ?? null },
            label,
            opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
          );
        },
      });
    }
  }

  items.push({ sep: true });
  if (agent.accountHistory)
    items.push({ label: t("accountChoice.newChat"), icon: "plus", run: () => api.actions.newAgent(agent.workspaceId) });
  const current = items.find((item) => item.checked);
  if (current && !forRecovery) delete current.run;
  return accountMenuItems(t, openAccounts, items);
}
