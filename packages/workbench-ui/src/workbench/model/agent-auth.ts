// Shared per-conversation account, isolated profile, and Vault credential resolution & menu builder.
// Used by Conversation (explicit non-default badges, error-card retry switcher, context menu),
// agentMenuItems (topbar/tab/sidebar menus), and Right Inspector without cluttering normal threads.
import {
  type AccountPool,
  type AccountSummary,
  type Agent,
  type AgentAuthOverride,
  type AgentProfile,
  type DeviceCapability,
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
import { sha256HexSync } from "../rich/image-processor.ts";
import {
  accountChoiceExecutor,
  accountDraftScope,
  accountMenuItems,
  accountRisk,
  accountRulePreview,
  choiceLabel,
  choiceQuota,
  credentialRisk,
  credentialSummary,
  defaultScopeLabel,
  hasIndependentCredential,
  isGateway,
  matchesNativeTarget,
  memberBlockReason,
  memberDetails,
  nativeAccountChoices,
  nativeAccountLabel,
  nativeTarget,
  poolChargeWarning,
  poolChoicePreview,
  poolOption,
  profileLoginIssue,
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
  billingSummary: string;
  sendDestination: string;
  /** Only in memory. Recheck the reviewed destination when a resend confirmation closes. */
  destinationKey: string;
  usesSharedLogin: boolean;
  independentCredential: boolean;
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

// Compare the small routing tuples synchronously. A projection refresh must not
// temporarily turn a matching account into a blocked composer.
function accountDigest(value: unknown) {
  return sha256HexSync(new TextEncoder().encode(JSON.stringify(value)).buffer).slice(0, 24);
}

function nativeIdentity(account: AccountSummary) {
  return [account.provider, account.id, account.workspaceAccountId, account.organizationId];
}

/** Match the Host's sharedSubjectIdentity, including legacy and unreported identities.
 * A matching shared route is only evidence of continuity, never permission to transfer. */
function sharedSubject(executor: string, account: AccountSummary | null) {
  const identified =
    account?.stableIdentity === undefined
      ? account?.id
      : account.stableIdentity && account.id.trim() && account.provider.trim();
  return accountDigest([
    executor,
    "native_default",
    null,
    identified && account ? accountDigest(nativeIdentity(account)) : null,
  ]);
}

// Routing can still match while a provider's account probe is partial.
function currentSharedSubject(executor: string, exec: ExecutorInfo | null | undefined) {
  const auth = exec?.auth;
  const active = sharedAccount(auth?.accounts);
  if (
    (!active && auth?.accounts.some((account) => account.source === "native_store")) ||
    (auth?.activeAccountId != null && auth.activeAccountId !== active?.id) ||
    (active && auth?.state === "unauthenticated")
  )
    return null;
  return sharedSubject(executor, active);
}

export function nativeAccountSubject(executor: string, account: AccountSummary | null, pinned: boolean) {
  if (!account?.stableIdentity || !account.id.trim() || !account.provider.trim() || account.source !== "native_store")
    return null;
  return pinned
    ? accountDigest([executor, `native:${JSON.stringify(nativeIdentity(account))}`, null, null])
    : sharedSubject(executor, account);
}

function nativeSelection(exec: ExecutorInfo | null | undefined, target: ExecutorBinding["target"] | undefined) {
  if (exec?.auth?.state !== "authenticated") return null;
  if (target?.kind === "native_account") {
    const matches = exec?.auth?.accounts.filter(
      (account) => account.source === "native_store" && matchesNativeTarget(target, account),
    );
    return matches?.length === 1 ? (matches[0] ?? null) : null;
  }
  if (target && target.kind !== "native_default") return null;
  const active = sharedAccount(exec?.auth?.accounts);
  return exec?.auth?.activeAccountId && active?.id !== exec.auth.activeAccountId ? null : active;
}

function destinationChanged(
  history: NonNullable<Agent["accountHistory"]>,
  destination: AgentProfile | HostCredential | null | undefined,
  nativeSubject?: string | null,
) {
  if (!destination) return !nativeSubject || history.subject !== nativeSubject;
  return (destination?.id ?? null) !== history.reference || (destination?.configRevision ?? null) !== history.revision;
}

export function resolveAgentAuth(input: ResolveAgentAuthInput): ResolvedAgentAuth {
  const { agent, workspace, profiles, credentials, bindings, hostKey, canRun, t } = input;
  const pools = input.pools ?? EMPTY_ACCOUNT_POOLS;
  const exec = input.exec ? accountChoiceExecutor(input.exec, bindings, pools) : input.exec;
  const execRawId = agent?.executor ? (rawExecutorKey(agent.executor) ?? "") : "";
  const override = agent?.authBindingOverride ?? null;

  const matchingPools = execRawId ? pools.filter((p) => p.executor === execRawId) : EMPTY_ACCOUNT_POOLS;
  const matchingProfiles = execRawId ? profiles.filter((p) => p.executor === execRawId) : EMPTY_AGENT_PROFILES;
  const matchingCredentials = execRawId
    ? credentials.filter((c) => isExecutorCompatibleWithProvider(execRawId, c.provider, c.kind, c.baseUrl))
    : EMPTY_VAULT_CREDENTIALS;

  const nativeAccounts = exec?.auth?.accounts ?? EMPTY_AUTH_ACCOUNTS;
  const switchableNativeAccounts = nativeAccountChoices(exec);
  const activeNativeAccount = nativeSelection(exec, undefined);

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

  let resolvedDefaultName = activeNativeAccount ? nativeAccountLabel(activeNativeAccount, nativeAccounts) : null;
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
    nativeAccounts,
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
  const unresolvedPool = !reviewRequired && preview?.selected && !preview.predicted;
  const selected = reviewRequired ? null : preview?.predicted;
  const target = selected?.member.target ?? rule;
  const customCredential =
    !reviewRequired && target?.kind === "host_credential"
      ? (matchingCredentials.find((credential) => credential.id === target.credentialId) ?? null)
      : null;
  const history = agent?.accountHistory;
  const native = nativeSelection(exec, target);
  const pinnedNative = target?.kind === "native_account";
  const nativeRoute = !target || target.kind === "native_default" || pinnedNative;
  const pending = agent?.accountTransfer;
  const usesSharedLogin =
    (!rule || rule.kind === "native_default") &&
    !pending &&
    !agent?.poolLease &&
    !history?.reference &&
    !history?.revision &&
    !history?.lease;
  const nativeSubject =
    history && nativeRoute
      ? usesSharedLogin
        ? currentSharedSubject(execRawId, exec)
        : nativeAccountSubject(execRawId, native, pinnedNative)
      : null;
  const destination =
    target?.kind === "isolated_profile"
      ? matchingProfiles.find((profile) => profile.id === target.profileId)
      : customCredential;
  const samePool = effectivePool && history?.lease?.poolId === effectivePool.id;
  const handoffRequired = Boolean(
    history &&
      !reviewRequired &&
      exec?.accountRoutingVersion &&
      (rawExecutorKey(history.executor) !== execRawId ||
        (pending &&
          (!pending.commandId ||
            pending.from !== history.subject ||
            pending.poolRevision !== (effectivePool?.configRevision ?? null) ||
            pending.toRevision !== (destination?.configRevision ?? null))) ||
        (nativeRoute && (pending || !samePool || history.lease?.targetKey === "native_default")
          ? !nativeSubject || (pending?.to ?? history.subject) !== nativeSubject
          : !agent?.accountTransfer && !samePool && destinationChanged(history, destination))),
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
        switchableNativeAccounts.length > 1 ||
        handoffRequired ||
        Boolean(agent.authBindingOverride) ||
        (effBinding && effBinding.target.kind !== "native_default")),
  );

  const links = getProviderLinks(customCredential?.provider ?? execRawId);
  const billingUrl = links.billingUrl ?? links.apiKeyUrl ?? null;
  const describeDestination = (name: string) => {
    if (handoffRequired && !effectivePool) return t("accountChoice.predicted", { name });
    if (agent?.accountTransfer && !reviewRequired) return t("accountChoice.pendingHandoff", { name });
    return name;
  };
  const selectedLogin = destination && "lastAccountSummary" in destination ? destination.lastAccountSummary : native;
  // A quota refresh can block the next assignment while the current turn is still billed.
  const activeCharge =
    (agent?.state === "running" || agent?.state === "waiting") &&
    !invalidRule &&
    !preview?.review &&
    preview?.leased?.billing === "metered" &&
    leasedTarget?.kind === "host_credential" &&
    history?.reference === leasedTarget.credentialId &&
    history.revision === preview.leased.revision &&
    history.lease?.poolId === effectivePool?.id &&
    history.lease?.memberId === preview.leased.member.id;
  const nextCharge =
    unresolvedPool && effectivePool && preview
      ? poolChargeWarning(t, effectivePool, preview)
      : customCredential
        ? credentialRisk(t, customCredential)
        : accountRisk(t, selectedLogin);
  const billingNotice = activeCharge ? t("accountChoice.cost") : nextCharge;
  const accountName = destination
    ? "name" in destination
      ? destination.name
      : destination.label
    : native && nativeAccountLabel(native, nativeAccounts);
  const sendDestination =
    activePoolMemberLabel && accountName && activePoolMemberLabel !== accountName
      ? [activeLabel, accountName].join(" · ")
      : activeLabel;

  return {
    inheritedTarget: effBinding?.target,
    hostKey,
    execRawId,
    exec: exec ?? null,
    isolatedProfile,
    isolatedProfileName,
    loginProfileId,
    customCredential,
    billingNotice,
    sendDestination,
    billingSummary:
      billingNotice ??
      t(selectedLogin?.authKind === "subscription_oauth" ? "accountAction.subscription" : "accountAction.costUnknown"),
    destinationKey: JSON.stringify([
      hostKey,
      execRawId,
      agent?.model,
      rule,
      effectivePool?.configRevision,
      selected?.member.id,
      target,
      destination?.configRevision,
      native && [nativeIdentity(native), native.stableIdentity],
      selectedLogin?.authKind,
      sendDestination,
      billingNotice,
      agent?.accountTransfer,
      agent?.accountHistory?.subject,
      agent?.accountHistory?.revision,
    ]),
    usesSharedLogin,
    independentCredential:
      !reviewRequired && !handoffRequired && hasIndependentCredential(exec, target, matchingCredentials, agent?.model),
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
    defaultScope: defaultScopeLabel(t, effBinding?.inheritAuth ? undefined : effBinding?.scope),
    hasKnownDefaultAccount,
    activeLabel: describeDestination(activeLabel),
    menuSummary: describeDestination(menuSummary),
    hasExplicitOverride,
    canSwitch,
    billingUrl,
  };
}

export function hasAccountSwitchAccess(capabilities: readonly DeviceCapability[] | null | undefined) {
  return !capabilities || (capabilities.includes("operate") && capabilities.includes("admin"));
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
  const canRun = (opts?.canRun ?? true) && !agent.nativeSubagent && hasAccountSwitchAccess(source?.capabilities);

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
  opts?: { onSwitched?: (transferCommandId?: string) => void },
): Promise<boolean> {
  const latest = api.host.getState().agents.find((x) => x.id === agent.id);
  if (!latest) return false;
  const auth = resolveAgentAuthFromApi(api, latest);
  if (!auth.canSwitch || !auth.exec?.accountRoutingVersion || !auth.exec.accountLifecycle?.reviewedBindings)
    return false;
  const scope = accountDraftScope(api.host, latest.workspaceId);
  const history = latest.accountHistory;
  const rule = nextOverride ?? auth.inheritedTarget;
  const invalidProfile = (state: ResolvedAgentAuth) =>
    rule?.kind === "isolated_profile" &&
    state.exec?.accountLifecycle?.pooledReadiness === true &&
    !choiceLabel(api.t, rule, state.exec, state.matchingProfiles, state.matchingCredentials, state.matchingPools);
  if (invalidProfile(auth)) {
    api.overlays.toast(api.t("accountChoice.drift"), { kind: "err" });
    return false;
  }
  const pool = rule?.kind === "account_pool" && auth.matchingPools.find((item) => item.id === rule.poolId);
  const workspace = api.host.getState().workspaces.find((item) => item.id === latest.workspaceId);
  const plan = pool
    ? planAccountPool(pool, {
        now: Date.now(),
        model: latest.model,
        workspaceId: unscopeIdentifier(latest.workspaceId),
        projectId: workspace?.projectId ? unscopeIdentifier(workspace.projectId) : undefined,
        profile: (id) => auth.matchingProfiles.find((item) => item.id === id),
        credential: (id) => auth.matchingCredentials.find((item) => item.id === id),
        native: auth.activeNativeAccount,
      })
    : null;
  // Changing rules with history requires a concrete transfer destination.
  // A fresh conversation can still select the pool itself.
  const selected = history ? plan?.predicted : plan?.selected;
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
  const nativeSubject =
    history && !destination
      ? !nextOverride && auth.usesSharedLogin
        ? currentSharedSubject(auth.execRawId, auth.exec)
        : nativeAccountSubject(auth.execRawId, nativeSelection(auth.exec, target), target?.kind === "native_account")
      : null;
  const transfer =
    history &&
    (rawExecutorKey(history.executor) !== auth.execRawId || destinationChanged(history, destination, nativeSubject));
  let transferConsent: import("@ramulus/core").CommandOf<"agent.configure">["transferConsent"];
  if (transfer) {
    const login = destination && ("lastAccountSummary" in destination ? destination.lastAccountSummary : destination);
    const verified =
      destination &&
      ("lastAccountSummary" in destination
        ? destination.lastAccountSummary?.stableIdentity
        : destination.kind !== "custom_gateway" && destination.provider !== "magpie");
    const organization = verified && login?.organizationId && accountDigest([login.provider, login.organizationId]);
    if (
      !history.organization ||
      !destination?.configRevision ||
      organization !== history.organization ||
      rawExecutorKey(history.executor) !== auth.execRawId
    ) {
      if (
        await api.overlays.confirm({
          title: api.t("accountChoice.org"),
          body: api.t("accountChoice.noTransfer"),
          ok: api.t("accountChoice.newChat"),
          focusCancel: true,
        })
      )
        api.actions.newAgent(latest.workspaceId, { blank: true });
      return false;
    }
    const destinationLabel = "name" in destination ? destination.name : destination.label;
    if (
      !(await api.overlays.confirm({
        title: api.t("accountAction.prepareTitle"),
        body: handoffDescription(
          api.t("accountAction.prepareBody", {
            name: [displayLabel ?? auth.defaultDetail, selected && destinationLabel].filter(Boolean).join(" · "),
          }),
          "kind" in destination ? credentialSummary(api.t, destination) : undefined,
        ),
        ok: api.t("accountAction.prepare"),
        focusCancel: true,
      }))
    )
      return false;
    transferConsent = { from: history.subject, toReference: destination.id, toRevision: destination.configRevision };
  }
  const current = api.host.getState().agents.find((item) => item.id === latest.id);
  const currentAuth = current && resolveAgentAuthFromApi(api, current);
  if (
    !current ||
    !currentAuth?.canSwitch ||
    !currentAuth.exec?.accountLifecycle?.reviewedBindings ||
    invalidProfile(currentAuth) ||
    accountDraftScope(api.host, current.workspaceId) !== scope ||
    currentAuth.destinationKey !== auth.destinationKey ||
    current.executor !== latest.executor ||
    current.updatedAt !== latest.updatedAt
  ) {
    api.overlays.toast(api.t("accountChoice.drift"), { kind: "err" });
    return false;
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
  opts?.onSwitched?.(transferConsent ? r.receipt?.commandId : undefined);
  return true;
}

function menuLocale() {
  return (typeof document !== "undefined" && document.documentElement.lang) || "en";
}

function recordedRouteLabel(attempt: TurnAccountAttempt, auth: ResolvedAgentAuth | null, t: T) {
  if (attempt.route === "native_default") return t("accountChoice.sharedLogin");

  // A current login or a same-ID target of a different kind cannot identify a past dispatch.
  const unchanged = (entry: AgentProfile | HostCredential) =>
    Boolean(attempt.revision) && entry.id === attempt.reference && entry.configRevision === attempt.revision;
  if (attempt.route === "isolated_profile") return auth?.matchingProfiles.find(unchanged)?.name;
  if (attempt.route === "gateway" || attempt.route === "host_credential") {
    const gateway = attempt.route === "gateway";
    const credential = auth?.matchingCredentials.find((entry) => unchanged(entry) && isGateway(entry) === gateway);
    if (!gateway) return credential?.label;
    const route = credential && t("newAgent.authOverrideCred", { name: credential.label });
    return [t("accountChoice.gateway"), route].filter(Boolean).join(" · ");
  }
  return undefined;
}

export function accountAttemptItems(
  attempts: readonly TurnAccountAttempt[],
  auth: ResolvedAgentAuth | null,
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
    const submitted = attempt.submitted !== false;
    const route = submitted ? recordedRouteLabel(attempt, auth, t) : undefined;
    const name = submitted ? (route ?? t("accountChoice.hidden")) : t("accountChoice.messageNotSent");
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
        route ? t("accountChoice.hidden") : null,
        time,
        attempt.source === "native" && attempt.route === "native_default" ? null : t(scope[attempt.source]),
        reason,
        submitted && attempt.billing === "metered" ? t("accountChoice.cost") : null,
      ]
        .filter(Boolean)
        .join(" · "),
      disabled: true,
    };
  });
}

