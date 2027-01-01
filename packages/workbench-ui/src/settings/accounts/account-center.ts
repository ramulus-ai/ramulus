import {
  type AccountSummary,
  type AgentProfile,
  type ExecutorInfo,
  getProviderCatalogEntry,
  type HostCredential,
  isExecutorCompatibleWithProvider,
  quotaHeadroom,
  type UsageExecutorQuota,
  unscopeIdentifier,
} from "@ramulus/core";
import type { ChangeEvent, KeyboardEvent } from "react";
import { accountLimits, accountStatus, matchesProfileAccount, nativeQuotaKey } from "./account-quotas.ts";

export function accountSearchProps(value: string, onChange: (query: string) => void) {
  return {
    type: "search",
    "data-escape-clear": "",
    value,
    onChange: (event: ChangeEvent<HTMLInputElement>) => onChange(event.currentTarget.value),
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Escape" || !value || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onChange("");
    },
  };
}

export interface AccountRow {
  key: string;
  service: string;
  provider: string;
  serviceName: string;
  endpoint: string;
  name: string;
  organization: string;
  executor: ExecutorInfo | undefined;
  account?: AccountSummary | undefined;
  profile?: AgentProfile;
  credential?: HostCredential;
  quota?: UsageExecutorQuota | undefined;
  gateway: boolean;
  paid: boolean;
  active: boolean;
  incorrect: boolean;
  exhausted: boolean;
  attention: boolean;
}

export function safeEndpoint(value: string | null | undefined) {
  if (!value) return "";
  try {
    const endpoint = new URL(value);
    return ["http:", "https:"].includes(endpoint.protocol) ? endpoint.origin : "";
  } catch {
    return "";
  }
}

