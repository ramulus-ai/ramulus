import type { AgentSoftwareClient, HostClient, HostSourceSummary } from "@ramulus/client";
import {
  type AgentAuthOverride,
  type AgentSoftwareStatus,
  type ExecutorInfo,
  effectiveAccountBinding,
  type Host,
  isExecutorCompatibleWithProvider,
  supportsTargetedLogin,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { executorSignIn, reviewSignIn } from "../settings/accounts/sign-in.ts";
import {
  canManageAgentAuth,
  canManageAgentSoftware,
  softwareBusy,
  useAgentSoftware,
} from "../settings/agents/use-agent-software.ts";
import { useWebStepUpStatus } from "../settings/agents/use-step-up.ts";
import { useShell, useTabHidden } from "../shell/context.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import {
  accountChoiceExecutor,
  accountMenuItems,
  choiceQuota,
  credentialSummary,
  draftProfileOption,
  hasIndependentCredential,
  nativeAccountChoices,
  nativeAccountLabel,
  nativeTarget,
} from "./model/account-choice.ts";
import { executorChoices } from "./model/composer.ts";
import type { useConversationAccounts } from "./model/use-conversation-accounts.ts";

type DraftSetupProps = {
  workspace: Workspace;
  source: HostSourceSummary | undefined;
  hostKind: Host["kind"] | undefined;
  client: HostClient | undefined;
  remote: boolean;
  executors: readonly ExecutorInfo[];
  selectedId: string | undefined;
  accounts: ReturnType<typeof useConversationAccounts>;
  canChoose: boolean;
  overrideExecutor: string | undefined;
  modelFor: (executor: ExecutorInfo) => string | null;
  onChoose: (executor: ExecutorInfo, target: AgentAuthOverride) => void;
  onAccounts: () => void;
};