/** Message menus refer to that exact turn. A paged window does not establish the latest turn. */
export function accountHistoryMenuItem(
  api: ShellApi,
  agent: Agent,
  auth: ResolvedAgentAuth,
  turnId?: string,
): MenuItem | null {
  if (agent.nativeSubagent) return null;
  const view = api.host.getState().conversations?.[agent.id];
  if (!view || (!turnId && view.hasNewer)) return null;
  const turn = turnId ? view.turns.find((item) => item.id === turnId) : view.turns.at(-1);
  if (!turn?.accountAttempts?.length || turn.agentId !== agent.id) return null;
  const source = api.host.directory?.sourceForWorkspace(agent.workspaceId);
  const canNameRoute =
    (!turn.executor || turn.executor === agent.executor) &&
    (!api.host.directory ||
      (source?.key === auth.hostKey && (!source.capabilities || source.capabilities.includes("admin"))));
  const history = accountAttemptItems(turn.accountAttempts, canNameRoute ? auth : null, api.t, menuLocale());
  return { label: api.t("accountChoice.history"), icon: "clock", sub: history.at(-1)?.label ?? "", submenu: history };
}

/** Reading a recorded route never grants access to the account picker. */
export function agentAccountMenuItem(
  api: ShellApi,
  agent: Agent,
  auth: ResolvedAgentAuth,
  opts?: { onOpenAccounts: () => void },
): MenuItem | null {
  if (!auth.canSwitch) return accountHistoryMenuItem(api, agent, auth);
  return {
    label: api.t("newAgent.authOverride"),
    icon: "key",
    r: auth.menuSummary,
    submenu: () => buildAgentAuthMenuItems(api, agent, auth, opts),
  };
}

