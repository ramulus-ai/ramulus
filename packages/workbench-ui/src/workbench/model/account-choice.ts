import { CommandOutcomeUnknownError, cacheScopeKey, HostRequestError, type HostStore } from "@ramulus/client";
import {
  type AccountCandidate,
  type AccountPool,
  type AccountPoolMember,
  type AccountSummary,
  type Agent,
  type AgentAuthOverride,
  type AgentProfile,
  accountQuotaDenied,
  displayedLogin,
  type ExecutorBinding,
  type ExecutorBindingScope,
  type ExecutorBindingTarget,
  type ExecutorInfo,
  effectiveAccountBinding,
  getProviderCatalogEntry,
  type HostCredential,
  isVerifiedMeteredCredential,
  previewAccountPool,
  probesSharedLogin,
  quotaHeadroom,
  quotaWindowsForModel,
  supportsTargetedLogin,
  uniqueActiveAccount,
  unscopeIdentifier,
  verifiedNativePin,
  type Workspace,
} from "@ramulus/core";
import { formatUserError } from "../../errors.ts";
import type { T } from "../../i18n.tsx";
import { safeEndpoint } from "../../settings/accounts/account-center.ts";
import {
  accountLimits,
  accountReadScope,
  accountStatus,
  exclusionLabel,
  quotaResetTime,
  quotaSummary,
  remainingQuota,
} from "../../settings/accounts/account-quotas.ts";
import type { ShellApi } from "../../shell/api.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { loginActionError, loginActions } from "./login-action.ts";

export function accountMenuItems(
  t: T,
  openAccounts: () => void,
  items: MenuItem[],
  actions: MenuItem[] = [],
): MenuItem[] {
  const current = items.find((item) => item.checked);
  const choices = items.filter((item) => item !== current);
  const searchable = choices.filter((item) => item.label).length >= 8;
  const menu: MenuItem[] = [];
  if (searchable) {
    menu.push({
      search: {
        label: t("accountChoice.search"),
        placeholder: t("accountChoice.find"),
        empty: t("accountChoice.empty"),
      },
    });
  }
  const first = current ?? (choices[0]?.run && !choices[0].disabled ? choices[0] : undefined);
  const manage: MenuItem = {
    label: t("hostAccess.cap.manage_auth"),
    icon: "gear",
    run: openAccounts,
    sheetAutoFocus: !first,
  };
  if (current) menu.push({ ...current, sheetAutoFocus: true });
  // Keep management in reach above long lists. In a short picker, group
  // secondary actions below the options so the first row can resolve the issue.
  if (searchable) menu.push(manage, { sep: true });
  for (const item of choices) menu.push(item === first ? { ...item, sheetAutoFocus: true } : item);
  if (!searchable || actions.length) menu.push({ sep: true });
  menu.push(...actions);
  if (!searchable) menu.push(manage);
  return menu;
}

/** Keep a submit-time review in the current pane. Search stays first for large menus. */
export function openAccountReview(api: ShellApi, pane: HTMLElement, items: MenuItem[], reason?: string | null) {
  const { right, top } = pane.getBoundingClientRect();
  items.splice(items[0]?.search ? 1 : 0, 0, { group: reason || api.t("accountAction.reviewAccount") });
  api.overlays.menu(pane, items, { align: "end", cls: "wide", point: { x: right, y: Math.max(0, top) } });
}

export function accountDraftAuthority(host: HostStore, workspaceId: string) {
  const scope = host.scopeForResource?.(workspaceId);
  const source = host.directory?.sourceForWorkspace(workspaceId);
  return scope ? cacheScopeKey(scope) : (source?.reference ?? host.getState().host?.id);
}

export function accountDraftScope(host: HostStore, workspaceId: string) {
  return JSON.stringify([workspaceId, accountDraftAuthority(host, workspaceId)]);
}

/** Profile management keeps the full roster. Pickers need only accounts observed in the shared store.
 * The binding check also covers older Hosts that label a profile's CLI output as native. */
