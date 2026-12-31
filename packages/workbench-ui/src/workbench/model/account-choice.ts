import { cacheScopeKey, type HostStore } from "@ramulus/client";
import {
  type AccountCandidate,
  type AccountPool,
  type AccountPoolMember,
  type AccountSummary,
  type Agent,
  type AgentAuthOverride,
  type AgentProfile,
  type ExecutorBindingScope,
  type ExecutorBindingTarget,
  type ExecutorInfo,
  effectiveAccountBinding,
  getProviderCatalogEntry,
  type HostCredential,
  previewAccountPool,
  quotaHeadroom,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { formatUserError } from "../../errors.ts";
import type { T } from "../../i18n.tsx";
import { safeEndpoint } from "../../settings/accounts/account-center.ts";
import { accountStatus, exclusionLabel, quotaResetTime, quotaSummary } from "../../settings/accounts/account-quotas.ts";
import type { ShellApi } from "../../shell/api.ts";
import type { MenuItem } from "../../ui/overlays.tsx";

export function accountMenuItems(t: T, openAccounts: () => void, items: MenuItem[]): MenuItem[] {
  const current = items.find((item) => item.checked);
  const choices = items.filter((item) => item !== current);
  const menu: MenuItem[] = [];
  if (choices.filter((item) => item.label).length >= 8) {
    menu.push({
      search: {
        label: t("accountChoice.search"),
        placeholder: t("accountChoice.find"),
        empty: t("accountChoice.empty"),
      },
    });
  }
  if (current) menu.push({ ...current, sheetAutoFocus: true });
  menu.push(
    { label: t("hostAccess.cap.manage_auth"), icon: "key", run: openAccounts, sheetAutoFocus: !current },
    { sep: true },
    ...choices,
  );
  return menu;
}

export function accountDraftAuthority(host: HostStore, workspaceId: string) {
  const scope = host.scopeForResource?.(workspaceId);
  const source = host.directory?.sourceForWorkspace(workspaceId);
  return scope ? cacheScopeKey(scope) : (source?.reference ?? host.getState().host?.id);
}

export function accountDraftScope(host: HostStore, workspaceId: string) {
  return JSON.stringify([workspaceId, accountDraftAuthority(host, workspaceId)]);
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

function isGateway(credential: HostCredential) {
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

function accountRisk(t: T, account: AccountSummary | null | undefined) {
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
  const quota = quotaSummary(t, locale, account?.rateLimits, model);
  return [
    account?.status === "rate_limited" && !quota.exhausted && t("accounts.statusRateLimited"),
    quota.text,
    quota.reset && t("accountChoice.reset", { time: quota.reset }),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function draftProfileOption(t: T, locale: string, profile: AgentProfile, model?: string | null) {
  if (profile.loginUnconfirmed) return { summary: t("accounts.profileUnconfirmed"), available: false };
  const account = profile.lastAccountSummary;
  if (!account) return { summary: t("accounts.vaultUnverified"), available: true };
  const status = accountStatus(account, profile);
  const organization = account.orgOrWorkspace;
  const identity = account.email ?? account.displayName;
  const issue =
    status === "expired" ? t("accounts.statusExpired") : status === "invalid" ? t("newAgent.authCredInvalid") : null;
  const summary = [
    organization && !profile.name.split(" · ").includes(organization) && organization,
    identity !== profile.name && identity,
    !issue && accountRisk(t, account),
    issue ?? choiceQuota(t, locale, account, model),
  ]
    .filter(Boolean)
    .join(" · ");
  return { summary, available: !issue };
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
      ? nativeAccountLabel(shared)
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
  return { summary, available: true, name: profile?.name ?? credential?.label, notice };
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

export function nativeAccountLabel(account: AccountSummary) {
  return [account.displayName ?? account.email ?? account.id, account.orgOrWorkspace ?? account.organizationId]
    .filter(Boolean)
    .join(" · ");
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
      ? nativeAccountLabel(account)
      : null;
  }
  const revisionMatches = (item: { configRevision?: string | undefined }) =>
    choice.expectedRevision === undefined || (item.configRevision ?? null) === choice.expectedRevision;
  if (choice.kind === "isolated_profile") {
    const profile = profiles.find((item) => item.id === choice.profileId);
    const status = accountStatus(profile?.lastAccountSummary, profile);
    return profile && revisionMatches(profile) && status !== "expired" && status !== "invalid"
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

export async function switchSharedLogin(
  api: ShellApi,
  hostKey: string,
  executor: ExecutorInfo,
  executorId: string,
  account: AccountSummary,
  workspaceId?: string | null,
): Promise<boolean> {
  const { t } = api;
  const source = api.host.getState().hostSources?.find((item) => item.key === hostKey);
  const client = api.host.directory ? api.host.directory.clientForHost?.(hostKey) : api.host.client;
  const status = accountStatus(account);
  if (
    !client?.agentAuth ||
    !executor.accountRoutingVersion ||
    !executor.auth?.canSwitchAccount ||
    status === "invalid" ||
    status === "expired" ||
    account.source !== "native_store" ||
    account.stableIdentity === false ||
    !account.id
  ) {
    api.overlays.toast(t("accountChoice.unavailable"), { kind: "err" });
    return false;
  }
  const current = executor.auth.accounts.filter((item) => item.isActive && item.source === "native_store");
  const target = nativeTarget(account);
  const label = nativeAccountLabel(account);
  const approved = await api.overlays.confirm({
    title: t("accountChoice.shared"),
    body: t("accountChoice.sharedBody", {
      host: source?.alias || source?.name || source?.host?.name || hostKey,
      executor: executor.name,
      from: current.map(nativeAccountLabel).join(" · ") || t("accountChoice.unknown"),
      to: label,
    }),
    ok: t("accountChoice.shared"),
  });
  if (!approved) return false;
  try {
    const result = await client.agentAuth.switchAccount(executorId, {
      accountId: account.id,
      provider: account.provider,
      ...(account.workspaceAccountId ? { workspaceAccountId: account.workspaceAccountId } : {}),
      expectedActiveAccountId: executor.auth.activeAccountId,
      expectedActiveOrganizationId: current[0]?.organizationId ?? null,
      organizationId: account.organizationId ?? null,
    });
    const active = result.executor?.auth?.accounts.filter(
      (item) => item.source === "native_store" && item.isActive && matchesNativeTarget(target, item),
    );
    if (!result.ok || active?.length !== 1) {
      api.overlays.toast(t("accountChoice.unconfirmed"), { kind: "err" });
      return false;
    }
    const state = api.host.directory ? api.host.directory.hostState?.(hostKey) : api.host.getState();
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
    api.overlays.toast(`${t("accountChoice.unconfirmed")} ${formatUserError(error, t)}`, { kind: "err" });
    return false;
  }
}