export function buildAgentAuthMenuItems(
  api: ShellApi,
  agent: Agent,
  auth: ResolvedAgentAuth,
  opts?: {
    noAlternatesFallback?: boolean;
    forRecovery?: boolean;
    onSwitched?: (transferCommandId?: string) => void;
    onOpenAccounts?: () => void;
  },
): MenuItem[] {
  const t = api.t;
  const openAccounts = opts?.onOpenAccounts ?? (() => openAccountsSettingsPage(api));
  const curOverride = agent.authBindingOverride ?? null;
  const targetClient = api.host.directory?.clientForHost?.(auth.hostKey) ?? api.host.client;
  const forRecovery = Boolean(opts?.forRecovery);
  const scope = accountDraftScope(api.host, agent.workspaceId);
  const newBlank = () => api.actions.newAgent(agent.workspaceId, { blank: true });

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
      ...(agent.accountHistory ? [{ label: t("accountChoice.newChat"), icon: "plus" as const, run: newBlank }] : []),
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
  const requireIndependent = auth.exec?.accountLifecycle?.pooledReadiness === true;
  let recommended: AccountSummary | AgentProfile | undefined;
  if (forRecovery) {
    const current = curOverride ?? auth.inheritedTarget;
    const bestNative = auth.exec?.auth?.canPinAccount
      ? sortedNative.find((account) => {
          if (current?.kind === "native_account" && matchesNativeTarget(current, account)) return false;
          if ((!current || current.kind === "native_default") && account.isActive) return false;
          return acctHealthRank(account) === 2;
        })
      : null;
    const bestProfile = sortedProfiles.find(
      (p) =>
        !(current?.kind === "isolated_profile" && current.profileId === p.id) &&
        !profileLoginIssue(t, p, requireIndependent, now) &&
        acctHealthRank(p.lastAccountSummary, p) === 2,
    );
    recommended = bestNative ?? bestProfile;
  }

  const items: MenuItem[] = [];
  const locale = menuLocale();
  const state = api.host.getState();
  const busy = ["running", "pending", "waiting", "unknown"].includes(agent.state);
  const supported = auth.exec?.accountRoutingVersion && auth.exec.accountLifecycle?.reviewedBindings === true;
  const available = Boolean(supported && auth.canSwitch && !busy);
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
  const history = accountHistoryMenuItem(api, agent, auth);
  if (!supported) items.push({ label: t("accountChoice.upgrade"), disabled: true });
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
              ? t("accountAction.history")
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
          if (!available || !plan.selected) return;
          if (
            needsConsent &&
            !(await api.overlays.confirm({
              title: t("accountAction.prepareTitle"),
              body: handoffDescription(
                t("accountAction.prepareBody", {
                  name: credential && credential.label !== label ? [label, credential.label].join(" · ") : label,
                }),
                candidate?.billing === "metered" ? t("accountChoice.cost") : undefined,
              ),
              ok: t("accountAction.prepare"),
              focusCancel: true,
            }))
          )
            return;
          const latest = api.host.getState().agents.find((item) => item.id === agent.id);
          const current = latest && resolveAgentAuthFromApi(api, latest);
          if (
            !latest ||
            accountDraftScope(api.host, latest.workspaceId) !== scope ||
            latest.updatedAt !== agent.updatedAt ||
            !current?.canSwitch ||
            !current.exec?.accountLifecycle?.reviewedBindings ||
            current.destinationKey !== auth.destinationKey
          ) {
            api.overlays.toast(t("accountChoice.drift"), { kind: "err" });
            return;
          }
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
          opts?.onSwitched?.(needsConsent ? r.receipt?.commandId : undefined);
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
  const anonymousDefault = !auth.hasKnownDefaultAccount && !auth.invalidDefault;
  items.push({
    label: anonymousDefault
      ? t("newAgent.authOverrideDefault")
      : t("newAgent.authEffectiveDefault", { detail: auth.defaultDetail }),
    icon: "key",
    sub: anonymousDefault ? auth.defaultScope : defaultOption.summary,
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
      const acctLabel = nativeAccountLabel(acct, auth.nativeAccounts);
      const isRec = recommended === acct;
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
          if (!available) return;
          if (canPin) {
            await applyAgentAuthOverride(api, agent, nativeTarget(acct), acctLabel, opts);
          } else if (auth.exec) {
            if (await switchSharedLogin(api, auth.hostKey, auth.exec, auth.execRawId, acct, agent.workspaceId))
              opts?.onSwitched?.();
          }
        },
      });
    }
  }

  if (sortedProfiles.length > 0) {
    items.push({ sep: true });
    for (const p of sortedProfiles) {
      const isRec = recommended === p;
      const statusTag = profileLoginIssue(t, p, requireIndependent, now);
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
        disabled: !available || Boolean(statusTag),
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

  const actions: MenuItem[] = [];
  if (history?.submenu) actions.push({ label: t("accountChoice.history"), icon: "clock", submenu: history.submenu });
  if (agent.accountHistory && (auth.reviewRequired || agent.accountTransfer || forRecovery))
    actions.push({
      label: t("accountChoice.newChat"),
      icon: "plus",
      run: newBlank,
    });
  const current = items.find((item) => item.checked);
  if (current && !forRecovery) delete current.run;
  return accountMenuItems(t, openAccounts, items, actions);
}
