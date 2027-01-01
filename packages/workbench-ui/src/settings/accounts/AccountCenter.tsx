import type { HostState } from "@ramulus/client";
import {
  type AccountSummary,
  type AgentAuthOverride,
  type AgentProfile,
  type ExecutorBindingScope,
  type ExecutorBindingTarget,
  type ExecutorInfo,
  effectiveAccountBinding,
  getProviderLinks,
  isExecutorCompatibleWithProvider,
  type UsageExecutorQuota,
  uniqueActiveAccount,
  unscopeIdentifier,
} from "@ramulus/core";
import {
  type FocusEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { openExternalUrl } from "../../platform-io.ts";
import { foldSubmenu, type MenuItem } from "../../ui/overlays.tsx";
import { nativeTarget } from "../../workbench/model/account-choice.ts";
import { type AccountPoolsSectionProps, openAccountPoolWizard } from "./AccountPoolsSection.tsx";
import { type AccountRow, accountRows, accountSearchProps } from "./account-center.ts";
import {
  accountLimits,
  accountStatus,
  isPercentageWindow,
  quotaPercent,
  quotaReadNote,
  quotaResetTime,
  quotaSummary,
  quotaWindowLabel,
  quotaWindowScope,
  quotaWindowValue,
  remainingQuota,
  sharedBalanceLabel,
} from "./account-quotas.ts";
import { bindingActions } from "./binding-actions.ts";

import { PoolReviewNotices } from "./PoolReviewNotices.tsx";
import { useAccountClock } from "./use-account-clock.ts";
import "./account-center.css";

function AccountMeter({ id, remaining, text }: { id: string; remaining: number; text: string }) {
  return (
    <div className="account-center-meter">
      <meter className="sr-only" aria-labelledby={id} min={0} max={100} value={remaining} aria-valuetext={text} />
      <span style={{ width: `${remaining}%` }} />
    </div>
  );
}

// Narrow panes keep the limiting window and its reset in view. Additional
// fresh windows are optional. Stale readings and recovery instructions stay visible.
function QuotaDetails({ children }: { children: ReactNode }) {
  const t = useT();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <button
        type="button"
        className="ibtn acct-quota-toggle"
        aria-label={t("accounts.quotaLabel")}
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Icon name="chev" cls="sm" />
      </button>
      <div id={id} className="acct-quota-details">
        {children}
      </div>
    </>
  );
}

interface AccountControls {
  loginStatus: AccountSummary["status"] | undefined;
  canChat: boolean;
  rank: number;
  attention: boolean;
  showReady: boolean;
  identityId: string;
  reading: ReactNode;
  chat: ReactNode;
  check: ReactNode;
  menu: (anchor: HTMLElement) => MenuItem[];
}

export interface AccountSections {
  matchingTools: Set<string>;
  filtered: boolean;
  upgradeId: string;
  requiresUpgrade: boolean;
  profiles: Map<string, AccountControls>;
  credentials: Map<string, AccountControls>;
  native: Map<AccountSummary, AccountControls>;
  subscriptions: UsageExecutorQuota[];
  focusProfile: (id: string) => React.RefObject<HTMLElement | null> | undefined;
}

interface AccountCenterProps extends AccountPoolsSectionProps {
  offlineReadings?: NonNullable<HostState["offlineAccountReadings"]>["rows"] | undefined;
  workspaceId: string | undefined;
  revealProfile: { id: string } | null;
  connected: boolean;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  canRefresh: boolean;
  probingProfileId: string | null;
  onProbe: (profile: AgentProfile) => void;
  onAddProfile: (executor: string) => void;
  onAddCredential: () => void;
  /** Manual discovery and import stay under Add even after accounts appear. */
  setupActions: MenuItem[];
  profileSetupInMenu: boolean;
  onChat: (executor: ExecutorInfo, target: AgentAuthOverride, chooseWorkspace: boolean) => void;
  children: (sections: AccountSections) => ReactNode;
}