// Subscribe only after the user starts an install. Admission and the final
// inventory update can arrive in either order, including on a paired Host.
function useDraftInstall(client: AgentSoftwareClient | undefined, hostKey: string, executors: readonly ExecutorInfo[]) {
  const api = useShell();
  const t = useT();
  const hidden = useTabHidden();
  const cacheKey = `agentSoftware:${hostKey}`;
  const review = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!client || hidden) return;
    return () => review.current?.abort();
  }, [client, hidden]);
  const [install, setInstall] = useState<{
    executor: ExecutorInfo;
    receipt?: AgentSoftwareStatus;
    error?: string;
  } | null>(null);
  const receipt = install?.receipt;
  const watching = !!(receipt && softwareBusy(receipt) && receipt.operationId);
  const stream = useHostTree(
    watching
      ? (state) => (api.host.directory ? api.host.directory.hostState?.(hostKey)?.agentSoftware : state.agentSoftware)
      : null,
  );
  const matches = (s: AgentSoftwareStatus) =>
    s.executor === receipt?.executor && s.operationId === receipt?.operationId;
  // Retained events from an older install must not replace this operation's receipt.
  const { statuses, listError } = useAgentSoftware(
    watching ? client : undefined,
    !!client,
    stream?.some(matches) ? stream : undefined,
    { host: api.host, cacheKey },
  );
  const latest = watching ? statuses?.find(matches) : receipt;
  const observed = executors.find((e) => e.id === install?.executor.id)?.readiness.status;

  useEffect(() => {
    if (!install || (!install.receipt && !install.error)) return;
    if (!client) {
      setInstall(null);
      return;
    }
    if (watching && !listError && (!statuses || (latest && softwareBusy(latest)))) return;
    const executor = install.executor;
    const id = unscopeIdentifier(executor.id);
    const finish = (openSettings: boolean) => {
      setInstall(null);
      if (!openSettings || hidden) return;
      const error = install.error || listError || latest?.error;
      if (error) api.overlays.toast(error, { kind: "err" });
      api.openSettings("agents", `agents.${id}`);
    };
    if (latest?.phase !== "complete") return finish(true);
    if (observed !== "not-installed") return finish(observed === "error");

    // A completed install can precede the Host's executors.updated event.
    const controller = new AbortController();
    const check = api.host.directory
      ? api.host.directory.refreshExecutor?.(hostKey, id, controller.signal)
      : api.host.refreshExecutorModels?.(executor.id, controller.signal);
    void Promise.resolve(check).then(
      (info) => {
        if (!controller.signal.aborted)
          finish(!info || info.readiness.status === "not-installed" || info.readiness.status === "error");
      },
      () => {
        if (!controller.signal.aborted) finish(true);
      },
    );
    return () => controller.abort();
  }, [api, client, hidden, hostKey, install, latest, listError, observed, statuses, watching]);

  async function start(executor: ExecutorInfo) {
    const id = unscopeIdentifier(executor.id);
    if (!client) return api.openSettings("agents", `agents.${id}`);
    if (install || review.current || hidden) return;
    const controller = new AbortController();
    review.current = controller;
    setInstall({ executor });
    try {
      const inventory = await api.host.resources.read(cacheKey, (signal) => client.list(signal), {
        staleTimeMs: 15_000,
        tags: ["agentSoftware"],
        signal: controller.signal,
      });
      const status = inventory.find((s) => s.executor === id);
      const confirm =
        status?.requiresInstallConfirmation && (status.availableStrategies[0] ?? "native_default") === "native_default";
      if (confirm) {
        const { confirmExternalInstaller } = await import("../settings/agents/AgentSoftware.tsx");
        if (controller.signal.aborted || !(await confirmExternalInstaller(api.overlays, t, executor.name, status)))
          return setInstall(null);
      }
      if (controller.signal.aborted) return setInstall(null);
      const result = await client.request(id, {
        action: "install",
        ...(confirm && { strategy: "native_default", confirmedExternalInstaller: true }),
      });
      api.host.resources.invalidate(cacheKey, { exact: true, hard: true });
      setInstall({ executor, receipt: result });
    } catch (err) {
      setInstall(controller.signal.aborted ? null : { executor, error: formatUserError(err, t) });
    } finally {
      review.current = null;
    }
  }
  return { installing: install?.executor.id, phase: latest?.phase ?? receipt?.phase, start };
}

