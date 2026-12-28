import {
  type AgentAuthOverride,
  type AgentProfile,
  type ExecutorBindingScope,
  type ExecutorBindingTarget,
  type ExecutorInfo,
  effectiveAccountBinding,
  isExecutorCompatibleWithProvider,
  unscopeIdentifier,
} from "@ramulus/core";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon, ProviderLogo } from "../../icons.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { nativeTarget, switchSharedLogin } from "../../workbench/model/account-choice.ts";
import { type AccountPoolsSectionProps, openAccountPoolWizard } from "./AccountPoolsSection.tsx";
import { type AccountRow, accountRows, accountSearchProps } from "./account-center.ts";
import { accountLimits, quotaPercent, quotaSummary, quotaWindowLabel, remainingQuota } from "./account-quotas.ts";
import { GatewayRepair } from "./GatewayRepair.tsx";
import { useAccountClock } from "./use-account-clock.ts";
import "./account-center.css";

interface AccountCenterProps extends AccountPoolsSectionProps {
  hostKey: string;
  local: boolean;
  workspaceId: string | undefined;
  revealProfile: { id: string } | null;
  connected: boolean;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  canRefresh: boolean;
  probingProfileId: string | null;
  onProbe: (profile: AgentProfile) => void;
  onAddProfile: (executor?: string) => void;
  onAddCredential: () => void;
  onLogin: (row: AccountRow) => void;
  onChat: (executor: ExecutorInfo, target: AgentAuthOverride) => void;
  onEdit: (row: AccountRow) => void;
  onAdvanced: () => void;
}