export function AccountCenter(props: AccountCenterProps) {
  const {
    api,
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
  // The center is keyed by its Host and grant. React keeps the same article
  // when a filter is cleared. Remember only results the user interacted with.
  const inspected = useRef<HTMLElement | null>(null);
  const restoreInspected = (from: HTMLElement | null) => {
    const row = inspected.current;
    inspected.current = null;
    if (!row?.isConnected) return;
    requestAnimationFrame(() => {
      if (!row.isConnected || row.closest("[inert]") || api.overlays.hasOverlay()) return;
      if (document.activeElement !== from && document.activeElement !== document.body) return;
      row.scrollIntoView?.({ block: "nearest", behavior: "instant" });
      row.focus({ preventScroll: true });
    });
  };
  const revealed = useRef<AccountCenterProps["revealProfile"]>(null);
  const destination = useRef<HTMLElement>(null);
  // The Host event can arrive after the request finishes. Restore focus only when the
  // check itself disappears. A resolved row can also leave the Needs attention filter.
  const checkTarget = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement !== button) return;
      const row = button.closest("article");
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        const target = row?.isConnected ? row : search.current;
        if (target?.isConnected && !target.closest("[inert]")) target.focus();
      });
    };
  }, []);
  const now = useAccountClock({ profiles, executors, quotas, pools });
  const rows = useMemo(
    () => accountRows(executors, profiles, credentials, quotas === undefined ? [] : quotas, now),
    [executors, profiles, credentials, quotas, now],
  );
  const workspaceId = unscopeIdentifier(props.workspaceId ?? "");
  const workspace = workspaces.find((item) => item.id === workspaceId && !item.unavailable);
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
  const saved = !connected && !rows.length && props.offlineReadings?.length ? props.offlineReadings : undefined;
  const lastSeen = saved
    ?.map((reading, index) => {
      const executor =
        executors.find((item) => unscopeIdentifier(item.id) === reading.executor)?.name ?? reading.executor;
      const name = reading.alias ?? t("accountChoice.savedReading", { n: index + 1 });
      return { ...reading, executor, name, index };
    })
    .filter(
      ({ name, executor }) =>
        !needle || [name, executor].some((text) => text.toLocaleLowerCase(locale).includes(needle)),
    );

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
  const actions = bindingActions(props);
  const { bindingName, change, supported, receipts, restore, check } = actions;
  const pending = useSyncExternalStore(
    receipts?.subscribe ?? (() => () => {}),
    () => receipts?.snapshot(),
    () => undefined,
  );
  const restoreReviews = useEffectEvent(restore);
  useEffect(() => {
    if (canAuth && connected && receipts && executors.length > 0) void restoreReviews();
  }, [canAuth, connected, receipts, executors.length]);
  const isTarget = (row: AccountRow, target?: ExecutorBindingTarget) => {
    if (target?.kind === "host_credential") return target.credentialId === row.credential?.id;
    if (target?.kind === "isolated_profile") return target.profileId === row.profile?.id;
    return (
      (!target || target.kind === "native_default") &&
      !row.profile &&
      !!row.account?.isActive &&
      uniqueActiveAccount(row.executor?.auth) === row.account
    );
  };
  const rule = (row: AccountRow) =>
    effectiveAccountBinding(bindings, unscopeIdentifier(row.executor?.id ?? ""), workspace?.id, workspace?.projectId);
  // A credential can be used by multiple executors. Never infer its scope from just the first compatible one.
  const bindingsFor = (row: AccountRow) =>
    bindings.filter(
      (item) =>
        !item.inheritAuth &&
        isTarget(row, item.target) &&
        (row.credential || item.executor === (row.profile?.executor ?? unscopeIdentifier(row.executor?.id ?? ""))),
    );
  const current = (row: AccountRow) =>
    row.credential
      ? bindingsFor(row).some(
          (item) =>
            effectiveAccountBinding(bindings, item.executor, workspace?.id, workspace?.projectId)?.id === item.id,
        )
      : isTarget(row, rule(row)?.target);
  const defaults = new Set(rows.filter(current));
  const visible = rows
    .filter(
      (row) =>
        (!selected || row.service === selected) &&
        (filter === "all" || row[filter] || (filter === "active" && defaults.has(row))) &&
        (!needle ||
          [
            row.name,
            row.profile?.executor,
            row.profile?.authCredentialHint,
            row.organization,
            row.serviceName,
            row.provider,
            row.endpoint,
            row.executor?.name,
            row.account?.email,
            row.account?.displayName,
            row.quota?.email,
            row.quota?.gatewayLabel,
            row.credential?.hint,
          ].some((value) => value?.toLocaleLowerCase(locale).includes(needle))),
    )
    .sort(
      (before, after) =>
        Number(defaults.has(after)) - Number(defaults.has(before)) || Number(after.active) - Number(before.active),
    );
  const openDefault = (anchor: HTMLElement, row: AccountRow, executor: ExecutorInfo) => {
    const executorId = unscopeIdentifier(executor.id);
    const target: ExecutorBindingTarget | null = row.profile
      ? { kind: "isolated_profile", profileId: row.profile.id }
      : row.credential
        ? { kind: "host_credential", credentialId: row.credential.id }
        : null;
    if (!target || !supported(executorId)) return;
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
      const impact = `${bindingName(before?.inheritAuth ? inherited?.target : (before?.target ?? inherited?.target))} → ${name}`;
      return {
        label,
        sub: remove ? `${t("accountChoice.inherit")} · ${name}` : impact,
        run: async () => {
          setBusy(row.key);
          try {
            await change(executorId, scope, remove ? null : target);
          } finally {
            setBusy(null);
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
      quotas,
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
  const compatibleExecutors = (row: AccountRow) => {
    const credential = row.credential;
    if (!credential) return row.executor ? [row.executor] : [];
    return executors.filter(
      (item) =>
        item.kind === "external" &&
        item.readiness.status !== "not-installed" &&
        item.accountRoutingVersion &&
        item.accountLifecycle?.reviewedBindings &&
        isExecutorCompatibleWithProvider(
          unscopeIdentifier(item.id),
          credential.provider,
          credential.kind,
          credential.baseUrl,
        ),
    );
  };
  const chooseExecutor = (
    anchor: HTMLElement,
    row: AccountRow,
    compatible: ExecutorInfo[],
    action: (item: ExecutorInfo) => void,
  ) => {
    const [first] = compatible;
    if (!first) return;
    if (!row.credential) return action(first);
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
        !!targetClient.profiles &&
        item.kind === "external" &&
        item.readiness.status !== "not-installed" &&
        (item.auth?.supportsIsolatedProfiles || item.manifest?.supportsIsolatedProfiles),
    )
    .map((item) => ({
      label: item.name,
      mark: (
        <span className="mi-icon-slot acct-add-icon" aria-hidden="true">
          <ExecLogo executor={item.id} />
        </span>
      ),
      run: () => props.onAddProfile(unscopeIdentifier(item.id)),
    }));
  if (targetClient.vault) addOptions.push({ label: t("accounts.vaultAdd"), icon: "key", run: props.onAddCredential });
  const moreOptions: MenuItem[] = [
    ...props.setupActions,
    { sep: true },
    {
      label: t("agents.store.installSectionTitle"),
      icon: "plus",
      run: () => api.openSettings("agents"),
    },
  ];
  if (addOptions.length) {
    addOptions.push({ sep: true }, ...foldSubmenu(t("accounts.profileOptions"), "more", moreOptions));
  } else {
    addOptions.push(...moreOptions);
  }

  const filtered = Boolean(needle || selected || filter !== "all");
  const refreshingDisabled = loading || !connected || Boolean(props.probingProfileId);
  const refreshLabel = t(loading ? "common.loading" : "accountChoice.refresh");
  const filters = (["active", "attention", "paid"] as const)
    .filter((key) => filter === key || rows.some((row) => row[key] || (key === "active" && defaults.has(row))))
    .map((key) => ({
      key,
      label: t(
        key === "active"
          ? "accountChoice.active"
          : key === "paid"
            ? "accountChoice.paidFilter"
            : "accountChoice.attention",
      ),
      checked: filter === key,
      toggle: (trigger: HTMLElement) => {
        if (filter === key) restoreInspected(trigger);
        setFilter(filter === key ? "all" : key);
      },
    }));
  const showFilters =
    !saved &&
    (services.size > 1 || !!selected || !!filters.length) &&
    (rows.length > 1 || filtered || rows.some((row) => row.attention));
  const serviceOptions = (trigger: HTMLElement): MenuItem[] =>
    [["", t("accountChoice.serviceAll")] as const, ...services].map(([key, label]) => ({
      label,
      checked: key === selected,
      run: () => {
        if (!key && selected) restoreInspected(trigger);
        setService(key);
      },
    }));
  const capture = (event: FocusEvent<HTMLDivElement>) => {
    const row = event.target.closest("article");
    if (!row) return;
    if (filtered) inspected.current = row;
    // A dialog restores focus without scrolling, even if the settings pane
    // shrank while it was open. Never move a button under a pressed pointer.
    const action = event.target;
    if (!(action instanceof HTMLButtonElement) || action.matches(":active")) return;
    const pane = action.closest(".set-main")?.getBoundingClientRect();
    if (!pane) return;
    // The mobile settings header overlays the scrolling pane.
    const header = action.closest(".set-veil")?.querySelector(".set-hd")?.getBoundingClientRect();
    const rect = action.getBoundingClientRect();
    if (rect.top < Math.max(pane.top, header?.bottom ?? pane.top) || rect.bottom > pane.bottom) {
      action.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
    }
  };
  // A signed-out CLI has no account row, but it is still a sign-in destination.
  const matchingTools = new Set(
    !selected && filter === "all" && needle
      ? executors
          .filter(
            (item) =>
              item.kind === "external" &&
              item.readiness.status !== "not-installed" &&
              !item.auth?.accounts.length &&
              [item.name, unscopeIdentifier(item.id)].some((value) => value.toLocaleLowerCase(locale).includes(needle)),
          )
          .map((item) => item.id)
      : [],
  );
  const sections: AccountSections = {
    matchingTools,
    filtered,
    upgradeId: `${listId}-upgrade`,
    requiresUpgrade: false,
    profiles: new Map(),
    credentials: new Map(),
    native: new Map(),
    subscriptions: [],
    focusProfile: (id) => (props.revealProfile?.id === id ? destination : undefined),
  };
  // A matching alternative also shows the current login in the tool header.
  // Keep its cost and limits visible without offering chat for an unmatched account.
  const context: AccountRow[] = [];
  if (filtered) {
    const tools = new Set(visible.filter((row) => row.account && !row.profile).map((row) => row.executor));
    const matches = new Set(visible);
    for (const row of rows) {
      if (
        row.account?.isActive &&
        !row.profile &&
        tools.has(row.executor) &&
        !matches.has(row) &&
        uniqueActiveAccount(row.executor?.auth) === row.account
      ) {
        context.push(row);
      }
    }
  }
  for (const [index, row] of [...visible, ...context].entries()) {
    if (!row.profile && !row.credential && !row.account) {
      if (row.quota) sections.subscriptions.push(row.quota);
      continue;
    }
    const identityId = `${listId}-identity-${index}`;
    const balanceId = `${listId}-balance-${index}`;
    const noteId = `${listId}-note-${index}`;
    const { executor, account, profile, credential, quota, incorrect, exhausted } = row;
    const compatible = compatibleExecutors(row);
    const limits = accountLimits(account, quotas === null ? null : quota, profile);
    const summary = quotaSummary(t, locale, limits, null, now);
    const links =
      quota && quota.source !== "native_log" && quota.source !== "gateway_live"
        ? getProviderLinks(quota.provider ?? quota.executor)
        : undefined;
    const billingUrl = links?.billingUrl ?? links?.apiKeyUrl;
    const available = connected && canAuth && executor && executor.readiness.status !== "not-installed";
    const enabled = credential
      ? connected && canAuth && compatible.length > 0
      : Boolean(available && executor.accountRoutingVersion && executor.accountLifecycle?.reviewedBindings);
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
    // Only the identity-matched reading selected by accountLimits can supersede the login summary.
    const login = accountStatus(account, profile, now);
    const loginStatus =
      login !== "invalid" && limits === quota && quota?.status === "expired" && !quota.readError && !quota.readDeferred
        ? "expired"
        : login;
    const issue = () => {
      if (credential?.verifyStatus === "invalid") return t("accounts.vaultInvalid");
      if (credential?.verifyStatus === "unverified") return t("accounts.vaultUnverified");
      if (profile?.loginUnconfirmed) {
        // The initial check already has an Unverified badge, an action and inline feedback.
        if (profile.origin === "discovered" && !account && canAuth && targetClient.profiles && !row.gateway)
          return null;
        return t("accounts.profileUnconfirmed");
      }
      if (limits === quota && quota?.status === "error") return t("usage.quotasStatusError");
      if (incorrect && !profile && !account?.isActive) {
        if (loginStatus === "invalid") return t("accounts.profileAction.invalid");
        if (loginStatus === "expired") return t("accounts.statusExpired");
      }
      if (exhausted && (!summary.exhausted || summary.remaining === 0)) return t("accountChoice.exhausted");
      return null;
    };
    const probe = profile && canAuth && targetClient.profiles && !row.gateway ? profile : null;
    const pendingLogin = Boolean(
      probe?.loginUnconfirmed &&
        (account || probe.importRecovery || probe.vaultSecretBacked || probe.origin === "discovered"),
    );
    // A login check can proceed even when the quota service has not answered.
    const checking = (!pendingLogin && loading) || props.probingProfileId === profile?.id;
    const checkBusy = (!pendingLogin && loading) || Boolean(props.probingProfileId);
    const readNote = quotas === null ? t("quotaObservation.denied") : quotaReadNote(t, quota);
    const missingReading =
      account?.authKind === "subscription_oauth" &&
      !limits?.windows.length &&
      !limits?.balanceDisplay &&
      !readNote &&
      !summary.expired &&
      !incorrect &&
      !exhausted;
    const recheck =
      (probe || props.canRefresh) &&
      (summary.expired || exhausted) &&
      !incorrect &&
      credential?.verifyStatus !== "invalid";
    const statusCheck = probe && pendingLogin && (
      <button
        key="profile-status"
        ref={checkTarget}
        type="button"
        className="btn sm acct-check-login"
        aria-describedby={`${identityId} ${balanceId} ${noteId}`}
        aria-busy={checking}
        disabled={!available}
        aria-disabled={checkBusy || undefined}
        onClick={() => {
          if (!checkBusy) props.onProbe(probe);
        }}
      >
        {t(checking ? "common.loading" : "accounts.profileProbe")}
      </button>
    );
    // The representative executor on a credential row may predate reviewed bindings.
    // Count only launchable choices, without changing the separate management actions.
    const canChat = !exhausted && enabled;
    const needsUpgrade = credential
      ? compatible.length === 0
      : !executor?.accountRoutingVersion || !executor.accountLifecycle?.reviewedBindings;
    if (executor && needsUpgrade && (profile || credential || target)) sections.requiresUpgrade = true;
    const start = (anchor: HTMLElement, choice: AgentAuthOverride) => {
      const open = (chosen: ExecutorInfo) => props.onChat(chosen, choice, !workspace);
      if (compatible.length === 1 && compatible[0]) open(compatible[0]);
      else chooseExecutor(anchor, row, compatible, open);
    };
    const chat = target &&
      executor &&
      !incorrect &&
      !exhausted &&
      !pendingLogin &&
      !profile?.loginUnconfirmed &&
      !profile?.importRecovery &&
      (account || credential) &&
      credential?.verifyStatus !== "invalid" && (
        <>
          <button
            type="button"
            className="btn sm acct-start-chat"
            aria-label={t("accounts.quotaActionChat")}
            title={t("accounts.quotaActionChat")}
            disabled={!canChat || !workspace}
            aria-haspopup={compatible.length > 1 ? "menu" : undefined}
            aria-describedby={[identityId, limits && !missingReading && balanceId, needsUpgrade && sections.upgradeId]
              .filter(Boolean)
              .join(" ")}
            onClick={(event) => start(event.currentTarget, target)}
          >
            <Icon name="newChat" cls="sm" />
            <span>{t("accounts.quotaActionChat")}</span>
          </button>
          {!workspace && canChat && (
            <button
              type="button"
              className="btn sm"
              aria-haspopup={compatible.length > 1 ? "menu" : "dialog"}
              aria-describedby={limits ? `${identityId} ${balanceId}` : identityId}
              onClick={(event) => start(event.currentTarget, target)}
            >
              {t("draft.target.wsTitle")}
            </button>
          )}
        </>
      );

    const observed = limits?.updatedAt;
    const problem = issue();
    const cost = credential && row.gateway ? t("accountChoice.gateway") : row.paid ? t("accountChoice.cost") : null;
    const showBalance = !summary.missing || !(cost || missingReading || readNote || incorrect || problem);
    const windows = limits?.windows
      .map((window) => {
        const passed = window.resetsAt != null && window.resetsAt <= now;
        const unread = window.notReadSince != null || limits.stale || passed;
        const value = quotaWindowValue(t, locale, window);
        const percentage = isPercentageWindow(window);
        // The headline already carries the tightest window and its reset.
        // Never merge windows across groups or billing scopes.
        if (
          !window.group &&
          !quotaWindowScope(t, window) &&
          !unread &&
          !summary.expired &&
          ((limits.windows.length === 1 && !limits.balanceDisplay) ||
            (percentage &&
              100 - window.usedPercent === summary.remaining &&
              summary.text.startsWith(`${quotaWindowLabel(t, window.label)} · `)))
        )
          return null;
        const windowSummary = [
          window.group,
          quotaWindowLabel(t, window.label),
          quotaWindowScope(t, window),
          percentage && !unread ? remainingQuota(t, locale, 100 - window.usedPercent) : null,
          unread
            ? !passed && t("usage.quotasStatusStale")
            : percentage
              ? t("accountChoice.used", { value: quotaPercent(window.usedPercent, locale) })
              : value,
          window.resetsAt == null
            ? null
            : passed
              ? t("usage.quotasResetPassed")
              : t("accountChoice.reset", { time: quotaResetTime(locale, window.resetsAt) }),
        ];
        return <span key={window.id}>{windowSummary.filter(Boolean).join(" · ")}</span>;
      })
      .filter(Boolean);
    const details =
      windows?.length &&
      connected &&
      !problem &&
      !exhausted &&
      !readNote &&
      !summary.expired &&
      summary.remaining !== null &&
      !limits?.stale &&
      limits?.windows.every((w) => w.notReadSince == null && (w.resetsAt == null || w.resetsAt > now)) ? (
        <QuotaDetails>{windows}</QuotaDetails>
      ) : (
        windows
      );
    const reading = (
      <>
        {((!!limits && showBalance) || readNote || problem || exhausted || cost) && (
          <div className="acct-reading">
            <div className="account-center-balance">
              <strong id={balanceId} aria-hidden={summary.remaining !== null}>
                {showBalance ? summary.text : null}
              </strong>
              {summary.remaining !== null && (
                <AccountMeter id={identityId} remaining={summary.remaining} text={summary.text} />
              )}
              <span id={noteId} className={problem ? "account-center-issue" : undefined}>
                {[
                  !connected && !summary.expired ? t("usage.quotasStatusStale") : null,
                  cost,
                  (!connected || summary.expired || quota?.readError) && observed
                    ? t("goal.updatedAt", { time: quotaResetTime(locale, observed) })
                    : null,
                  problem,
                  readNote,
                  sharedBalanceLabel(t, quota),
                  summary.reset && t("accountChoice.reset", { time: summary.reset }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
            {details}
            {limits?.balanceDisplay && limits.balanceDisplay !== summary.text && <span>{limits.balanceDisplay}</span>}
          </div>
        )}
      </>
    );
    const check =
      statusCheck ||
      (recheck && (
        <button
          key="quota-check"
          ref={checkTarget}
          type="button"
          className="btn sm"
          aria-describedby={`${identityId} ${balanceId} ${noteId}`}
          aria-busy={checking}
          onClick={() => {
            if (checkBusy) return;
            if (probe) props.onProbe(probe);
            else props.onRefresh();
          }}
          disabled={!connected}
          aria-disabled={checkBusy || undefined}
        >
          {t(checking ? "common.loading" : "accountChoice.refresh")}
        </button>
      ));
    const menu = (anchor: HTMLElement): MenuItem[] => {
      const items: MenuItem[] = [];
      if (canAuth && (credential || profile) && targetClient.bindings)
        items.push({
          label: t("accountChoice.manage"),
          icon: "check",
          disabled: !enabled || !!busy,
          run: () => chooseExecutor(anchor, row, compatible, (chosen) => openDefault(anchor, row, chosen)),
        });
      if (canAuth && executor && targetClient.pools && (profile || credential))
        items.push({
          label: t("accountChoice.backup"),
          disabled: !enabled,
          icon: "plus",
          run: () => chooseExecutor(anchor, row, compatible, (chosen) => openBackup(anchor, chosen, row)),
        });
      if (profile && billingUrl)
        items.push({
          label: t("accounts.quotaActionBilling"),
          icon: "externalLink",
          run: () => void openExternalUrl(billingUrl, api.platform),
        });
      return items;
    };
    const controls = {
      identityId,
      rank: index,
      loginStatus,
      canChat,
      attention: row.attention,
      showReady: !row.attention && !readNote && !missingReading && connected,
      reading,
      check: index < visible.length ? check : null,
      chat: index < visible.length ? chat : null,
      menu,
    };
    if (profile) sections.profiles.set(profile.id, controls);
    else if (credential) sections.credentials.set(credential.id, controls);
    else if (account) sections.native.set(account, controls);
  }
  return (
    <section
      className="account-center"
      data-setting="accounts.overview"
      tabIndex={-1}
      aria-label={t("accounts.overview")}
    >
      <div className="account-center-tools account-center-top">
        <label className="account-center-search">
          <Icon name="search" cls="sm" />
          <input
            ref={search}
            aria-label={t("accountChoice.search")}
            aria-controls={listId}
            {...accountSearchProps(query, (value) => {
              if (!value && query) restoreInspected(search.current);
              else if (!query) inspected.current = null;
              setQuery(value);
            })}
            title={t("accountChoice.find")}
            placeholder={t("shell.search")}
          />
        </label>
        {showFilters && (
          <button
            type="button"
            className="ibtn acct-filter"
            aria-label={t("accountChoice.filter")}
            title={t("accountChoice.filter")}
            aria-haspopup="menu"
            onClick={(event) => {
              const trigger = event.currentTarget;
              api.overlays.menu(trigger, [
                ...filters.map(({ label, checked, toggle }) => ({ label, checked, run: () => toggle(trigger) })),
                ...(services.size > 1 || selected ? [{ sep: true }, ...serviceOptions(trigger)] : []),
                ...(props.canRefresh
                  ? [
                      { sep: true },
                      {
                        icon: "reload" as const,
                        label: refreshLabel,
                        disabled: refreshingDisabled,
                        run: props.onRefresh,
                      },
                    ]
                  : []),
              ]);
            }}
          >
            <Icon name="sliders" cls="sm" />
          </button>
        )}
        {props.canRefresh && (
          <button
            type="button"
            className="ibtn account-center-refresh"
            aria-label={refreshLabel}
            title={refreshLabel}
            disabled={refreshingDisabled}
            onClick={props.onRefresh}
          >
            {loading ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="sm" />}
          </button>
        )}
        <button
          type="button"
          className="btn sm primary account-center-add"
          aria-label={t("accountChoice.add")}
          title={t("accountChoice.add")}
          aria-haspopup="menu"
          disabled={!canAuth || !connected}
          data-setting={props.profileSetupInMenu ? "accounts.profilesSection" : undefined}
          onClick={(event) => api.overlays.menu(event.currentTarget, addOptions, { align: "end" })}
        >
          <Icon name="plus" cls="xs" />
          <span>{t("accountChoice.add")}</span>
        </button>
      </div>
      <div
        className="account-center-tools account-center-filters"
        data-active={selected || filter !== "all" ? true : undefined}
      >
        {showFilters && (
          <>
            {(services.size > 1 || selected) && (
              <button
                type="button"
                className="btn xs account-center-service"
                aria-label={services.get(selected) ?? t("accountChoice.serviceAll")}
                title={services.get(selected) ?? t("accountChoice.serviceAll")}
                data-selected={selected ? true : undefined}
                aria-haspopup="menu"
                onClick={(event) => {
                  const trigger = event.currentTarget;
                  api.overlays.menu(trigger, serviceOptions(trigger));
                }}
              >
                <Icon name="sliders" cls="sm" />
                <span>{services.get(selected) ?? t("accountChoice.serviceAll")}</span>
              </button>
            )}
            <div className="account-center-tabs">
              {filters.map(({ key, checked, label, toggle }) => (
                <button
                  type="button"
                  className={checked ? "btn xs" : "btn xs ghost"}
                  key={key}
                  aria-pressed={checked}
                  onClick={(event) => toggle(event.currentTarget)}
                >
                  {label}
                  {checked && <Icon name="x" cls="xs" />}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {!connected && (
        <p role="status" className="notice">
          {t("host.disconnected")}
        </p>
      )}
      {canAuth && connected && (
        <PoolReviewNotices owner={actions} api={api} pools={pools} targetClient={targetClient} />
      )}
      {canAuth &&
        connected &&
        pending?.map((item) => (
          <div key={item.commandId} className="notice account-review-pending" role="status">
            {item.record.executor} · {scopeName(item.record.scope)} ·{" "}
            {t("accountAction.checkChange", { id: item.commandId })}{" "}
            <button
              type="button"
              className="btn xs"
              disabled={
                Boolean(busy) ||
                !(item.record.request ? targetClient.bindings?.recoverReview : targetClient.bindings?.confirmReview)
              }
              onClick={async () => {
                setBusy(item.commandId);
                try {
                  await check(item);
                } finally {
                  setBusy(null);
                }
              }}
            >
              {busy === item.commandId ? t("common.loading") : t("accountAction.checkReceipt")}
            </button>
          </div>
        ))}
      {!workspace && (
        <p role="status" className="notice">
          {t(workspaces.length ? "draft.target.allUnavailable" : "draft.noWorkspace")}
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
      <div id={listId} className="account-settings-sections" aria-busy={loading} onFocusCapture={capture}>
        {lastSeen?.map(({ index, executor, name, remaining, observedAt }) => {
          const balance = remainingQuota(t, locale, remaining);
          const nameId = `${listId}-saved-${index}`;
          return (
            <article key={index} className="acct-saved-reading" aria-label={name}>
              <div className="account-center-main">
                <span className="account-center-mark">
                  <Icon name="clock" />
                </span>
                <div className="account-center-id" id={nameId}>
                  <strong>{name}</strong>
                  <span>{executor}</span>
                </div>
                <div className="account-center-balance">
                  <strong aria-hidden={remaining !== null}>{balance}</strong>
                  {remaining !== null && <AccountMeter id={nameId} remaining={remaining} text={balance} />}
                </div>
                <span className="account-center-actions set-sub">{t("usage.quotasStatusStale")}</span>
              </div>
              <div className="account-center-info account-center-detail">
                <span>{t("goal.updatedAt", { time: new Date(observedAt).toLocaleString(locale) })}</span>
              </div>
            </article>
          );
        })}
        {!visible.length &&
          !matchingTools.size &&
          !lastSeen?.length &&
          (filtered || !connected || loading || quotas === null) && (
            <div className="account-center-empty" role="status">
              {quotas === null && !rows.length && connected
                ? t("accounts.readDenied")
                : rows.length || saved
                  ? t("accountChoice.empty")
                  : !connected
                    ? t("accountChoice.noOfflineReadings")
                    : loading
                      ? t("common.loading")
                      : t("accountChoice.none")}
              {Boolean(rows.length || saved) && (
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
        {!saved && props.children(sections)}
      </div>
    </section>
  );
}