export function DraftAgentSetup({
  workspace,
  source,
  hostKind,
  client,
  remote,
  executors,
  selectedId,
  accounts,
  canChoose,
  overrideExecutor,
  modelFor,
  onChoose,
  onAccounts,
}: DraftSetupProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const hidden = useTabHidden();
  const hostKey = source?.key ?? "local";
  const webSignIn = useWebStepUpStatus(
    client,
    api.platform.kind,
    !hidden && !remote && !source?.capabilities && accounts.status === "ready",
  );
  const authClient =
    client &&
    accounts.status === "ready" &&
    canManageAgentAuth(api.platform.kind, hostKind, client.baseUrl, source, webSignIn.elevated)
      ? client
      : undefined;
  const softwareClient =
    client && canManageAgentSoftware(api.platform.kind, hostKind, client.baseUrl, source)
      ? client.agentSoftware
      : undefined;
  const canInstall = !!softwareClient;
  const { installing, phase, start: onInstall } = useDraftInstall(softwareClient, hostKey, executors);
  const [searching, setSearching] = useState(false);
  const search = useRef<AbortController | null>(null);
  useEffect(() => {
    setSearching(false);
    if (hidden || !authClient) return;
    return () => {
      search.current?.abort();
      search.current = null;
    };
  }, [hidden, authClient]);
  const { profiles, credentials, bindings, pools } = accounts;
  const bindingFor = (id: string) =>
    effectiveAccountBinding(bindings, id, unscopeIdentifier(workspace.id), unscopeIdentifier(workspace.projectId));

  // Offer only accounts that can satisfy the draft's send gate independently of the CLI default.
  // Never repair a scoped or missing binding by silently picking an unrelated login.
  function existingLogins(executor: ExecutorInfo): MenuItem[] {
    if (!canChoose || accounts.status !== "ready" || !executor.accountRoutingVersion) return [];
    const id = unscopeIdentifier(executor.id);
    const binding = bindingFor(id);
    if (binding && (binding.scope.kind !== "executor_default" || binding.target.kind !== "native_default")) return [];
    const model = modelFor(executor);
    const items: MenuItem[] = [];
    const exec = accountChoiceExecutor(executor, bindings, pools);
    for (const account of nativeAccountChoices(exec)) {
      const target = nativeTarget(account);
      if (!hasIndependentCredential(exec, target, credentials, model)) continue;
      items.push({
        label: nativeAccountLabel(account, exec.auth?.accounts),
        sub: [account.provider, account.plan, choiceQuota(t, locale, account, model)].filter(Boolean).join(" · "),
        run: () => onChoose(executor, target),
      });
    }
    for (const profile of profiles) {
      if (profile.executor !== id || profile.importRecovery) continue;
      const option = draftProfileOption(t, locale, profile, model, true);
      if (!option.available) continue;
      items.push({
        label: profile.name,
        sub: option.summary,
        run: () =>
          onChoose(executor, {
            kind: "isolated_profile",
            profileId: profile.id,
            expectedRevision: profile.configRevision ?? null,
          }),
      });
    }
    for (const cred of credentials) {
      if (!isExecutorCompatibleWithProvider(id, cred.provider, cred.kind, cred.baseUrl)) continue;
      const target = {
        kind: "host_credential",
        credentialId: cred.id,
        expectedRevision: cred.configRevision ?? null,
      } as const;
      if (!hasIndependentCredential(exec, target, [cred], model)) continue;
      items.push({
        label: t("newAgent.authOverrideCred", { name: cred.label }),
        sub: credentialSummary(t, cred),
        run: () => onChoose(executor, target),
      });
    }
    return items;
  }

  function signInAction(executor: ExecutorInfo) {
    const id = unscopeIdentifier(executor.id);
    const binding = bindingFor(id) ?? undefined;
    if (
      !authClient?.agentAuth ||
      !supportsTargetedLogin(executor) ||
      (binding && binding.scope.kind !== "executor_default") ||
      overrideExecutor === id
    )
      return;
    const destination = executorSignIn(executor, binding, profiles);
    if (destination.kind !== "signIn") return;
    const { profile } = destination;
    return () =>
      void import("../settings/agents/AuthWizard.tsx").then((m) =>
        m.openAuthWizard(api, {
          executor,
          hostKey,
          remoteHost: remote,
          ...(profile && { profileId: profile.id, profileName: profile.name, profileMode: profile.mode }),
          settingsLogin: reviewSignIn(binding, profile, executor),
        }),
      );
  }

  // Use the same Host inventory and order as the composer picker. Shortcuts
  // can change with the draft, but the catalog always includes every Agent.
  const catalog = executorChoices(executors).map(({ exec }) => exec);
  const selected = (e: ExecutorInfo) => Number(e.id === selectedId);
  const logins = catalog
    .filter((e) => e.readiness.status === "needs-login")
    .map((executor) => ({
      executor,
      options: existingLogins(executor),
      signIn: signInAction(executor),
    }))
    .sort(
      (a, b) =>
        Number(!!b.options.length) - Number(!!a.options.length) ||
        selected(b.executor) - selected(a.executor) ||
        Number(!!b.signIn) - Number(!!a.signIn),
    );
  const missing = catalog.filter((e) => e.readiness.status === "not-installed" && (!logins.length || selected(e)));
  const known = new Set(missing.filter((e) => existingLogins(e).length));
  const installations = missing
    .sort((a, b) => selected(b) - selected(a) || Number(known.has(b)) - Number(known.has(a)))
    .slice(0, 2);
  const shortcuts = logins.slice(0, 3 - installations.length);
  // The selected Agent's shortcut replaces its warning in the editor. Keep it
  // reachable even when several other Agents have verified accounts.
  const current = logins.find((item) => item.executor.id === selectedId);
  if (current && !shortcuts.includes(current)) shortcuts[shortcuts.length - 1] = current;
  const hasOptions = shortcuts.some((item) => item.options.length);
  const checking = logins.length > 0 && webSignIn.loading && !authClient && !hasOptions;
  const failed = logins.length > 0 && accounts.status === "failed";
  const hasSignIn = shortcuts.some((item) => item.signIn);
  const showSettings = logins.length > 0 && !checking && !failed && !hasOptions && !hasSignIn;
  const others = catalog
    .filter(
      (e) => !installations.includes(e) && !shortcuts.some((s) => s.executor === e && (s.options.length || s.signIn)),
    )
    .slice(0, 4);
  const showExtensions = !others.length && (!!client?.acpRegistry || (canInstall && !!client?.customAgents));
  const catalogLabel = others.length
    ? t("draft.browseAgents", { n: catalog.length })
    : t(showExtensions ? "agents.store.sectionMore" : "agents.store.manageAgents");
  function setupTitle() {
    if (installing) {
      if (!phase || phase === "idle") return t("agentSoftware.sending");
      return phase === "complete" ? t("auth.verifyingTitle") : t(`agentSoftware.phase.${phase}`);
    }
    if (checking) return t("auth.verifyingTitle");
    if (hasOptions) return t("draft.setupReuse");
    if (logins.length) return t(showSettings ? "draft.setupSettings" : "draft.setupLogin");
    if (installations.length) return t(canInstall ? "draft.setupInstall" : "draft.setupChoose");
    return t("agents.store.zeroReadyTitle");
  }
  const title = setupTitle();

  // Background inventory already watches the CLI. An explicit search also rechecks
  // recent external sign-ins and lets the user review other folders before adding them.
  async function discover() {
    const client = authClient?.profiles;
    if (!client || search.current) return;
    const request = new AbortController();
    search.current = request;
    setSearching(true);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
    try {
      const visible = [...shortcuts.map((item) => item.executor), ...installations];
      const [scan, ...updates] = await Promise.allSettled([
        client.discover(signal),
        ...visible.map((executor) =>
          api.host.directory
            ? api.host.directory.refreshExecutor?.(hostKey, unscopeIdentifier(executor.id), signal)
            : api.host.refreshExecutorModels?.(executor.id, signal),
        ),
      ] as const);
      if (
        request.signal.aborted ||
        updates.some(
          (item) =>
            item.status === "fulfilled" &&
            (item.value?.readiness.status === "ready" || item.value?.readiness.status === "partial"),
        )
      )
        return;
      if (scan.status === "rejected") throw scan.reason;
      const candidates = scan.value.candidates.filter((entry) => !entry.alreadyManagedProfileId);
      if (!candidates.length) {
        const failed = updates.some(
          (item) =>
            item.status === "rejected" ||
            !item.value ||
            item.value.readiness.probeFailure ||
            item.value.readiness.status === "error",
        );
        api.overlays.toast(t(failed ? "accounts.discoverFailed" : "accounts.discoverEmpty"), {
          kind: failed ? "err" : "info",
        });
        return;
      }
      const { openDiscoverAccountsWizard } = await import("../settings/accounts/ProfileImportWizards.tsx");
      if (!request.signal.aborted)
        openDiscoverAccountsWizard(api, {
          title: t("accounts.discoverTitle"),
          candidates,
          profilesClient: client,
        });
    } catch {
      if (!request.signal.aborted) api.overlays.toast(t("accounts.discoverFailed"), { kind: "err" });
    } finally {
      if (search.current === request) {
        search.current = null;
        setSearching(false);
      }
    }
  }

  const installButton = (e: ExecutorInfo) => {
    const label = t(canInstall ? "draft.installAgent" : "draft.openAgent", { name: e.name });
    const busy = installing === e.id;
    return (
      <button
        key={e.id}
        type="button"
        className={logins.length ? "btn ghost" : "btn sm"}
        aria-label={label}
        aria-busy={busy}
        disabled={!!installing || searching}
        onClick={() => onInstall(e)}
      >
        {busy ? <span className="spin" aria-hidden="true" /> : !!logins.length && <ExecLogo executor={e.id} />}
        {logins.length ? label : t(canInstall ? "draft.install" : "agents.store.pill.open")}
      </button>
    );
  };
  const settingsButton = (
    <button type="button" className={showSettings ? "btn" : "btn sm ghost"} disabled={searching} onClick={onAccounts}>
      <Icon name="key" cls="xs" />
      {t("accounts.title")}
    </button>
  );
  return (
    <section className="zero-agent-card" aria-label={title}>
      <div className="zero-agent-head">
        <h3 aria-live="polite">{title}</h3>
        <button
          type="button"
          className="btn zero-agent-all"
          onClick={() => api.openSettings("agents", `${showExtensions ? "more" : "host"}:${hostKey}`)}
        >
          {others.length > 0 && (
            <span className="zero-agent-preview" aria-hidden="true">
              {others.map((e) => (
                <ExecLogo key={e.id} executor={e.id} icon={e.manifest?.icon ?? e.manifest?.registryId} />
              ))}
            </span>
          )}
          {catalogLabel}
          <Icon name="chev" cls="xs" />
        </button>
      </div>
      {logins.length ? (
        <div className="zero-agent-logins">
          {checking ? (
            <span className="spin" aria-hidden="true" />
          ) : failed ? (
            <button type="button" className="btn" onClick={accounts.retry}>
              {t("accountAction.loadFailed")}
            </button>
          ) : (
            shortcuts.map(({ executor, options, signIn }) => {
              const label = t("auth.wizardTitle", { name: executor.name });
              if (!options.length && !signIn) return null;
              return (
                <button
                  type="button"
                  key={executor.id}
                  className={hasOptions && !options.length ? "btn ghost" : "btn"}
                  disabled={searching || !!installing}
                  aria-haspopup={options.length ? "menu" : undefined}
                  onClick={(event) => {
                    if (!options.length) return signIn?.();
                    const items = accountMenuItems(t, onAccounts, options, signIn ? [{ label, run: signIn }] : []);
                    api.overlays.menu(event.currentTarget, items, { side: "top", cls: "wide" });
                  }}
                >
                  <ExecLogo executor={executor.id} />
                  <span>{options.length ? t("draft.chooseAccount", { name: executor.name }) : label}</span>
                  {!!options.length && <Icon name="chev" cls="xs" />}
                </button>
              );
            })
          )}
          {showSettings && settingsButton}
          {installations.map(installButton)}
        </div>
      ) : installations.length > 0 ? (
        <div className="zero-agent-choices">
          {installations.map((e) => {
            const id = unscopeIdentifier(e.id);
            const account = known.has(e)
              ? t("draft.accountFound")
              : id === "codex"
                ? t("auth.method.chatgpt_oauth.label")
                : id === "claude"
                  ? t("auth.method.claudeai_oauth.label")
                  : null;
            return (
              <div className="zero-agent-row" key={e.id}>
                <ExecLogo executor={e.id} />
                <div className="zero-agent-name">
                  <strong>{e.name}</strong>
                  {account && <span>{account}</span>}
                </div>
                {installButton(e)}
              </div>
            );
          })}
        </div>
      ) : null}
      <div className="zero-agent-acts">
        {authClient?.profiles && (
          <button
            type="button"
            className="btn sm ghost"
            aria-busy={searching}
            disabled={searching || !!installing}
            onClick={() => void discover()}
          >
            {searching ? <span className="spin" aria-hidden="true" /> : <Icon name="search" cls="xs" />}
            {t(searching ? "accounts.discoverScanning" : "accounts.discoverBtn")}
          </button>
        )}
        {!showSettings && settingsButton}
      </div>
    </section>
  );
}