export function accountRows(
  executors: readonly ExecutorInfo[],
  profiles: readonly AgentProfile[],
  credentials: readonly HostCredential[],
  readings: readonly UsageExecutorQuota[] | null,
  now = Date.now(),
) {
  const rows: AccountRow[] = [];
  const quotas = readings ?? [];
  const magpieOrigin = safeEndpoint(getProviderCatalogEntry("magpie")?.defaultBaseUrl);
  const consumed = new Set<UsageExecutorQuota>();
  const profileQuotas = new Map(
    quotas
      .filter((item) => item.profileId && item.source !== "gateway_live")
      .map((item) => [JSON.stringify([item.executor, item.profileId]), item]),
  );
  const vaultQuotas = new Map(quotas.filter((item) => item.source === "host_vault").map((item) => [item.id, item]));
  const nativeQuotas = new Map<string, UsageExecutorQuota | undefined>();
  for (const item of quotas) {
    const identity = nativeQuotaKey(item);
    if (!identity) continue;
    const key = JSON.stringify([item.executor, identity]);
    nativeQuotas.set(key, nativeQuotas.has(key) ? undefined : item);
  }
  const duplicates = new Map<string, number>();
  const external = executors.filter((executor) => executor.kind === "external");
  const byExecutor = new Map(external.map((executor) => [unscopeIdentifier(executor.id), executor]));
  const push = (input: Pick<AccountRow, "key" | "executor" | "profile" | "credential" | "account" | "quota">) => {
    const { executor, profile, credential, account, quota } = input;
    if (quota) consumed.add(quota);
    const provider =
      credential?.provider ??
      account?.provider ??
      quota?.provider ??
      profile?.executor ??
      quota?.executor ??
      executor?.id ??
      "";
    const endpoint = safeEndpoint(credential?.baseUrl ?? account?.endpoint ?? quota?.gateway?.origin);
    const gateway =
      quota?.source === "gateway_live" ||
      credential?.kind === "custom_gateway" ||
      account?.authKind === "custom_gateway" ||
      provider === "magpie" ||
      (Boolean(account && endpoint) && endpoint === magpieOrigin);
    const organization =
      account?.orgOrWorkspace ?? quota?.orgOrWorkspace ?? account?.organizationId ?? quota?.organizationId ?? "";
    const serviceName =
      getProviderCatalogEntry(provider)?.name ?? (provider === "firstParty" && executor ? executor.name : provider);
    const name =
      profile?.name ||
      credential?.label ||
      account?.displayName ||
      account?.email ||
      quota?.accountLabel ||
      quota?.email ||
      executor?.name ||
      serviceName;
    const service = JSON.stringify([
      provider,
      endpoint,
      account?.organizationId ?? credential?.organizationId ?? quota?.organizationId ?? null,
      quota?.gateway?.key ?? quota?.gatewayLabel,
    ]);
    const paid = credential?.kind === "api_key" || account?.authKind === "api_key" || quota?.authKind === "api_key";
    const limits = accountLimits(account, readings === null ? null : quota, profile);
    const login = accountStatus(account, profile, now);
    const status = limits === quota ? (quota?.status ?? login) : login;
    const headroom = quotaHeadroom(limits ?? null, now);
    const incorrect = login === "invalid" || login === "expired" || status === "expired" || status === "error";
    const exhausted = !incorrect && (headroom.exhausted || (!headroom.expired && status === "rate_limited"));
    const attention =
      incorrect ||
      exhausted ||
      headroom.expired ||
      status === "unknown" ||
      Boolean(credential && credential.verifyStatus !== "ok") ||
      Boolean(profile && !account) ||
      executor?.readiness.status === "not-installed";
    rows.push({
      ...input,
      service,
      provider,
      serviceName,
      endpoint,
      organization,
      name,
      gateway,
      paid,
      incorrect,
      exhausted,
      attention,
      active: Boolean(
        (account?.isActive && !profile) ||
          credential?.usedBy.some((ref) => ref.dependency === "running" || (!ref.dependency && ref.kind !== "mcp")),
      ),
    });
  };
  for (const profile of profiles) {
    const quota = profileQuotas.get(JSON.stringify([profile.executor, profile.id]));
    if (quota) consumed.add(quota);
    push({
      key: `profile:${profile.id}`,
      profile,
      executor: byExecutor.get(profile.executor),
      account: profile.lastAccountSummary ?? undefined,
      quota: quota && matchesProfileAccount(quota, profile.lastAccountSummary, profile) ? quota : undefined,
    });
  }
  for (const executor of external) {
    const accounts = executor.auth?.accounts ?? [];
    const unique = new Set<string>();
    const ambiguous = new Set<string>();
    for (const account of accounts) {
      const key = nativeQuotaKey(account);
      if (!key) continue;
      if (unique.has(key)) ambiguous.add(key);
      unique.add(key);
    }
    for (const account of accounts) {
      const key = nativeQuotaKey(account);
      const quota =
        key && !ambiguous.has(key)
          ? nativeQuotas.get(JSON.stringify([unscopeIdentifier(executor.id), key]))
          : undefined;
      const identity = JSON.stringify([
        executor.id,
        account.provider,
        account.id,
        account.workspaceAccountId,
        account.organizationId,
      ]);
      const occurrence = duplicates.get(identity) ?? 0;
      duplicates.set(identity, occurrence + 1);
      push({ key: `${identity}:${occurrence}`, executor, account, quota });
    }
  }
  for (const credential of credentials) {
    if (credential.kind === "mcp_secret") continue;
    const executor = external.find(
      (item) =>
        item.readiness.status !== "not-installed" &&
        isExecutorCompatibleWithProvider(
          unscopeIdentifier(item.id),
          credential.provider,
          credential.kind,
          credential.baseUrl,
        ),
    );
    push({
      key: `credential:${credential.id}`,
      executor,
      credential,
      quota: vaultQuotas.get(`vault:${credential.id}`),
    });
  }
  for (const quota of quotas) {
    if (!consumed.has(quota)) push({ key: `quota:${quota.id}`, executor: byExecutor.get(quota.executor), quota });
  }
  return rows;
}