export function AccountCenter(props: AccountCenterProps) {
  const {
    api,
    hostKey,
    executors,
    credentials,
    profiles,
    bindings,
    pools,
    workspaces,
    projects,
    targetClient,
    quotas,
    canAuth,
    connected,
    loading,
  } = props;
  const t = useT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "active" | "attention" | "paid">("all");
  const [service, setService] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  const revealed = useRef<AccountCenterProps["revealProfile"]>(null);
  const destination = useRef<HTMLElement>(null);
  const now = useAccountClock({ profiles, executors, quotas, pools });
  const rows = useMemo(
    () => accountRows(executors, profiles, credentials, quotas ?? [], now),
    [executors, profiles, credentials, quotas, now],
  );
  const workspace = workspaces.find((item) => item.id === unscopeIdentifier(props.workspaceId ?? ""));
  const services = new Map(
    rows.map((row) => [
      row.service,
      [row.serviceName, row.endpoint, row.organization, row.quota?.gatewayLabel].filter(Boolean).join(" · "),
    ]),
  );
  const selected = services.has(service) ? service : "";
  useEffect(() => {
    const requested = props.revealProfile;
    if (!requested || revealed.current === requested) return;
    const row = rows.find((item) => item.profile?.id === requested.id);
    if (!row) return;
    if (query || filter !== "all" || selected !== row.service) {
      setQuery("");
      setFilter("all");
      setService(row.service);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const target = destination.current;
      if (!target || target.closest("[inert]") || api.overlays.hasOverlay()) return;
      revealed.current = requested;
      target.scrollIntoView?.({ block: "nearest" });
      target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [api.overlays, props.revealProfile, rows, query, filter, selected]);
  const needle = query.trim().toLocaleLowerCase(locale);
  const scopes: { scope: ExecutorBindingScope; label: string }[] = [
    ...workspaces.map((item) => ({
      scope: { kind: "workspace" as const, workspaceId: item.id },
      label: `${t("history.seg.workspace")} · ${item.name}`,
    })),
    ...projects.map((item) => ({
      scope: { kind: "project" as const, projectId: item.id },
      label: `${t("history.seg.project")} · ${item.name}`,
    })),
    { scope: { kind: "executor_default" }, label: t("perm.source.executor") },
  ];
  const scopeName = (scope: ExecutorBindingScope) =>
    scopes.find((item) => JSON.stringify(item.scope) === JSON.stringify(scope))?.label ?? t("accountChoice.unknown");
  const bindingName = (target?: ExecutorBindingTarget) => {
    if (!target || target.kind === "native_default") return t("accounts.poolMemberNativeDefault");
    if (target.kind === "account_pool")
      return pools.find((item) => item.id === target.poolId)?.name ?? t("accountChoice.unknown");
    if (target.kind === "host_credential")
      return credentials.find((item) => item.id === target.credentialId)?.label ?? t("accountChoice.unknown");
    if (target.kind === "isolated_profile")
      return profiles.find((item) => item.id === target.profileId)?.name ?? t("accountChoice.unknown");
    return t("accountChoice.shared");
  };
  const isTarget = (row: AccountRow, target?: ExecutorBindingTarget) => {
    if (target?.kind === "host_credential") return target.credentialId === row.credential?.id;
    if (target?.kind === "isolated_profile") return target.profileId === row.profile?.id;
    return (!target || target.kind === "native_default") && !row.profile && Boolean(row.account?.isActive);
  };
  const rule = (row: AccountRow) =>
    effectiveAccountBinding(bindings, unscopeIdentifier(row.executor?.id ?? ""), workspace?.id, workspace?.projectId);
  const visible = rows.filter(
    (row) =>
      (!selected || row.service === selected) &&
      (filter === "all" || row[filter] || (filter === "active" && isTarget(row, rule(row)?.target))) &&
      (!needle ||
        [
          row.name,
          row.organization,
          row.serviceName,
          row.provider,
          row.endpoint,
          row.executor?.name,
          row.account?.email,
          row.quota?.email,
          row.quota?.gatewayLabel,
          row.credential?.hint,
        ].some((value) => value?.toLocaleLowerCase(locale).includes(needle))),
  );
  const openDefault = (anchor: HTMLElement, row: AccountRow, executor: ExecutorInfo) => {
    const client = targetClient.bindings;
    const executorId = unscopeIdentifier(executor.id);
    const target: ExecutorBindingTarget | null = row.profile
      ? { kind: "isolated_profile", profileId: row.profile.id }
      : row.credential
        ? { kind: "host_credential", credentialId: row.credential.id }
        : null;
    if (!target || !client || !executor.accountRoutingVersion) return;
    const options = scopes.map(({ scope, label }) => {
      const before = bindings.find(
        (binding) => binding.executor === executorId && JSON.stringify(binding.scope) === JSON.stringify(scope),
      );
      const remove = Boolean(before && isTarget(row, before.target));
      const parent =
        scope.kind === "workspace" ? workspaces.find((item) => item.id === scope.workspaceId)?.projectId : null;
      const inherited = effectiveAccountBinding(
        bindings.filter((binding) => binding !== before),
        executorId,
        null,
        parent,
      );
      const name = remove ? bindingName(inherited?.target) : row.name;
      const impact = `${bindingName(before?.target ?? inherited?.target)} → ${name}`;
      const unaffected = bindings.filter((item) => {
        if (item.executor !== executorId || item === before || item.scope.kind === "executor_default") return false;
        if (scope.kind === "executor_default") return true;
        const child = item.scope;
        return (
          scope.kind === "project" &&
          child.kind === "workspace" &&
          workspaces.some((entry) => entry.id === child.workspaceId && entry.projectId === scope.projectId)
        );
      });
      return {
        label,
        sub: remove ? `${t("accountChoice.inherit")} · ${name}` : impact,
        run: async () => {
          if (
            !(await api.overlays.confirm({
              title: impact,
              body: [
                t("accountChoice.impact", { scope: label, executor: executor.name }),
                !remove && (row.gateway ? t("accountChoice.gateway") : row.paid && t("accountChoice.cost")),
                unaffected.length > 0 &&
                  t("accountChoice.unchanged", { scopes: unaffected.map((item) => scopeName(item.scope)).join(" · ") }),
              ]
                .filter(Boolean)
                .join("\n"),
              ok: remove ? t("accountChoice.inherit") : t("accounts.profileBindDefault"),
            }))
          )
            return;
          try {
            if (remove && before) await client.remove(before.id, before.updatedAt);
            const after = remove
              ? null
              : await client.upsert({
                  executor: executorId,
                  scope,
                  target,
                  ...(before ? { customBinary: before.customBinary, envOverrides: before.envOverrides } : {}),
                  expectedRevision: before?.updatedAt ?? null,
                });
            api.overlays.toast(t("set.saved"), {
              kind: "ok",
              action: {
                label: t("common.undo"),
                run: () => {
                  const undo = before
                    ? client.upsert({
                        executor: executorId,
                        scope,
                        target: before.target,
                        customBinary: before.customBinary,
                        envOverrides: before.envOverrides,
                        expectedRevision: after?.updatedAt ?? null,
                      })
                    : after
                      ? client.remove(after.id, after.updatedAt)
                      : Promise.resolve();
                  void undo
                    .then(() => api.overlays.toast(t("set.saved"), { kind: "ok" }))
                    .catch((error) => api.overlays.toast(formatUserError(error, t), { kind: "err" }));
                },
              },
            });
          } catch (error) {
            api.overlays.toast(formatUserError(error, t), { kind: "err" });
          }
        },
      };
    });
    api.overlays.menu(anchor, options, { align: "end" });
  };
  const openBackup = (anchor: HTMLElement, executor: ExecutorInfo, row: AccountRow) => {
    const initialExecutor = unscopeIdentifier(executor.id);
    const preferred = row.profile
      ? { kind: "isolated_profile" as const, profileId: row.profile.id }
      : row.credential
        ? { kind: "host_credential" as const, credentialId: row.credential.id }
        : undefined;
    const options = {
      client: targetClient,
      executors,
      profiles,
      credentials,
      projects,
      workspaces,
      bindings,
      existingPools: pools,
      initialExecutor,
      ...(preferred ? { preferred } : {}),
    };
    const matching = pools.filter((pool) => pool.executor === initialExecutor);
    if (!matching.length) return openAccountPoolWizard(api, options);
    api.overlays.menu(anchor, [
      ...matching.map((existing) => ({
        label: existing.name,
        sub:
          bindings
            .filter(({ target }) => target.kind === "account_pool" && target.poolId === existing.id)
            .map(({ scope }) => scopeName(scope))
            .join(" · ") || t("accountChoice.saveOnly"),
        run: () => openAccountPoolWizard(api, { ...options, existing }),
      })),
      { label: t("accounts.poolWizardTitleNew"), icon: "plus", run: () => openAccountPoolWizard(api, options) },
    ]);
  };
  const chooseExecutor = (anchor: HTMLElement, row: AccountRow, action: (item: ExecutorInfo) => void) => {
    const credential = row.credential;
    if (!credential) {
      if (row.executor) action(row.executor);
      return;
    }
    const compatible = executors.filter(
      (item) =>
        item.kind === "external" &&
        item.readiness.status !== "not-installed" &&
        item.accountRoutingVersion &&
        isExecutorCompatibleWithProvider(unscopeIdentifier(item.id), credential.provider, credential.kind),
    );
    api.overlays.menu(
      anchor,
      compatible.map((item) => ({
        label: item.name,
        sub: t(row.gateway ? "accountChoice.gateway" : "accountChoice.cost"),
        run: () => action(item),
      })),
    );
  };
  const addOptions: MenuItem[] = executors
    .filter(
      (item) =>
        item.kind === "external" &&
        item.readiness.status !== "not-installed" &&
        (item.auth?.supportsIsolatedProfiles || item.manifest?.supportsIsolatedProfiles),
    )
    .map((item) => ({
      label: item.name,
      sub: t("accounts.poolMemberProfile"),
      run: () => props.onAddProfile(unscopeIdentifier(item.id)),
    }));
  if (targetClient.vault) addOptions.push({ label: t("accounts.vaultAdd"), icon: "key", run: props.onAddCredential });
  addOptions.push({
    label: t("agents.store.installSectionTitle"),
    icon: "plus",
    run: () => api.openSettings("agents"),
  });
  return (
    <section className="account-center" aria-label={t("accountChoice.services")}>
      <div className="account-center-tools account-center-top">
        <label className="account-center-search">
          <Icon name="search" cls="sm" />
          <input
            ref={search}
            aria-label={t("accountChoice.search")}
            aria-controls={listId}
            {...accountSearchProps(query, setQuery)}
            placeholder={t("accountChoice.find")}
          />
        </label>
        <button
          type="button"
          className="btn sm primary"
          aria-haspopup="menu"
          disabled={!canAuth || !connected}
          onClick={(event) => api.overlays.menu(event.currentTarget, addOptions, { align: "end" })}
        >
          <Icon name="plus" cls="xs" />
          {t("accountChoice.add")}
        </button>
      </div>
      <div className="account-center-tools account-center-filters">
        <button
          type="button"
          className="btn sm"
          aria-haspopup="menu"
          onClick={(event) =>
            api.overlays.menu(
              event.currentTarget,
              [["", t("accountChoice.serviceAll")] as const, ...services].map(([key, label]) => ({
                label,
                checked: key === selected,
                run: () => setService(key),
              })),
            )
          }
        >
          {services.get(selected) ?? t("accountChoice.serviceAll")} <Icon name="chev" cls="xs" />
        </button>
        {(["all", "active", "attention", "paid"] as const).map((key) => (
          <button
            type="button"
            className={`btn xs ${filter === key ? "" : "ghost"}`}
            key={key}
            aria-pressed={filter === key}
            onClick={() => setFilter(key)}
          >
            {key === "all"
              ? t("usage.quotasFilterAll", { n: rows.length })
              : t(
                  key === "active"
                    ? "accountChoice.active"
                    : key === "paid"
                      ? "accountChoice.paidFilter"
                      : "accountChoice.attention",
                )}
          </button>
        ))}
        {props.canRefresh && (
          <button
            type="button"
            className="btn xs ghost account-center-refresh"
            disabled={loading || !connected || Boolean(props.probingProfileId)}
            onClick={props.onRefresh}
          >
            {t(loading ? "common.loading" : "accountChoice.refresh")}
          </button>
        )}
        <button type="button" className="btn xs ghost" onClick={props.onAdvanced}>
          {t("accountChoice.advanced")} <Icon name="chev" cls="xs" />
        </button>
      </div>
      {!connected && (
        <p role="status" className="notice">
          {t("host.disconnected")}
        </p>
      )}
      {!workspace && (
        <p role="status" className="notice">
          {t("draft.noWorkspaceBody")}
        </p>
      )}
      {props.error && (
        <div role="alert" className="notice err">
          {props.error}{" "}
          <button className="btn xs" type="button" onClick={props.onRefresh} disabled={!connected || loading}>
            {t("common.retry")}
          </button>
        </div>
      )}
      <div id={listId} className="account-center-list" aria-busy={loading}>
        {!visible.length && (
          <div className="account-center-empty" role="status">
            {loading ? t("common.loading") : rows.length ? t("accountChoice.empty") : t("accounts.profilesEmpty")}
            {rows.length > 0 && (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                  setService("");
                  search.current?.focus();
                }}
              >
                {t("common.clear")}
              </button>
            )}
          </div>
        )}
        {visible.map((row, index) => {
          const identityId = `${listId}-identity-${index}`;
          const balanceId = `${listId}-balance-${index}`;
          const { executor, account, profile, credential, quota, incorrect, exhausted } = row;
          const binding = rule(row);
          const limits = accountLimits(account, quota);
          const summary = quotaSummary(t, locale, limits, null, now);
          const kind = row.gateway
            ? t("accountChoice.gateway")
            : row.paid
              ? t("accountChoice.cost")
              : profile
                ? t("accounts.poolMemberProfile")
                : account
                  ? t("accountChoice.sharedLogin")
                  : t("accountChoice.hidden");
          const details = [
            row.serviceName,
            quota?.gatewayLabel,
            row.endpoint,
            row.organization,
            account?.plan ?? quota?.plan,
            credential?.hint,
          ]
            .filter(Boolean)
            .join(" · ");
          const available = connected && canAuth && executor && executor.readiness.status !== "not-installed";
          const enabled = Boolean(available && executor.accountRoutingVersion);
          const native = !row.gateway && !profile && account?.source === "native_store" && account.id ? account : null;
          const target: AgentAuthOverride | null = profile
            ? { kind: "isolated_profile", profileId: profile.id, expectedRevision: profile.configRevision ?? null }
            : credential
              ? {
                  kind: "host_credential",
                  credentialId: credential.id,
                  expectedRevision: credential.configRevision ?? null,
                }
              : native?.stableIdentity && executor?.auth?.canPinAccount
                ? nativeTarget(native)
                : null;
          const repair = row.gateway && !credential && incorrect;
          const issue = () => {
            if (credential?.verifyStatus === "invalid") return t("accounts.vaultInvalid");
            if (credential?.verifyStatus === "unverified") return t("accounts.vaultUnverified");
            if (profile?.loginUnconfirmed) return t("accounts.profileUnconfirmed");
            if (quota?.status === "error") return t("usage.quotasStatusError");
            if (incorrect) return t("accounts.statusExpired");
            if (exhausted && (!summary.exhausted || summary.remaining === 0)) return t("accountChoice.exhausted");
            return null;
          };
          const probe = profile && canAuth && targetClient.profiles && !row.gateway ? profile : null;
          const checking = loading || props.probingProfileId === profile?.id;
          const recheck =
            (probe || props.canRefresh) &&
            (summary.expired || exhausted) &&
            !incorrect &&
            credential?.verifyStatus !== "invalid";
          const chat = target && executor && !incorrect && credential?.verifyStatus !== "invalid" && (
            <button
              type="button"
              className="btn sm"
              disabled={!enabled || !workspace || exhausted}
              aria-describedby={`${identityId} ${balanceId}`}
              onClick={(event) => chooseExecutor(event.currentTarget, row, (chosen) => props.onChat(chosen, target))}
            >
              {t("accounts.quotaActionChat")}
            </button>
          );
          const active = isTarget(row, binding?.target);
          const defaultText = active ? (binding ? scopeName(binding.scope) : t("accountChoice.activeRule")) : null;
          const observed = limits?.updatedAt;
          return (
            <article
              key={row.key}
              ref={profile && profile.id === props.revealProfile?.id ? destination : null}
              tabIndex={-1}
              className="account-center-row"
              aria-label={row.name}
            >
              <div className="account-center-main">
                <span className="account-center-mark">
                  <ProviderLogo provider={row.provider} kind={credential?.kind ?? "api_key"} />
                </span>
                <div className="account-center-id" id={identityId}>
                  <strong>{row.name}</strong>
                  <span>{details}</span>
                  <span>{[kind, defaultText].filter(Boolean).join(" · ")}</span>
                </div>
                <div className="account-center-balance">
                  <strong id={balanceId} aria-hidden={summary.remaining !== null}>
                    {summary.text}
                  </strong>
                  {summary.remaining !== null && (
                    <div className="account-center-meter">
                      <meter
                        className="sr-only"
                        aria-labelledby={identityId}
                        min={0}
                        max={100}
                        value={summary.remaining}
                        aria-valuetext={summary.text}
                      />
                      <span style={{ width: `${summary.remaining}%` }} />
                    </div>
                  )}
                  <span>
                    {[
                      !connected && !summary.expired ? t("usage.quotasStatusStale") : null,
                      summary.expired && observed
                        ? t("goal.updatedAt", { time: new Date(observed).toLocaleString(locale) })
                        : null,
                      issue(),
                      summary.reset && t("accountChoice.reset", { time: summary.reset }),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <div className="account-center-actions">
                  {repair ? null : !row.gateway && executor?.readiness.status === "not-installed" ? (
                    <button
                      type="button"
                      className="btn sm"
                      aria-describedby={identityId}
                      onClick={() => api.openSettings("agents")}
                    >
                      {t("agents.store.installSectionTitle")}
                    </button>
                  ) : recheck ? (
                    <>
                      <button
                        type="button"
                        className="btn sm"
                        aria-describedby={`${identityId} ${balanceId}`}
                        aria-busy={checking}
                        onClick={() => (probe ? props.onProbe(probe) : props.onRefresh())}
                        disabled={!connected || loading || Boolean(props.probingProfileId)}
                      >
                        {t(checking ? "common.loading" : "accountChoice.refresh")}
                      </button>
                      {!exhausted && chat}
                    </>
                  ) : (profile || native) && (incorrect || !account) ? (
                    <button
                      type="button"
                      className="btn sm"
                      aria-describedby={identityId}
                      onClick={() => props.onLogin(row)}
                      disabled={!available}
                    >
                      {t("accounts.relogin")}
                    </button>
                  ) : credential?.verifyStatus === "invalid" ? (
                    <button
                      type="button"
                      className="btn sm"
                      aria-describedby={identityId}
                      disabled={!canAuth}
                      onClick={() => props.onEdit(row)}
                    >
                      {t("accounts.vaultEdit")}
                    </button>
                  ) : chat ? (
                    chat
                  ) : native && executor?.auth?.canSwitchAccount && !native.isActive ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!enabled || Boolean(busy)}
                      aria-describedby={identityId}
                      onClick={async () => {
                        setBusy(row.key);
                        try {
                          const executorId = unscopeIdentifier(executor.id);
                          if (await switchSharedLogin(api, hostKey, executor, executorId, native, props.workspaceId))
                            props.onRefresh();
                        } finally {
                          setBusy(null);
                        }
                      }}
                    >
                      {t("accountChoice.shared")}
                    </button>
                  ) : executor?.manifest?.supportsIsolatedProfiles && native ? (
                    <button
                      className="btn sm"
                      type="button"
                      disabled={!available}
                      aria-describedby={identityId}
                      onClick={() => props.onAddProfile(unscopeIdentifier(executor.id))}
                    >
                      {t("accounts.profileAddAnother")}
                    </button>
                  ) : null}
                </div>
              </div>
              {repair && (
                <GatewayRepair
                  local={props.local}
                  quota={quota}
                  context={`${identityId} ${balanceId}`}
                  onRecheck={props.canRefresh && connected ? props.onRefresh : undefined}
                  refreshing={loading}
                />
              )}
              {executor && !executor.accountRoutingVersion && <p className="set-sub">{t("accountChoice.upgrade")}</p>}
              <Disclosure
                summary={
                  <>
                    {t("accountChoice.details")}
                    <span className="sr-only"> · {row.name}</span>
                  </>
                }
                className="account-center-detail"
              >
                <div className="account-center-info">
                  <span>
                    {[
                      executor?.name,
                      account?.email ?? quota?.email,
                      account?.organizationId,
                      !summary.expired && observed
                        ? t("goal.updatedAt", { time: new Date(observed).toLocaleString(locale) })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {limits?.windows.map((window) => {
                    const passed = window.resetsAt != null && window.resetsAt <= now;
                    const used = t("accountChoice.used", { value: quotaPercent(window.usedPercent, locale) });
                    const windowSummary = [
                      quotaWindowLabel(t, window.label),
                      !window.textOnly && !passed && !(limits === quota && quota?.stale)
                        ? remainingQuota(t, locale, 100 - window.usedPercent)
                        : null,
                      window.textOnly ? window.displayValue : used,
                      window.resetsAt == null
                        ? null
                        : passed
                          ? t("usage.quotasResetPassed")
                          : t("accountChoice.reset", { time: new Date(window.resetsAt).toLocaleString(locale) }),
                    ];
                    return <span key={window.id}>{windowSummary.filter(Boolean).join(" · ")}</span>;
                  })}
                  {credential && (
                    <span>
                      {executors
                        .filter((item) =>
                          isExecutorCompatibleWithProvider(
                            unscopeIdentifier(item.id),
                            credential.provider,
                            credential.kind,
                          ),
                        )
                        .map((item) => item.name)
                        .join(" · ")}
                    </span>
                  )}
                  {bindings
                    .filter(
                      (item) =>
                        isTarget(row, item.target) &&
                        (row.credential || item.executor === unscopeIdentifier(executor?.id ?? "")),
                    )
                    .map((item) => (
                      <span key={item.id}>{[item.executor, scopeName(item.scope)].join(" · ")}</span>
                    ))}
                  <div className="account-center-tools">
                    {canAuth && (native || profile) && (
                      <button
                        className="btn sm"
                        type="button"
                        aria-describedby={identityId}
                        disabled={!available}
                        onClick={() => props.onLogin(row)}
                      >
                        {t("accounts.relogin")}
                      </button>
                    )}
                    {credential && credential.verifyStatus !== "invalid" && canAuth && (
                      <button
                        className="btn sm"
                        type="button"
                        aria-describedby={identityId}
                        onClick={() => props.onEdit(row)}
                      >
                        {t("accounts.vaultEdit")}
                      </button>
                    )}
                    {(credential || profile) && targetClient.bindings && (
                      <button
                        className="btn sm"
                        type="button"
                        aria-haspopup="menu"
                        aria-describedby={identityId}
                        disabled={!enabled}
                        onClick={(event) => {
                          const anchor = event.currentTarget;
                          chooseExecutor(anchor, row, (chosen) => openDefault(anchor, row, chosen));
                        }}
                      >
                        {t("accountChoice.manage")}
                      </button>
                    )}
                    {executor && targetClient.pools && (profile || credential) && (
                      <button
                        className="btn sm"
                        type="button"
                        disabled={!enabled}
                        aria-describedby={identityId}
                        onClick={(event) => {
                          const anchor = event.currentTarget;
                          chooseExecutor(anchor, row, (chosen) => openBackup(anchor, chosen, row));
                        }}
                      >
                        {t("accountChoice.backup")}
                      </button>
                    )}
                  </div>
                </div>
              </Disclosure>
            </article>
          );
        })}
      </div>
    </section>
  );
}