export function accountChoiceExecutor(
  executor: ExecutorInfo,
  bindings: readonly ExecutorBinding[],
  pools: readonly AccountPool[],
): ExecutorInfo {
  const auth = executor.auth;
  if (!auth) return executor;
  const id = unscopeIdentifier(executor.id);
  const binding = bindings.find((row) => row.executor === id && row.scope.kind === "executor_default");
  if (
    !auth.accounts.some((item) => item.source === "isolated_profile") &&
    probesSharedLogin(binding?.target, (key) => pools.find((pool) => pool.id === key && pool.executor === id))
  )
    return executor;
  const accounts = auth.accounts.filter((item) => item.source !== "native_store" && item.source !== "isolated_profile");
  return {
    ...executor,
    auth: {
      ...auth,
      accounts,
      activeAccountId: accounts.some((item) => item.isActive && item.id === auth.activeAccountId)
        ? auth.activeAccountId
        : null,
      canSwitchAccount: false,
      canPinAccount: false,
    },
  };
}

/** Filter out non-native observations before deciding whether the CLI has a choice to offer. */
export function nativeAccountChoices(exec: ExecutorInfo | null | undefined) {
  const auth = exec?.auth;
  if (!auth || (!auth.canPinAccount && !auth.canSwitchAccount)) return [];
  const accounts = auth.accounts.filter(
    (account) =>
      account.source === "native_store" &&
      account.id.trim() &&
      (auth.canPinAccount ? account.stableIdentity : account.stableIdentity !== false),
  );
  return auth.canPinAccount || accounts.length > 1 ? accounts : [];
}

export function sharedAccount(accounts: readonly AccountSummary[] | undefined) {
  const active = accounts?.filter((account) => account.isActive && account.source === "native_store");
  return active?.length === 1 ? (active[0] ?? null) : null;
}

export function defaultScopeLabel(t: T, scope: ExecutorBindingScope | undefined) {
  if (!scope) return t("accountChoice.sharedLogin");
  if (scope.kind === "workspace") return t("accounts.scopeWorkspace");
  if (scope.kind === "project") return t("accounts.scopeProject");
  return t("accounts.scopeDefault");
}

export function isGateway(credential: HostCredential) {
  return credential.kind === "custom_gateway" || credential.provider === "magpie";
}

export function credentialRisk(t: T, credential: HostCredential) {
  return t(isGateway(credential) ? "accountChoice.gateway" : "accountChoice.cost");
}

export function credentialSummary(t: T, credential: HostCredential) {
  return [
    credentialRisk(t, credential),
    isGateway(credential) && t("accountChoice.hidden"),
    t("accountChoice.unknownQuota"),
  ]
    .filter(Boolean)
    .join(" · ");
}

interface ChoiceContext {
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  workspace: Workspace | null | undefined;
  model: string | null | undefined;
  native: AccountSummary | null;
  nativeAccounts?: readonly AccountSummary[] | undefined;
  conversation?: Pick<Agent, "poolLease" | "accountTransfer"> | null | undefined;
}

const magpieOrigin = safeEndpoint(getProviderCatalogEntry("magpie")?.defaultBaseUrl);

export function accountRisk(t: T, account: AccountSummary | null | undefined) {
  if (!account) return null;
  if (
    account.authKind === "custom_gateway" ||
    account.provider === "magpie" ||
    (magpieOrigin && safeEndpoint(account.endpoint) === magpieOrigin)
  ) {
    return t("accountChoice.gateway");
  }
  return account.authKind === "api_key" ? t("accountChoice.cost") : null;
}

function accountNotice(t: T, account: AccountSummary | null | undefined, model?: string | null) {
  if (!account) return null;
  const { exhausted, remaining } = quotaHeadroom(account.rateLimits, Date.now(), model);
  const limit =
    exhausted && remaining === 0
      ? t("accountChoice.exhausted")
      : exhausted || account.status === "rate_limited"
        ? t("accounts.statusRateLimited")
        : null;
  return [accountRisk(t, account), limit].filter(Boolean).join(" · ") || null;
}

export function choiceQuota(t: T, locale: string, account: AccountSummary | null | undefined, model?: string | null) {
  const now = Date.now();
  const limits = accountLimits(account);
  const quota = quotaSummary(t, locale, limits, model, now);
  // Keep the limiting window first. A paired weekly or five-hour window can
  // reset independently, so give it its own remaining amount and local time.
  let paired: string | undefined;
  if (limits && limits.windows.length > 1 && quota.remaining !== null) {
    const { tightest } = quotaHeadroom(limits, now, model);
    const other = tightest?.label === "7-day window" ? "5-hour window" : "7-day window";
    // A model-specific aside must neither hide ordinary windows nor take the paired slot.
    const comparable = limits.windows.filter((item) => quotaHeadroom({ windows: [item] }, now, model).tightest);
    const window = quotaWindowsForModel(comparable, model).find((item) => item.label === other);
    if (window) {
      const detail = quotaSummary(t, locale, { windows: [window] }, model, now);
      if (detail.remaining !== null) {
        paired = [detail.text, detail.reset && t("accountChoice.reset", { time: detail.reset })]
          .filter(Boolean)
          .join(" · ");
      }
    }
  }
  return [
    accountRisk(t, account),
    account?.status === "rate_limited" && !quota.exhausted && t("accounts.statusRateLimited"),
    quota.text,
    quota.reset && t("accountChoice.reset", { time: quota.reset }),
    paired,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function profileLoginIssue(t: T, profile: AgentProfile, requireIndependent: boolean, now = Date.now()) {
  const account = profile.lastAccountSummary;
  if (profile.loginUnconfirmed) return t("accounts.profileUnconfirmed");
  const status = accountStatus(account, profile, now);
  if (status === "expired") return t("accounts.statusExpired");
  if (status === "invalid") return t("newAgent.authCredInvalid");
  if (!requireIndependent) return null;
  if (status === "rate_limited") return t("accounts.statusRateLimited");
  return profile.configRevision &&
    account?.stableIdentity &&
    account.id.trim() &&
    account.provider.trim() &&
    (status === "active" || status === "available")
    ? null
    : t("accounts.profileUnconfirmed");
}

export function draftProfileOption(
  t: T,
  locale: string,
  profile: AgentProfile,
  model?: string | null,
  requireIndependent = false,
) {
  const issue = profileLoginIssue(t, profile, requireIndependent);
  const account = profile.lastAccountSummary;
  if (issue && (profile.loginUnconfirmed || !account)) return { summary: issue, available: false };
  if (!account) return { summary: t("accounts.vaultUnverified"), available: true };
  const organization = account.orgOrWorkspace;
  const identity = account.email ?? account.displayName;
  const summary = [
    organization && !profile.name.split(" · ").includes(organization) && organization,
    identity !== profile.name && identity,
    issue ?? choiceQuota(t, locale, account, model),
  ]
    .filter(Boolean)
    .join(" · ");
  return { summary, available: !issue && !accountQuotaDenied(account, model, Date.now()) };
}

export function memberDetails(t: T, member: AccountPoolMember, context: ChoiceContext) {
  const target = member.target;
  const profile =
    target.kind === "isolated_profile" ? context.profiles.find((entry) => entry.id === target.profileId) : null;
  const credential =
    target.kind === "host_credential" ? context.credentials.find((entry) => entry.id === target.credentialId) : null;
  const shared = target.kind === "native_default" ? context.native : null;
  const label =
    member.label?.trim() ||
    profile?.name ||
    credential?.label ||
    (shared
      ? nativeAccountLabel(shared, context.nativeAccounts)
      : target.kind === "native_default"
        ? t("accountChoice.sharedLogin")
        : t("accountChoice.unavailable"));
  return { label, credential, account: profile?.lastAccountSummary ?? shared };
}

export function memberBlockReason(t: T, candidate: AccountCandidate, locale?: string) {
  const time =
    locale && candidate.resetAt && candidate.resetAt > Date.now() ? quotaResetTime(locale, candidate.resetAt) : null;
  if (candidate.excluded === "cooling_down" && time) return t("accounts.poolStatusCoolingDown", { time });
  if (candidate.excluded === "exhausted") {
    const reason = candidate.remaining !== 0 ? t("accounts.statusRateLimited") : t("accountChoice.exhausted");
    return time ? [reason, t("accountChoice.reset", { time })].join(" · ") : reason;
  }
  if (candidate.excluded === "paid_consent" || candidate.excluded === "scope") return t("accountChoice.review");
  return candidate.excluded ? exclusionLabel(candidate.excluded, t) : null;
}

export function poolChoicePreview(pool: AccountPool, context: ChoiceContext) {
  const { profiles, credentials, workspace, model, native, conversation } = context;
  const currentLease = conversation?.poolLease;
  const pending = conversation?.accountTransfer;
  const plan = previewAccountPool(pool, {
    now: Date.now(),
    model,
    native,
    currentLease,
    workspaceId: workspace ? unscopeIdentifier(workspace.id) : undefined,
    projectId: workspace ? unscopeIdentifier(workspace.projectId) : undefined,
    profile: (id) => profiles.find((entry) => entry.id === id),
    credential: (id) => credentials.find((entry) => entry.id === id),
  });
  const leased =
    currentLease && currentLease.poolId === pool.id
      ? plan.candidates.find(
          (entry) =>
            entry.member.id === currentLease.memberId &&
            entry.targetKey === currentLease.targetKey &&
            entry.revision === (currentLease.revision ?? null) &&
            entry.member.enabled &&
            entry.excluded !== "missing",
        )
      : null;
  const review = Boolean(
    (currentLease && !leased) ||
      (pending && (pending.poolRevision !== (pool.configRevision ?? null) || (currentLease && !plan.sticky))),
  );
  return { ...plan, leased, review };
}

// A tie never spans billing tiers. A possible paid backup must remain visible
// even when its source is not the first row in the local ordering.
export function poolChargeWarning(t: T, pool: AccountPool, plan: ReturnType<typeof poolChoicePreview>) {
  const mayCharge =
    plan.selected?.billing === "metered" ||
    plan.sources.some(
      ({ rateLimit, authFailure }) =>
        (pool.autoSwitchOnRateLimit && rateLimit.eligible.some((item) => item.billing === "metered")) ||
        (pool.autoSwitchOnAuthFailure && authFailure.eligible.some((item) => item.billing === "metered")),
    );
  return mayCharge ? t("accountChoice.cost") : null;
}

export function poolOption(t: T, locale: string, pool: AccountPool, context: ChoiceContext) {
  const plan = poolChoicePreview(pool, context);
  const candidate = plan.selected;
  if (!candidate || plan.review) {
    const enabled = plan.candidates.filter((entry) => entry.member.enabled);
    if (!enabled.length) return { summary: t("accounts.poolStatusDisabled"), available: false };
    if (plan.review) return { summary: t("accountChoice.review"), available: false };
    const blocked = plan.leased ? [plan.leased] : enabled;
    const next = blocked.reduce<AccountCandidate | null>((earliest, entry) => {
      if (entry.excluded !== "cooling_down" && entry.excluded !== "exhausted") return earliest;
      return entry.resetAt && entry.resetAt < (earliest?.resetAt ?? Infinity) ? entry : earliest;
    }, null);
    const reasons = new Set<string>();
    for (const entry of blocked) {
      if (entry !== next && entry.excluded === next?.excluded) continue;
      reasons.add(memberBlockReason(t, entry, locale) ?? t("accountChoice.review"));
    }
    if (enabled.some((entry) => entry.excluded === "transfer_consent")) reasons.add(t("accountChoice.needsConsent"));
    return { summary: [...reasons].join(" · "), available: false };
  }
  if (!plan.predicted) {
    // Eligibility does not depend on load. The member, reset time and backup
    // count can differ. Show only the common quota or the rotation rule.
    const notice = poolChargeWarning(t, pool, plan);
    const summary = [
      t("accountPoolRecovery.initial", { count: plan.eligible.length }),
      pool.strategy === "highest_headroom"
        ? remainingQuota(t, locale, candidate.remaining)
        : t("accounts.poolStrategyRoundRobin"),
      t(
        pool.autoSwitchOnRateLimit && plan.canSwitchOnRateLimit
          ? "accounts.poolAutoRateLimit"
          : "accountChoice.endsOnLimit",
      ),
      notice,
    ]
      .filter(Boolean)
      .join(" · ");
    return { summary, available: true, notice };
  }
  const pending = context.conversation?.accountTransfer;
  const { label, credential, account } = memberDetails(t, candidate.member, context);
  const backup = plan.backup;
  const paidBackup =
    !credential && backup?.eligible.some((item) => item.billing === "metered") ? t("accountChoice.cost") : null;
  const summary = [
    pending && plan.sticky
      ? t("accountChoice.pendingHandoff", { name: label })
      : plan.sticky
        ? [t("accountChoice.currentMember"), label].join(" · ")
        : t("accountChoice.predicted", { name: label }),
    credential ? credentialSummary(t, credential) : choiceQuota(t, locale, account, context.model),
    backup?.eligible.length
      ? t("accountChoice.backups", { count: backup.eligible.length })
      : backup?.candidates.some((item) => item.excluded === "transfer_consent")
        ? t(pending ? "accountChoice.confirmNextSwitch" : "accountChoice.needsConsent")
        : t("accountChoice.noBackup"),
    (!pool.autoSwitchOnRateLimit || !backup?.eligible.length) && t("accountChoice.endsOnLimit"),
    paidBackup,
    plan.sticky &&
      credential &&
      !pending &&
      plan.candidates.some(
        (item) => item.billing === "subscription" && (!item.excluded || item.excluded === "transfer_consent"),
      ) &&
      t("accountChoice.switchBack"),
  ]
    .filter(Boolean)
    .join(" · ");
  const notice = credential ? credentialRisk(t, credential) : (accountRisk(t, account) ?? paidBackup);
  return { summary, available: true, notice };
}

export function accountRulePreview(
  t: T,
  locale: string,
  scope: string | null,
  target: ExecutorBindingTarget | undefined,
  pools: readonly AccountPool[],
  context: ChoiceContext,
) {
  if (target?.kind === "account_pool") {
    const pool = pools.find((entry) => entry.id === target.poolId);
    const option = pool && poolOption(t, locale, pool, context);
    const detail = option?.summary ?? t("accountChoice.reselect");
    return {
      summary: [scope, detail].filter(Boolean).join(" · "),
      available: option?.available ?? false,
      name: pool?.name,
      notice: option?.available ? option.notice : detail,
    };
  }
  const profile =
    target?.kind === "isolated_profile" ? context.profiles.find((entry) => entry.id === target.profileId) : null;
  const credential =
    target?.kind === "host_credential" ? context.credentials.find((entry) => entry.id === target.credentialId) : null;
  const native =
    target?.kind === "native_account"
      ? context.nativeAccounts?.find((entry) => entry.source === "native_store" && matchesNativeTarget(target, entry))
      : !target || target.kind === "native_default"
        ? context.native
        : null;
  const organization = profile?.lastAccountSummary?.orgOrWorkspace;
  const summary = [
    scope,
    organization && !profile?.name.split(" · ").includes(organization) && organization,
    credential
      ? credentialSummary(t, credential)
      : choiceQuota(t, locale, profile?.lastAccountSummary ?? native, context.model),
    t(scope ? "accountChoice.endsOnLimit" : "accountChoice.fixed"),
  ]
    .filter(Boolean)
    .join(" · ");
  const notice = credential
    ? credentialRisk(t, credential)
    : profile && !profile.lastAccountSummary
      ? t("accounts.vaultUnverified")
      : accountNotice(t, profile?.lastAccountSummary ?? native, context.model);
  const available = !accountQuotaDenied(profile?.lastAccountSummary, context.model, Date.now());
  return { summary, available, name: profile?.name ?? credential?.label, notice };
}

/** A needs-login executor can still run a verified, independent login. */
export function hasIndependentCredential(
  executor: ExecutorInfo | null | undefined,
  login: ExecutorBindingTarget | null | undefined,
  credentials: readonly HostCredential[],
  model: string | null | undefined,
) {
  if (!executor?.accountLifecycle?.pooledReadiness) return false;
  if (login?.kind === "host_credential")
    return credentials.some((item) => item.id === login.credentialId && isVerifiedMeteredCredential(item));
  if (login?.kind !== "native_account") return false;
  const now = Date.now();
  const pin = verifiedNativePin(executor, login, now);
  return !!pin && !accountQuotaDenied(pin, model, now);
}

export function nativeTarget(account: AccountSummary): Extract<AgentAuthOverride, { kind: "native_account" }> {
  return {
    kind: "native_account",
    accountId: account.id,
    provider: account.provider,
    organizationId: account.organizationId ?? null,
    ...(account.workspaceAccountId ? { workspaceAccountId: account.workspaceAccountId } : {}),
  };
}

export function matchesNativeTarget(target: AgentAuthOverride | null | undefined, account: AccountSummary) {
  return (
    target?.kind === "native_account" &&
    target.accountId === account.id &&
    target.provider === account.provider &&
    (target.organizationId ?? null) === (account.organizationId ?? null) &&
    (target.workspaceAccountId ?? null) === (account.workspaceAccountId ?? null)
  );
}

export function nativeAccountLabel(
  account: AccountSummary,
  accounts: readonly AccountSummary[] = [],
  forConfirmation = false,
) {
  const name = (item: AccountSummary) => item.displayName || item.email || item.id;
  const scope = (item: AccountSummary) => item.orgOrWorkspace || item.organizationId || item.workspaceAccountId;
  const peers = accounts.filter(
    (item) => item.source === account.source && name(item) === name(account) && scope(item) === scope(account),
  );
  const provider = peers.filter((item) => item.provider === account.provider);
  const org = provider.filter((item) => (item.organizationId ?? null) === (account.organizationId ?? null));
  const workspace = org.filter((item) => (item.workspaceAccountId ?? null) === (account.workspaceAccountId ?? null));
  const parts = [
    forConfirmation && account.provider,
    name(account),
    scope(account),
    peers.length !== provider.length && account.provider,
    provider.length !== org.length && account.organizationId,
    (forConfirmation || org.length !== workspace.length) && account.workspaceAccountId,
    workspace.some((item) => item.id !== account.id) && account.id,
  ];
  return [...new Set(parts.filter(Boolean))].join(" · ");
}

export function choiceLabel(
  t: T,
  choice: AgentAuthOverride,
  executor: ExecutorInfo | null | undefined,
  profiles: readonly AgentProfile[],
  credentials: readonly HostCredential[],
  pools: readonly AccountPool[],
): string | null {
  if (!executor) return null;
  if (choice.kind === "native_account") {
    const matches = executor.auth?.accounts.filter(
      (account) => account.source === "native_store" && matchesNativeTarget(choice, account),
    );
    const account = matches?.length === 1 ? matches[0] : null;
    const status = accountStatus(account);
    return executor.auth?.canPinAccount &&
      account &&
      account.stableIdentity &&
      status !== "invalid" &&
      status !== "expired"
      ? nativeAccountLabel(account, executor.auth.accounts)
      : null;
  }
  const revisionMatches = (item: { configRevision?: string | undefined }) =>
    choice.expectedRevision === undefined || (item.configRevision ?? null) === choice.expectedRevision;
  if (choice.kind === "isolated_profile") {
    const profile = profiles.find((item) => item.id === choice.profileId);
    const requireIndependent = executor.accountLifecycle?.pooledReadiness === true;
    return profile && revisionMatches(profile) && !profileLoginIssue(t, profile, requireIndependent)
      ? t("newAgent.authOverrideProfile", { name: profile.name })
      : null;
  }
  if (choice.kind === "host_credential") {
    const credential = credentials.find((item) => item.id === choice.credentialId);
    return credential && revisionMatches(credential) && credential.verifyStatus !== "invalid"
      ? t("newAgent.authOverrideCred", { name: credential.label })
      : null;
  }
  const pool = pools.find((item) => item.id === choice.poolId);
  return pool && revisionMatches(pool) ? t("newAgent.authOverridePool", { name: pool.name }) : null;
}

function sharedLoginContext(host: HostStore, hostKey: string, executorId: string) {
  const { directory } = host;
  const root = host.getState();
  const source = directory ? root.hostSources?.find((item) => item.key === hostKey) : undefined;
  if (directory) {
    if (
      !source?.enabled ||
      !source.reference ||
      source.connection === "unauthorized" ||
      (source.authorization && source.authorization.expiresAt <= Date.now()) ||
      ((!source.local || source.capabilities) && !source.capabilities?.includes("admin"))
    )
      return null;
  } else if (hostKey !== "local" || !host.scopeForResource?.()) return null;

  const client = directory ? directory.clientForHost?.(hostKey) : host.client;
  const state = directory ? directory.hostState?.(hostKey) : root;
  if (!client?.agentAuth || !state || state.connection === "unauthorized") return null;
  const binding = state.executorBindings?.find(
    (row) => row.executor === executorId && row.scope.kind === "executor_default",
  );
  const live = state.connection === "live" && (!source || source.connection === "live");
  return { client, auth: client.agentAuth, source, state, binding, live, scope: accountReadScope(source, host) };
}

export async function switchSharedLogin(
  api: ShellApi,
  hostKey: string,
  executor: ExecutorInfo,
  executorId: string,
  account: AccountSummary,
  workspaceId?: string | null,
): Promise<boolean> {
  const { t, host } = api;
  const original = sharedLoginContext(host, hostKey, executorId);
  if (original?.auth.confirmLogin && !executor.accountLifecycle?.loginReceipt) {
    api.overlays.toast(t("accountChoice.upgrade"), { kind: "err" });
    return false;
  }
  const status = accountStatus(account);
  const current = uniqueActiveAccount(executor.auth);
  // A shortcut for the shared login must never follow a new default into a profile or vault.
  const login = current && displayedLogin(current, original?.binding, [], []);
  if (
    !original?.live ||
    !login ||
    !current ||
    !supportsTargetedLogin(executor) ||
    !executor.accountRoutingVersion ||
    !executor.auth?.canSwitchAccount ||
    status === "invalid" ||
    status === "expired" ||
    account.source !== "native_store" ||
    !account.stableIdentity ||
    !account.id
  ) {
    api.overlays.toast(t("accountChoice.unavailable"), { kind: "err" });
    return false;
  }
  const { source } = original;
  const hostName = source?.alias || source?.name || source?.host?.name || hostKey;
  const currentLocation = () => {
    if (api.host !== host) return null;
    const next = sharedLoginContext(host, hostKey, executorId);
    return next &&
      next.client === original.client &&
      next.scope === original.scope &&
      next.binding?.id === original.binding?.id &&
      (next.binding?.updatedAt ?? null) === login.review.expectedBindingRevision &&
      displayedLogin(current, next.binding, [], [])
      ? next
      : null;
  };
  const changed = () => {
    api.overlays.toast(t("accounts.profileAction.changed"), { kind: "err" });
    return false;
  };
  const target = nativeTarget(account);
  const describe = (item: AccountSummary) => nativeAccountLabel(item, executor.auth?.accounts, true);
  const actions = loginActions(api, original.client);
  const label = describe(account);
  const input = {
    profileId: null,
    accountId: target.accountId,
    provider: account.provider,
    workspaceAccountId: target.workspaceAccountId ?? null,
    organizationId: target.organizationId ?? null,
    expectedActiveAccountId: current.id,
    expectedActiveProvider: current.provider,
    expectedActiveOrganizationId: current.organizationId ?? null,
    expectedActiveWorkspaceAccountId: current.workspaceAccountId ?? null,
    review: login.review,
  };
  const approved = await api.overlays.confirm({
    title: t("accountChoice.shared"),
    body: t("accountChoice.sharedBody", {
      host: hostName,
      executor: executor.name,
      from: describe(current),
      to: label,
    }),
    ok: t("accountChoice.shared"),
  });
  if (!approved) return false;
  if (!currentLocation()?.live) return changed();
  try {
    const result = await actions
      .perform(executorId, "switch", (...options) => original.auth.switchAccount(executorId, input, ...options))
      .catch((error: unknown) => {
        if (
          error instanceof CommandOutcomeUnknownError ||
          (error instanceof HostRequestError && (error.code === "outcome_unknown" || error.code === "account_mismatch"))
        )
          return null;
        throw error;
      });
    const state = currentLocation()?.state;
    if (!state) return changed();
    const active = result?.executor?.id === executorId ? uniqueActiveAccount(result.executor.auth) : null;
    const reported = result?.actual;
    const different = reported && !matchesNativeTarget(target, reported) ? reported : null;
    if (
      !result?.ok ||
      different ||
      result.readback !== "observed" ||
      !active?.stableIdentity ||
      active.source !== "native_store" ||
      !matchesNativeTarget(target, active)
    ) {
      const other = active?.source === "native_store" && !matchesNativeTarget(target, active) ? active : null;
      const mismatch =
        result?.readback === "mismatch"
          ? (reported ?? other)
          : result?.readback === "observed"
            ? (different ?? other)
            : null;
      const check = await api.overlays.confirm({
        title: [t("accounts.profileProbe"), hostName, executor.name].join(" · "),
        body: mismatch
          ? t("accounts.profileAction.mismatch", { account: describe(mismatch) })
          : t("accountChoice.unconfirmed"),
        ok: t("accounts.profileProbe"),
      });
      if (!check) return false;
      if (!currentLocation()?.live) return changed();

      // A fresh observation describes the shared login now. It cannot confirm or replay the earlier switch.
      api.overlays.toast(t("recovery.checking"), { kind: "info" });
      const refreshed = host.directory
        ? await host.directory.refreshExecutor?.(hostKey, executorId)
        : await host.refreshExecutorModels?.(executorId);
      if (!currentLocation()?.live) return changed();
      const actual = refreshed?.id === executorId ? uniqueActiveAccount(refreshed.auth) : null;
      if (actual?.stableIdentity && actual.source === "native_store") {
        api.overlays.toast([t("accountChoice.sharedLogin"), describe(actual)].join(" · "), { kind: "info" });
      } else {
        api.overlays.toast(t("accountChoice.unconfirmed"), { kind: "err" });
      }
      return false;
    }
    const workspace = workspaceId && state?.workspaces.find((item) => item.id === unscopeIdentifier(workspaceId));
    const binding = workspace
      ? effectiveAccountBinding(state?.executorBindings ?? [], executorId, workspace.id, workspace.projectId)
      : null;
    const detail =
      binding && binding.target.kind !== "native_default"
        ? choiceLabel(
            t,
            binding.target,
            result.executor,
            state?.agentProfiles ?? [],
            state?.vaultCredentials ?? [],
            state?.accountPools ?? [],
          )
        : null;
    const message = [
      t("accountChoice.changed", { account: label }),
      detail && t("newAgent.authEffectiveDefault", { detail }),
    ];
    api.overlays.toast(message.filter(Boolean).join(" · "), { kind: "ok" });
    return true;
  } catch (error) {
    if (!currentLocation() || (error instanceof HostRequestError && error.code === "account_changed")) return changed();
    api.overlays.toast(loginActionError(error, t) ?? `${t("accountChoice.unconfirmed")} ${formatUserError(error, t)}`, {
      kind: "err",
    });
    return false;
  }
}
