// Unified Accounts, Providers, Local Services Discovery, Model Gateways / SecretVault & Isolated Multi-Account Profiles page.

import { readComposerMemory } from "../../model/host-composer-memory.ts";
import "../agents/agent-store.css";
import { type HostClient, HostRequestError, type HostSourceSummary, type HostState } from "@ramulus/client";
import {
  type AccountSummary,
  type AgentAuthOverride,
  type AgentProfile,
  type AuthSessionView,
  type CredentialUsageRef,
  type DiscoveredAccountCandidate,
  type DiscoveredLocalService,
  detectProviderFromApiKey,
  displayedLogin,
  type ExecutorBinding,
  type ExecutorInfo,
  effectiveAccountBinding,
  getProviderCatalogEntry,
  getProviderLinks,
  type HostCredential,
  type HostCredentialKind,
  type HostCredentialUpdate,
  isAnonymousMagpieKey,
  isExecutorCompatibleWithProvider,
  PLUGIN_HOME,
  PROVIDER_CATALOG,
  type ProviderCategory,
  remoteMagpieBaseUrl,
  sameLoginIdentity,
  scopeIdentifier,
  supportsTargetedLogin,
  uniqueActiveAccount,
  unscopeIdentifier,
  type VaultStatus,
  type Workspace,
} from "@ramulus/core";
import { formatList } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useEnsureExecutorSetup, useHostTree } from "../../host.tsx";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon, ProviderLogo } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { openExternalUrl } from "../../platform-io.ts";
import { pluginPreview, storeBuild } from "../../plugins/channel.ts";
import { ConnectProvider } from "../../plugins/ProviderSetup.tsx";
import { usePluginList } from "../../plugins/WorkspacePlugins.tsx";
import { draftKey, type ShellApi } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { findExecutorByRawKey, resolvePreferredModelConfig } from "../../state/composer-memory.ts";
import { composerOf, useUi } from "../../state/ui-store.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { formDialog } from "../../ui/form-dialog.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { RemoteDirBrowser } from "../../ui/RemoteDirBrowser.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { currentWs, writeClipboardText } from "../../workbench/actions.tsx";
import { accountChoiceExecutor, accountDraftScope, choiceLabel } from "../../workbench/model/account-choice.ts";
import { openAuthWizard } from "../agents/AuthWizard.tsx";
import { statusChip } from "../agents/readiness.ts";
import { canManageAgentAuth } from "../agents/use-agent-software.ts";
import { useWebStepUpStatus } from "../agents/use-step-up.ts";
import { HostPicker, PageHead, Row, SetSection } from "../controls.tsx";
import { StepUpInlinePanel } from "../host/StepUpInlinePanel.tsx";
import { AccountCenter, type AccountSections } from "./AccountCenter.tsx";
import { AccountPoolsSection } from "./AccountPoolsSection.tsx";
import { AccountQuotaList } from "./AccountQuotaList.tsx";
import { accountSearchProps } from "./account-center.ts";
import { accountQuotaResource, accountStatus, accountVaultResource, quotaSummary } from "./account-quotas.ts";
import { bindingActions } from "./binding-actions.ts";
import { changeReviewedLogin, loginScopeLabel } from "./change-login.ts";
import { LoginActionNotices } from "./LoginActionNotices.tsx";
import { openDiscoverAccountsWizard, openImportCredentialWizard } from "./ProfileImportWizards.tsx";
import { completedProfileTarget, executorSignIn, profileNeedsCheck, reviewSignIn } from "./sign-in.ts";
import { useGatewayQuotaRecheck } from "./use-gateway-quota-recheck.ts";

const MAX_INLINE_MODELS = 18;

function rawExecId(id: string): string {
  const idx = id.indexOf("~");
  if (idx < 0) return id;
  try {
    return decodeURIComponent(id.slice(idx + 1));
  } catch {
    return id.slice(idx + 1);
  }
}

function normalizeBaseUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}`;
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

function isLoopbackUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function isLocalServiceCred(cred: HostCredential): boolean {
  const p = cred.provider.toLowerCase();
  return (
    (p === "magpie" && (!cred.baseUrl || isLoopbackUrl(cred.baseUrl))) ||
    p === "ollama" ||
    p === "lmstudio" ||
    (cred.kind === "custom_gateway" && isLoopbackUrl(cred.baseUrl))
  );
}

function localServiceKindLabel(t: T, kind: DiscoveredLocalService["kind"] | string): string {
  switch (kind.toLowerCase()) {
    case "magpie":
      return t("accounts.localServicesKind.magpie");
    case "ollama":
      return t("accounts.localServicesKind.ollama");
    case "lmstudio":
      return t("accounts.localServicesKind.lmstudio");
    default:
      return t("accounts.localServicesKind.openai-compatible");
  }
}

function isExecutorCompatibleWithCredential(execRawId: string, cred: HostCredential): boolean {
  return isExecutorCompatibleWithProvider(execRawId, cred.provider, cred.kind, cred.baseUrl);
}

interface CredentialModelItem {
  id: string;
  display: string;
  effort: string | null;
}

function modelsForCredential(
  cred: HostCredential,
  matchedService: DiscoveredLocalService | undefined,
  verifiedModels: readonly string[] | undefined,
): CredentialModelItem[] {
  const out: CredentialModelItem[] = [];
  const seen = new Set<string>();
  const prefix = `${cred.id}/`;
  const rawList = verifiedModels && verifiedModels.length > 0 ? verifiedModels : (matchedService?.models ?? []);
  for (const raw of rawList) {
    const id = `${prefix}${raw}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, display: raw, effort: null });
  }
  return out;
}

function formatUsageRefLabel(ref: CredentialUsageRef, t: T, executors: readonly ExecutorInfo[]): string {
  if (ref.dependency && ref.dependency !== "pool") return t(`accounts.vaultDependency.${ref.dependency}`);
  if (ref.kind === "executor") {
    const exec = executors.find((e) => rawExecId(e.id) === ref.id);
    return exec?.name ?? ref.label;
  }
  return ref.label;
}

interface ProviderPreset {
  id: string;
  label: string;
  category: ProviderCategory;
  kind: HostCredentialKind;
  defaultUrl?: string;
  placeholder: string;
  desc: string;
  apiKeyUrl?: string;
  billingUrl?: string;
  docsUrl?: string;
  keylessAllowed?: boolean;
}

export interface AddCredentialInitial {
  remoteMagpie?: boolean;
  provider?: string;
  label?: string;
  baseUrl?: string;
  kind?: HostCredentialKind;
  hint?: string;
}

interface JustAdoptedNotice {
  credentialId: string;
  baseUrl: string;
  name: string;
  modelCount: number;
}

function presetDescription(t: T, id: string): string {
  switch (id) {
    case "openai-compatible":
      return t("accounts.preset.gatewayDesc");
    case "anthropic":
      return t("accounts.preset.anthropicDesc");
    case "openai":
      return t("accounts.preset.openaiDesc");
    case "google":
      return t("accounts.preset.googleDesc");
    case "deepseek":
      return t("accounts.preset.deepseekDesc");
    case "openrouter":
      return t("accounts.preset.openrouterDesc");
    case "kimi":
      return t("accounts.preset.kimiDesc");
    case "zhipu":
      return t("accounts.preset.zhipuDesc");
    case "qwen":
      return t("accounts.preset.qwenDesc");
    case "minimax":
      return t("accounts.preset.minimaxDesc");
    case "siliconflow":
      return t("accounts.preset.siliconflowDesc");
    case "volcengine":
      return t("accounts.preset.volcengineDesc");
    case "xai":
      return t("accounts.preset.xaiDesc");
    case "mistral":
      return t("accounts.preset.mistralDesc");
    case "groq":
      return t("accounts.preset.groqDesc");
    case "together":
      return t("accounts.preset.togetherDesc");
    case "fireworks":
      return t("accounts.preset.fireworksDesc");
    case "anthropic-compatible":
      return t("accounts.preset.anthropicCompatDesc");
    case "gemini-compatible":
      return t("accounts.preset.geminiCompatDesc");
    case "magpie":
      return t("accounts.preset.magpieDesc");
    case "ollama":
      return t("accounts.preset.ollamaDesc");
    case "lmstudio":
      return t("accounts.preset.lmstudioDesc");
    case "azure":
      return t("accounts.preset.azureDesc");
    default:
      return id;
  }
}

function getProviderPresets(t: T, isRemote: boolean): readonly ProviderPreset[] {
  return PROVIDER_CATALOG.filter((entry) => entry.showInWizard).map((entry) => {
    const label =
      entry.id === "openai-compatible"
        ? t("accounts.preset.gatewayLabel")
        : entry.id === "anthropic-compatible"
          ? t("accounts.preset.anthropicCompatLabel")
          : entry.id === "gemini-compatible"
            ? t("accounts.preset.geminiCompatLabel")
            : entry.name;
    const defaultUrl =
      entry.id === "openai-compatible" ? (isRemote ? undefined : "http://127.0.0.1:3425/v1") : entry.defaultBaseUrl;
    return {
      id: entry.id,
      label,
      category: entry.category,
      kind: entry.kind,
      ...(defaultUrl ? { defaultUrl } : {}),
      placeholder: entry.keyPlaceholder,
      desc: presetDescription(t, entry.id),
      ...(entry.apiKeyUrl ? { apiKeyUrl: entry.apiKeyUrl } : {}),
      ...(entry.billingUrl ? { billingUrl: entry.billingUrl } : {}),
      ...(entry.docsUrl ? { docsUrl: entry.docsUrl } : {}),
      ...(entry.keylessAllowed ? { keylessAllowed: true } : {}),
    };
  });
}

/** Shared entry point so Onboarding and Settings open the exact same multi-provider credential wizard. */
export function openAddCredentialDialog(
  api: ShellApi,
  opts: {
    client?: HostClient;
    isRemote?: boolean;
    initial?: AddCredentialInitial;
    onSaved?: (created: HostCredential, models: string[]) => void;
    target?: { label: string; available: () => boolean };
  } = {},
): boolean {
  const client = opts.client ?? api.host.client;
  const vault = client.vault;
  if (!vault) return false;
  const t = api.t;
  api.overlays.dialog(
    (close) => (
      <AddCredentialWizardBody
        isRemote={Boolean(opts.isRemote)}
        initial={opts.initial}
        onCreate={async (input, createOpts) => {
          if (opts.target && !opts.target.available()) throw new Error(t("host.disconnected"));
          const created = await vault.create(input);
          const result = createOpts?.skipVerify
            ? null
            : await vault.verify(created.id).catch((err: unknown) => {
                if (err instanceof HostRequestError && err.status === 409)
                  throw new Error(t("accounts.vaultUnconfirmed"));
                return null;
              });
          if (result?.status === "invalid") {
            if (created.referenceVersion)
              await vault.remove(created.id, { referenceVersion: created.referenceVersion }).catch(() => {});
            throw new Error(
              opts.initial?.remoteMagpie
                ? t("accounts.vaultInvalid")
                : t("accounts.vaultVerifyFailedKeepOpen", { message: result.message }),
            );
          }
          const unverified = opts.initial?.remoteMagpie && !result?.ok;
          api.overlays.toast(t(unverified ? "magpie.savedUnverified" : "set.saved"), {
            kind: unverified ? "info" : "ok",
          });
          opts.onSaved?.(created, result?.models ?? []);
          close();
        }}
        close={close}
      />
    ),
    {
      title:
        opts.initial?.remoteMagpie && opts.target
          ? `${t("magpie.direct")} · ${opts.target.label}`
          : t("accounts.vaultWizardTitle"),
      cls: "wiz",
      sticky: true,
    },
  );
  return true;
}

function ordinaryWorkspace(workspace: Pick<Workspace, "archived" | "role">) {
  return !workspace.archived && workspace.role !== "companion";
}

// Resolve drafts against the combined tree. Binding scopes keep their Host-local IDs
// and include temporarily unavailable workspaces so users can still manage them.
export function accountChatWorkspace(
  workspaces: readonly Pick<Workspace, "id" | "archived" | "role" | "unavailable">[],
  current: string | null,
  hostKey: string,
  sourceForWorkspace?: (id: string) => { key: string } | undefined,
) {
  let fallback: string | undefined;
  for (const workspace of workspaces) {
    if (!ordinaryWorkspace(workspace) || workspace.unavailable) continue;
    if (sourceForWorkspace && sourceForWorkspace(workspace.id)?.key !== hostKey) continue;
    if (workspace.id === current) return workspace.id;
    fallback ??= workspace.id;
  }
  return fallback;
}

// Keep this choice on the overlay stack while the normal registration wizard runs.
// Its Done action can unmount Settings. Only a separate, explicit choice starts a draft.
function AccountWorkspaceChoice({
  api,
  hostKey,
  client,
  local,
  resolve,
  onSelect,
  close,
}: {
  api: ShellApi;
  hostKey: string;
  client: HostClient;
  local: boolean;
  resolve: (elevated: boolean) => string | null;
  onSelect: (id: string, elevated: boolean) => boolean;
  close: () => void;
}) {
  const t = useT();
  const tree = useHostTree();
  const pending = useUi((s) => s.workspaceRegistration);
  const source = tree.hostSources?.find((item) => item.key === hostKey);
  const { elevated } = useWebStepUpStatus(client, api.platform.kind, local);
  const [selected, setSelected] = useState<string | null>(null);
  const label = resolve(elevated);
  const directory = api.host.directory;
  const options = label
    ? tree.workspaces.filter(
        (item) => ordinaryWorkspace(item) && (!directory || directory.sourceForWorkspace(item.id)?.key === hostKey),
      )
    : [];
  const projects = tree.projects.filter(
    (item) => !item.personal && (!directory || directory.sourceForProject(item.id)?.key === hostKey),
  );
  const reference =
    source?.reference ?? (!directory && tree.host ? JSON.stringify([tree.host.id, tree.host.dataEpoch]) : null);
  const canRegister =
    reference !== null &&
    (!source?.capabilities || source.capabilities.includes("admin")) &&
    (!source?.authorization || source.authorization.scope === "full") &&
    (!pending || (pending.host === hostKey && pending.reference === reference));
  const chosen = options.find((item) => item.id === selected && !item.unavailable);
  const hostName = source?.alias || source?.name || source?.host?.name || tree.host?.name || hostKey;
  return (
    <div className="wiz-form">
      <WizardStep stepKey="workspace">
        {label ? (
          <>
            <WizardHead title={label} sub={hostName} />
            {!options.some((item) => !item.unavailable) && (
              <p className="notice" role="status">
                {t(options.length ? "draft.target.allUnavailable" : "draft.noWorkspace")}
              </p>
            )}
            {options.length > 0 && (
              <WizardOptionGroup label={t("draft.target.wsTitle")}>
                {options.map((item) => (
                  <WizardOptionCard
                    key={item.id}
                    icon="folder"
                    title={item.name}
                    description={item.path}
                    badge={item.unavailable ? t("draft.target.unavailableTag") : undefined}
                    disabled={Boolean(item.unavailable)}
                    selected={chosen?.id === item.id}
                    onSelect={() => setSelected(item.id)}
                  />
                ))}
              </WizardOptionGroup>
            )}
            {canRegister ? (
              <button
                type="button"
                className="btn sm"
                aria-haspopup="dialog"
                onClick={() => {
                  if (resolve(elevated)) {
                    api.actions.addWorkspace(projects.length === 1 ? projects[0]?.id : null, {
                      accountSource: { key: hostKey, reference },
                    });
                  }
                }}
              >
                <Icon name="plus" cls="sm" />
                {t("draft.target.addWorkspace")}
              </button>
            ) : (
              <p className="notice">{t(pending ? "host.registrationUnknown" : "create.ws.hostNoAdmin")}</p>
            )}
          </>
        ) : (
          <p role="alert" className="notice err">
            {t("accountChoice.drift")}
          </p>
        )}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryType="button"
        primaryLabel={t("accounts.quotaActionChat")}
        primaryDisabled={!chosen}
        onPrimary={() => {
          if (chosen && onSelect(chosen.id, elevated)) close();
        }}
      />
    </div>
  );
}

interface AccountsPageProps {
  hostKey: string;
  setHostKey: (key: string) => void;
  onNavigateAgents?: () => void;
}

export function AccountsPage(props: AccountsPageProps) {
  const api = useShell();
  const t = useT();
  const sources = useHostTree((s) => s.hostSources);
  const { directory } = api.host;
  const activeSource = sources?.find((s) => s.key === props.hostKey);
  const targetClient = directory ? activeSource && directory.clientForHost?.(props.hostKey) : api.host.client;
  const hostState = useHostTree((s) => (directory ? directory.hostState?.(props.hostKey) : s));
  // An explicit selection must never fall through to a different Host's Vault.
  if (!targetClient || !hostState) {
    return (
      <PageHead
        title={t("accounts.title")}
        lead={t("host.disconnected")}
        actions={
          <HostPicker sources={sources} value={props.hostKey} onChange={props.setHostKey} hideWhenSingle={false} />
        }
      />
    );
  }
  return (
    <HostAccounts
      {...props}
      key={activeSource?.reference ?? props.hostKey}
      hostState={hostState}
      activeSource={activeSource}
      targetClient={targetClient}
    />
  );
}

function HostAccounts({
  hostKey: effectiveKey,
  setHostKey,
  onNavigateAgents,
  activeSource,
  targetClient,
  hostState,
}: AccountsPageProps & {
  hostState: HostState;
  activeSource: HostSourceSummary | undefined;
  targetClient: HostClient;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const sources = useHostTree((s) => s.hostSources);
  const defaultHostKind = useHostTree((s) => s.host?.kind);
  const defaultConnected = useHostTree((s) => s.connection === "live");
  const executors = hostState.executors;
  const credentials = hostState.vaultCredentials ?? [];
  const profiles = hostState.agentProfiles ?? [];
  const bindings = hostState.executorBindings ?? [];
  const accountPools = hostState.accountPools ?? [];
  const choiceExecutors = useMemo(
    () => executors.map((executor) => accountChoiceExecutor(executor, bindings, accountPools)),
    [executors, bindings, accountPools],
  );
  const connected = activeSource ? activeSource.connection === "live" : defaultConnected;
  useEnsureExecutorSetup(effectiveKey, connected);
  const hostKind = activeSource ? (activeSource.local ? "local" : "remote") : defaultHostKind;
  const local = activeSource?.local ?? (effectiveKey === "local" && hostKind === "local");
  const webStepUp = useWebStepUpStatus(targetClient, api.platform.kind, connected && local);
  const canAuth = canManageAgentAuth(
    api.platform.kind,
    hostKind,
    targetClient.baseUrl,
    activeSource,
    webStepUp.elevated,
  );
  const showWebStepUpBanner =
    api.platform.kind === "web" &&
    local &&
    connected &&
    Boolean(targetClient.startStepUp) &&
    webStepUp.status !== null &&
    !webStepUp.elevated;
  const projects = hostState.projects ?? [];
  const workspaces = useMemo(() => (hostState.workspaces ?? []).filter(ordinaryWorkspace), [hostState.workspaces]);
  const quotaResource = accountQuotaResource(activeSource, api.host);
  const canReadQuotas = !activeSource?.capabilities || activeSource.capabilities.includes("read");
  const getQuotas = targetClient.getUsageQuotas;
  const upstream = useGatewayQuotaRecheck(targetClient, activeSource, effectiveKey, connected && canReadQuotas);
  const forceQuotaRefresh = useRef<string | null>(null);
  const quotas = useHostResource(
    api.host,
    getQuotas && canReadQuotas ? quotaResource.key : null,
    async (signal) => {
      if (!getQuotas) return null;
      try {
        const force = forceQuotaRefresh.current === quotaResource.key;
        forceQuotaRefresh.current = null;
        return await getQuotas(signal, force);
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof HostRequestError && (err.status === 401 || err.status === 403)) {
          const prefix = `usageSummary:${activeSource?.reference ?? effectiveKey}:${quotaResource.key}:`;
          api.host.resources.invalidate(prefix, { hard: true });
          return null;
        }
        throw err;
      }
    },
    { ...quotaResource, enabled: connected && canReadQuotas && Boolean(getQuotas) },
  );

  // An explicit null cache entry records a refused read. An absent entry
  // means the request has not settled and permits the normal summary fallback.
  const quotaReadDenied = !canReadQuotas || api.host.resources.peek(quotaResource.key)?.data === null;
  const displayedQuotas = quotaReadDenied ? null : (quotas.data ?? []);

  // The tree already binds Host, data epoch and grant. Also match the live access tier on a cold reopen.
  const access = activeSource?.authorization;
  const audience =
    activeSource && !activeSource.local
      ? access && access.expiresAt > Date.now()
        ? [access.scope, access.workspaces, access.expiresAt, ...(activeSource.capabilities ?? [])].join(":")
        : null
      : "local";
  const offlineReadings =
    !connected && canReadQuotas && audience && hostState.offlineAccountReadings?.audience === audience
      ? hostState.offlineAccountReadings.rows
      : undefined;

  useEffect(() => {
    if (!audience || !connected || !canReadQuotas || !getQuotas) return;
    const entry = api.host.resources.peek(quotaResource.key);
    // A removed or replaced projection must not be published from an earlier render.
    if (!entry || entry.stale || entry.data !== quotas.data) return;
    api.host.rememberAccountReadings?.(effectiveKey, audience, quotas.data ?? []);
  }, [api.host, audience, canReadQuotas, connected, effectiveKey, getQuotas, quotaResource.key, quotas.data]);

  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const recheckQuotas = () => {
    if (!connected || quotas.loading || quotas.refreshing) return;
    forceQuotaRefresh.current = quotaResource.key;
    void quotas.refresh();
  };
  const [revealProfile, setRevealProfile] = useState<{ scope: string; id: string } | null>(null);
  const [probingProfileId, setProbingProfileId] = useState<string | null>(null);
  const probeProfile = async (profile: AgentProfile, checkQuota = false) => {
    if (!connected || !targetClient.profiles || probingProfileId) return;
    setProbingProfileId(profile.id);
    try {
      const result = await targetClient.profiles.probe(profile.id);
      const name = profile.name;
      if (
        result.state === "authenticated" &&
        result.account &&
        profile.lastAccountSummary &&
        !sameLoginIdentity(profile.lastAccountSummary, result.account)
      ) {
        api.overlays.toast(t("accounts.profileUnconfirmed"), { kind: "info" });
      } else if (result.state === "authenticated" && result.account && checkQuota && !quotaReadDenied) {
        const summary = quotaSummary(t, locale, result.account?.rateLimits);
        if (summary.remaining === null) api.overlays.toast(summary.text, { kind: "info" });
      } else if (result.state === "authenticated" && result.account) {
        const account = result.account?.email ?? result.account?.displayName ?? name;
        api.overlays.toast(t("accounts.profileProbeAuthed", { name, account }), { kind: "ok" });
      } else {
        const key =
          result.state === "unauthenticated" ? "accounts.profileProbeUnauthed" : "accounts.profileProbeUnknown";
        api.overlays.toast(t(key, { name }), { kind: "info" });
      }
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setProbingProfileId(null);
    }
  };
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const [justAdopted, setJustAdopted] = useState<JustAdoptedNotice | null>(null);
  const [highlightedCredId, setHighlightedCredId] = useState<string | null>(null);
  const [openDrawer, setOpenDrawer] = useState<{ credId: string; kind: "models" | "assign" } | null>(null);
  const [verifiedModelsById, setVerifiedModelsById] = useState<Record<string, string[]>>({});
  const [bindingBusyKey, setBindingBusyKey] = useState<string | null>(null);
  const [authActionBusy, setAuthActionBusy] = useState<string | null>(null);
  const [discoveredCandidates, setDiscoveredCandidates] = useState<DiscoveredAccountCandidate[]>([]);
  const [discoveringAccounts, setDiscoveringAccounts] = useState(false);

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pageRootRef = useRef<HTMLDivElement>(null);

  const prevEffectiveKeyRef = useRef(effectiveKey);
  useEffect(() => {
    if (prevEffectiveKeyRef.current === effectiveKey) return;
    prevEffectiveKeyRef.current = effectiveKey;
    setJustAdopted(null);
    setHighlightedCredId(null);
    setOpenDrawer(null);
    setVerifiedModelsById({});
    setDiscoveredCandidates([]);
  }, [effectiveKey]);

  const targetProfilesClient = targetClient.profiles;
  const latestProfiles = useRef(targetProfilesClient);
  useEffect(() => {
    latestProfiles.current = connected && canAuth ? targetProfilesClient : undefined;
    return () => {
      latestProfiles.current = undefined;
    };
  }, [connected, canAuth, targetProfilesClient]);
  const discoveryKey = `${quotaResource.key}:profileDiscovery`;
  const runAccountDiscovery = useCallback(
    async (opts?: { openWizardOnResult?: boolean; signal?: AbortSignal }) => {
      if (!connected || !canAuth || !targetProfilesClient) return;
      setDiscoveringAccounts(true);
      try {
        const res = await api.host.resources.read(discoveryKey, (signal) => targetProfilesClient.discover(signal), {
          staleTimeMs: 30_000,
          gcTimeMs: 30_000,
          force: !opts?.signal,
          ...(opts?.signal && { signal: opts.signal }),
        });
        if (opts?.signal?.aborted || latestProfiles.current !== targetProfilesClient) return;
        setDiscoveredCandidates(res.candidates);
        if (opts?.openWizardOnResult) {
          if (res.candidates.length === 0) {
            api.overlays.toast(t("accounts.discoverEmpty"), { kind: "info" });
          } else {
            openDiscoverAccountsWizard(api, {
              title: t("accounts.discoverTitle"),
              candidates: res.candidates,
              profilesClient: targetProfilesClient,
              onAdopted: () => void runAccountDiscovery(),
            });
          }
        }
      } catch (err) {
        if (opts?.signal?.aborted) return;
        if (opts?.openWizardOnResult) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
        }
      } finally {
        if (!opts?.signal?.aborted) setDiscoveringAccounts(false);
      }
    },
    [api, canAuth, connected, discoveryKey, t, targetProfilesClient],
  );

  // Silent file-only local multi-account scan when Accounts page opens (never prompts OS Keychain).
  useEffect(() => {
    if (!connected || !canAuth || !targetProfilesClient) return;
    const ac = new AbortController();
    void runAccountDiscovery({ signal: ac.signal });
    return () => ac.abort();
  }, [connected, canAuth, targetProfilesClient, runAccountDiscovery]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const pulseCredential = useCallback((credId: string, scroll = false) => {
    setHighlightedCredId(credId);
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedCredId((cur) => (cur === credId ? null : cur));
    }, 2600);
    if (scroll) {
      requestAnimationFrame(() => {
        const el = pageRootRef.current?.querySelector<HTMLElement>(`[data-od-id="vault.${CSS.escape(credId)}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
  }, []);

  const targetVault = targetClient.vault;
  const vaultResource = accountVaultResource(activeSource, api.host);
  const vaultRes = useHostResource<VaultStatus>(
    api.host,
    connected && canAuth && targetVault ? vaultResource.key : null,
    (signal) => {
      if (!targetVault) return Promise.reject(new Error("Vault unavailable"));
      return targetVault.status(signal);
    },
    {
      ...vaultResource,
      enabled: Boolean(connected && canAuth && targetVault),
    },
  );
  const vaultStatus = vaultRes.data;
  const loadVaultStatus = useCallback(() => {
    void vaultRes.refresh(true);
  }, [vaultRes.refresh]);

  const installedExternal = useMemo(
    () => executors.filter((e) => e.kind === "external" && e.readiness.status !== "not-installed"),
    [executors],
  );

  const localServices = vaultStatus?.localServices ?? [];
  const vaultBlocked = vaultStatus?.state === "recovery" || vaultStatus?.state === "fault";
  const secLevel = vaultBlocked ? undefined : vaultStatus?.securityLevel;
  const [showAffected, setShowAffected] = useState(false);
  const [checkingVault, setCheckingVault] = useState(false);
  const latestVault = useRef(targetVault);
  useEffect(() => {
    latestVault.current = targetVault;
    setShowAffected(false);
    setCheckingVault(false);
    return () => {
      latestVault.current = undefined;
    };
  }, [targetVault]);
  const recoverVault = async (action: "recheck" | "restore") => {
    if (checkingVault || !canAuth || !connected || !targetVault?.recover) return;
    setCheckingVault(true);
    try {
      if (
        action === "restore" &&
        !(await api.overlays.confirm({
          title: t("accounts.vaultRestore"),
          body: t("accounts.vaultRestoreHint"),
          ok: t("accounts.vaultRestore"),
          danger: true,
        }))
      )
        return;
      if (latestVault.current !== targetVault) return;
      const next = await targetVault.recover(action);
      if (latestVault.current !== targetVault) return;
      if (next.state === "ready" || next.state === "empty")
        api.overlays.toast(t("accounts.vaultRecovered"), { kind: "ok" });
      else api.overlays.toast(t("accounts.vaultProtectedHint"), { kind: "err" });
    } catch (error) {
      if (latestVault.current === targetVault) api.overlays.toast(formatUserError(error, t), { kind: "err" });
    } finally {
      if (latestVault.current === targetVault) {
        setCheckingVault(false);
        loadVaultStatus();
      }
    }
  };

  const localServiceByUrl = useMemo(() => {
    const map = new Map<string, DiscoveredLocalService>();
    for (const svc of localServices) {
      const norm = normalizeBaseUrl(svc.baseUrl);
      if (norm) map.set(norm, svc);
    }
    return map;
  }, [localServices]);

  const adoptedUrlSet = useMemo(() => {
    const set = new Set<string>();
    for (const cred of credentials) {
      const norm = normalizeBaseUrl(cred.baseUrl);
      if (norm) set.add(norm);
    }
    if (justAdopted) {
      const norm = normalizeBaseUrl(justAdopted.baseUrl);
      if (norm) set.add(norm);
    }
    return set;
  }, [credentials, justAdopted]);

  const pendingLocalServices = useMemo(
    () =>
      localServices.filter((svc) => {
        const norm = normalizeBaseUrl(svc.baseUrl);
        return !norm || !adoptedUrlSet.has(norm);
      }),
    [localServices, adoptedUrlSet],
  );

  // Map executor rawId -> executor_default binding for fast lookups in both sections.
  const defaultBindingByExec = useMemo(() => {
    const map = new Map<string, ExecutorBinding>();
    for (const b of bindings) {
      if (b.scope.kind === "executor_default") map.set(b.executor, b);
    }
    return map;
  }, [bindings]);

  const credentialById = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials]);

  const isRemoteVault = !local || api.platform.kind !== "desktop";

  const openEditCredentialDialog = (cred: HostCredential, customHint?: string) => {
    if (!targetClient.vault) return;
    const vault = targetClient.vault;
    api.overlays.dialog(
      (close) => (
        <EditCredentialDialogBody
          cred={cred}
          hint={customHint}
          onSave={async (patch) => {
            if (!cred.referenceVersion) throw new Error(t("accounts.vaultReviewRequired"));
            await vault.update(cred.id, { ...patch, expectedRevision: cred.configRevision ?? null });
            if (patch.secrets || patch.baseUrl !== undefined) {
              try {
                const res = await vault.verify(cred.id);
                if (res.models.length > 0) {
                  setVerifiedModelsById((prev) => ({ ...prev, [cred.id]: res.models }));
                }
              } catch {
                // Saved cleanly; verification remains optional.
              }
            }
            api.overlays.toast(t("set.saved"), { kind: "ok" });
            loadVaultStatus();
            close();
          }}
          close={close}
        />
      ),
      { title: t("accounts.vaultEditTitle"), cls: "wiz", sticky: true },
    );
  };

  const openAddCredentialWizard = (initial?: AddCredentialInitial, fromLocalService?: DiscoveredLocalService) => {
    if (!targetClient.vault) return;
    const vault = targetClient.vault;
    api.overlays.dialog(
      (close) => (
        <AddCredentialWizardBody
          isRemote={isRemoteVault}
          initial={initial}
          onCreate={async (input, opts) => {
            const created = await vault.create(input);
            let verifiedModels: string[] = fromLocalService?.models ?? [];
            if (!opts?.skipVerify) {
              try {
                const res = await vault.verify(created.id);
                if (res.status === "invalid") {
                  if (created.referenceVersion)
                    await vault.remove(created.id, { referenceVersion: created.referenceVersion }).catch(() => {});
                  throw new Error(t("accounts.vaultVerifyFailedKeepOpen", { message: res.message }));
                }
                if (res.models.length > 0) {
                  verifiedModels = res.models;
                  setVerifiedModelsById((prev) => ({ ...prev, [created.id]: res.models }));
                }
              } catch (verifyErr) {
                if (verifyErr instanceof HostRequestError && verifyErr.status === 409)
                  throw new Error(t("accounts.vaultUnconfirmed"));
                if (
                  verifyErr instanceof Error &&
                  verifyErr.message.includes(t("accounts.vaultVerifyFailedKeepOpen", { message: "" }).slice(0, 6))
                ) {
                  throw verifyErr;
                }
                // Non-fatal network error: credential is saved and can be re-tested from the card.
              }
            }
            api.overlays.toast(t("set.saved"), { kind: "ok" });
            loadVaultStatus();
            if (fromLocalService) {
              setJustAdopted({
                credentialId: created.id,
                baseUrl: created.baseUrl ?? fromLocalService.baseUrl,
                name: created.label,
                modelCount: verifiedModels.length,
              });
            }
            pulseCredential(created.id, false);
            close();
          }}
          close={close}
        />
      ),
      { title: t("accounts.vaultWizardTitle"), cls: "wiz", sticky: true },
    );
  };

  const adoptLocalService = async (svc: DiscoveredLocalService) => {
    if (!targetClient.vault || adoptingId) return;
    // If probe already detected auth required (401/403), route directly to the pre-filled wizard for the Gateway Key.
    if (svc.requiresAuth) {
      openAddCredentialWizard(
        {
          provider: svc.kind === "magpie" ? "magpie" : svc.kind === "ollama" ? "ollama" : "openai-compatible",
          label: svc.name,
          baseUrl: svc.baseUrl,
          kind: "custom_gateway",
          hint: t("accounts.vaultNeedsKeyHint"),
        },
        svc,
      );
      return;
    }

    setAdoptingId(svc.id);
    try {
      const created = await targetClient.vault.create({
        label: svc.name,
        kind: "custom_gateway",
        provider: svc.kind === "magpie" ? "magpie" : svc.kind === "ollama" ? "ollama" : "openai-compatible",
        secrets: { apiKey: "local" },
        baseUrl: svc.baseUrl,
      });
      let models = svc.models;
      let needsKey = false;
      try {
        const verified = await targetClient.vault.verify(created.id);
        if (verified.models.length > 0) {
          models = verified.models;
          setVerifiedModelsById((prev) => ({ ...prev, [created.id]: verified.models }));
        }
        if (verified.status === "invalid") needsKey = true;
      } catch {
        // Non-fatal: the credential is already persisted and usable.
      }
      loadVaultStatus();
      if (needsKey) {
        api.overlays.toast(t("accounts.vaultNeedsKeyHint"), { kind: "info" });
        openEditCredentialDialog(created, t("accounts.vaultNeedsKeyHint"));
      } else {
        setJustAdopted({
          credentialId: created.id,
          baseUrl: created.baseUrl ?? svc.baseUrl,
          name: created.label,
          modelCount: models.length,
        });
        pulseCredential(created.id, false);
        api.overlays.toast(
          models.length > 0
            ? `${svc.name} · ${t("accounts.localServicesReadyModels", { n: models.length })}`
            : t("accounts.localServicesReadyTitle", { name: svc.name }),
          { kind: "ok" },
        );
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setAdoptingId(null);
    }
  };

  const unmanagedDiscovered = useMemo(
    () => discoveredCandidates.filter((c) => !c.alreadyManagedProfileId),
    [discoveredCandidates],
  );

  const openDiscoverWizard = () => {
    if (!targetClient.profiles) return;
    if (discoveredCandidates.length > 0) {
      openDiscoverAccountsWizard(api, {
        title: t("accounts.discoverTitle"),
        candidates: discoveredCandidates,
        profilesClient: targetClient.profiles,
        onAdopted: () => void runAccountDiscovery(),
      });
      return;
    }
    void runAccountDiscovery({ openWizardOnResult: true });
  };

  const requireTargetedLogin = (executor: ExecutorInfo | undefined) => {
    if (!connected || !canAuth) return false;
    if (supportsTargetedLogin(executor)) return true;
    api.overlays.toast(t("accounts.profileAction.hostUpdate"), { kind: "info" });
    return false;
  };

  const openImportWizard = () => {
    if (!targetClient.profiles) return;
    openImportCredentialWizard(api, {
      title: t("accounts.importTitle"),
      profilesClient: targetClient.profiles,
      existingProfiles: profiles,
      onImported: () => void runAccountDiscovery(),
    });
  };

  const chatWorkspace = () =>
    accountChatWorkspace(
      api.host.getState().workspaces,
      currentWs(api),
      effectiveKey,
      api.host.directory?.sourceForWorkspace,
    );
  const chatWorkspaceId = chatWorkspace();
  const canOpenChat = !!chatWorkspaceId;
  const openChat = (ws: string, exec: ExecutorInfo, target: AgentAuthOverride) => {
    const key = draftKey(ws);
    const preferred = resolvePreferredModelConfig({ prefs: readComposerMemory(api, ws), exec, workspaceId: ws });
    api.ui.getState().set((s) => ({
      settings: null,
      settingsTarget: null,
      comp: {
        ...s.comp,
        [key]: {
          ...composerOf(s, key),
          accountChoice: {
            executor: rawExecId(exec.id),
            hostKey: effectiveKey,
            scope: accountDraftScope(api.host, ws),
            target,
          },
          executor: exec.id,
          executorTouched: true,
          workspaceId: ws,
          model: preferred.model,
          effort: preferred.effort,
          fast: preferred.fast,
        },
      },
    }));
    api.openTab(key, { dest: "workbench" });
  };
  const startChat = (executor: ExecutorInfo, target: AgentAuthOverride, chooseWorkspace?: boolean) => {
    const { host } = api;
    const { directory } = host;
    const raw = rawExecId(executor.id);
    // Menus and workspace registration can outlive this render and even the Settings page.
    // Recheck the original authority and revision without silently adopting a replacement.
    const resolve = (elevated: boolean) => {
      const root = host.getState();
      const source = root.hostSources?.find((item) => item.key === effectiveKey);
      const state = directory ? directory.hostState?.(effectiveKey) : root;
      const client = directory ? directory.clientForHost?.(effectiveKey) : host.client;
      if (
        !canAuth ||
        client !== targetClient ||
        !state?.host ||
        state.connection !== "live" ||
        state.host.id !== hostState.host?.id ||
        state.host.dataEpoch !== hostState.host?.dataEpoch ||
        (directory && (!source?.enabled || source.connection !== "live" || !source.reference)) ||
        (source?.authorization && source.authorization.expiresAt <= Date.now()) ||
        accountQuotaResource(source, host).key !== quotaResource.key ||
        !canManageAgentAuth(api.platform.kind, hostKind, client.baseUrl, source, elevated)
      )
        return null;
      const current = findExecutorByRawKey(state.executors, raw);
      if (
        !current?.accountRoutingVersion ||
        current.readiness.status === "not-installed" ||
        (executor.accountLifecycle?.reviewedBindings && !current.accountLifecycle?.reviewedBindings) ||
        (target.kind === "host_credential" && current.kind !== "external")
      )
        return null;
      const label = choiceLabel(
        t,
        target,
        current,
        (state.agentProfiles ?? []).filter((item) => item.executor === raw && !item.importRecovery),
        (state.vaultCredentials ?? []).filter((item) =>
          isExecutorCompatibleWithProvider(raw, item.provider, item.kind, item.baseUrl),
        ),
        [],
      );
      return label ? `${label} · ${current.name}` : null;
    };
    const select = (id: string, elevated: boolean) => {
      const tree = host.getState();
      const ws = accountChatWorkspace(tree.workspaces, id, effectiveKey, directory?.sourceForWorkspace);
      const exec = findExecutorByRawKey(host.executorsForWorkspace?.(id) ?? tree.executors, raw);
      if (ws !== id || !exec || !resolve(elevated)) {
        api.overlays.toast(t("accountChoice.drift"), { kind: "err" });
        return false;
      }
      openChat(id, exec, target);
      return true;
    };
    const ws = chatWorkspace();
    if (!executor.accountRoutingVersion) {
      api.overlays.toast(t("accountChoice.upgrade"), { kind: "err" });
      return;
    }
    if (ws && !chooseWorkspace) {
      select(ws, webStepUp.elevated);
      return;
    }
    if (!resolve(webStepUp.elevated)) {
      api.overlays.toast(t("accountChoice.drift"), { kind: "err" });
      return;
    }
    api.overlays.dialog(
      (close) => (
        <AccountWorkspaceChoice
          api={api}
          hostKey={effectiveKey}
          client={targetClient}
          local={local}
          resolve={resolve}
          onSelect={select}
          close={close}
        />
      ),
      { title: t("draft.target.wsTitle"), cls: "wiz" },
    );
  };
  const startProfileChat = (executor: ExecutorInfo, profile: AgentProfile, session: AuthSessionView) => {
    const state = api.host.directory ? api.host.directory.hostState?.(effectiveKey) : api.host.getState();
    const latest = state?.agentProfiles?.find((item) => item.id === profile.id && item.executor === profile.executor);
    const target = completedProfileTarget(session, latest);
    if (!target) {
      api.overlays.toast(t("accountChoice.drift"), { kind: "err" });
      return;
    }
    startChat(executor, target);
  };
  const signInProfile = (executor: ExecutorInfo, profile: AgentProfile) => {
    if (profileNeedsCheck(profile)) {
      void probeProfile(profile);
      return;
    }
    if (!requireTargetedLogin(executor)) return;
    openAuthWizard(api, {
      executor,
      hostKey: effectiveKey,
      remoteHost: !local,
      profileId: profile.id,
      profileName: profile.name,
      profileMode: profile.mode,
      settingsLogin: reviewSignIn(defaultBindingByExec.get(rawExecId(executor.id)), profile),
      onSuccess: () => void quotas.refresh(),
      onSuccessClose: () => setRevealProfile({ scope: quotaResource.key, id: profile.id }),
      ...(canOpenChat
        ? { onDonePrimary: (session: AuthSessionView) => startProfileChat(executor, profile, session) }
        : {}),
    });
  };
  const openAddProfileWizard = (initialExecutor?: string) => {
    if (!targetClient.profiles) return;
    const profilesClient = targetClient.profiles;
    const installed = installedExternal.length > 0 ? installedExternal : executors.filter((e) => e.kind === "external");
    const availableExecs = initialExecutor
      ? [...installed].sort(
          (a, b) => Number(rawExecId(b.id) === initialExecutor) - Number(rawExecId(a.id) === initialExecutor),
        )
      : installed;
    api.overlays.dialog(
      (close) => (
        <AddProfileWizardBody
          hostName={activeSource?.alias || activeSource?.name || hostState.host?.name || effectiveKey}
          executors={availableExecs}
          existing={profiles}
          initialExecutor={initialExecutor}
          targetClient={targetClient}
          pickFolder={local ? api.platform.pickFolder : undefined}
          onCreate={async (input) => {
            if (!requireTargetedLogin(executors.find((item) => rawExecId(item.id) === input.executor))) return;
            const created = await profilesClient.create(input);
            close();
            const exec = executors.find((e) => rawExecId(e.id) === created.executor);
            if (exec && canAuth) {
              signInProfile(exec, created);
            }
          }}
          close={close}
        />
      ),
      { title: t("accounts.profilesAdd"), cls: "wiz profile-setup", sticky: true },
    );
  };

  const verifyCred = async (cred: HostCredential) => {
    if (!targetClient.vault || verifyingId) return;
    setVerifyingId(cred.id);
    try {
      const res = await targetClient.vault.verify(cred.id);
      if (res.models.length > 0) {
        setVerifiedModelsById((prev) => ({ ...prev, [cred.id]: res.models }));
      }
      api.overlays.toast(res.message, { kind: res.ok ? "ok" : "err" });
      loadVaultStatus();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setVerifyingId(null);
    }
  };

  const removeCred = async (cred: HostCredential) => {
    if (!targetClient.vault) return;
    if (!cred.referenceVersion) {
      api.overlays.toast(t("accounts.vaultReviewRequired"), { kind: "err" });
      return;
    }
    const blockingRefs = cred.usedBy.filter((u) => u.kind !== "builtin_engine" || u.dependency);
    if (blockingRefs.some((u) => u.dependency || u.kind === "mcp")) {
      api.overlays.toast(
        t("accounts.vaultReleaseFirst", {
          items: formatList(
            blockingRefs.map((u) => formatUsageRefLabel(u, t, executors)),
            locale,
          ),
        }),
        { kind: "err" },
      );
      return;
    }
    const ok = await api.overlays.confirm({
      title: `${t("common.delete")} ${cred.label}`,
      body: blockingRefs.length
        ? t("accounts.vaultUsedBy", {
            items: formatList(
              blockingRefs.map((u) => formatUsageRefLabel(u, t, executors)),
              locale,
            ),
          })
        : undefined,
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok || latestVault.current !== targetClient.vault) return;
    try {
      await targetClient.vault.remove(cred.id, { referenceVersion: cred.referenceVersion });
      api.overlays.toast(t("common.delete"), { kind: "ok" });
      setOpenDrawer((cur) => (cur?.credId === cred.id ? null : cur));
      setJustAdopted((cur) => (cur?.credentialId === cred.id ? null : cur));
      loadVaultStatus();
    } catch (err) {
      if (err instanceof HostRequestError && err.code === "credential_in_use") {
        const refs =
          formatList(
            (err.usedBy ?? []).map((u) => formatUsageRefLabel(u, t, executors)),
            locale,
          ) ||
          formatList(
            blockingRefs.map((u) => formatUsageRefLabel(u, t, executors)),
            locale,
          );
        const forceOk = await api.overlays.confirm({
          title: t("accounts.vaultForceDeleteTitle"),
          body: t("accounts.vaultForceDeleteBody", { items: refs }),
          ok: t("accounts.vaultForceDeleteOk"),
          danger: true,
        });
        if (!forceOk || latestVault.current !== targetClient.vault) return;
        try {
          await targetClient.vault.remove(cred.id, { force: true, referenceVersion: cred.referenceVersion });
          api.overlays.toast(t("common.delete"), { kind: "ok" });
          setOpenDrawer((cur) => (cur?.credId === cred.id ? null : cur));
          setJustAdopted((cur) => (cur?.credentialId === cred.id ? null : cur));
          loadVaultStatus();
        } catch (forceErr) {
          api.overlays.toast(forceErr instanceof Error ? forceErr.message : String(forceErr), { kind: "err" });
        }
        return;
      }
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const showProfileReferences = async (id: string) => {
    const refs = await targetProfilesClient?.references?.(id);
    if (latestProfiles.current !== targetProfilesClient) return true;
    if (refs && !refs.blocked) return false;
    const matches = (target?: ExecutorBinding["target"] | null) =>
      target?.kind === "isolated_profile" && target.profileId === id;
    const references = refs
      ? [
          ...refs.memberships.map(({ poolId }) => accountPools.find((pool) => pool.id === poolId)?.name ?? poolId),
          ...refs.bindings.map(({ executor, scope }) => {
            if (scope.kind === "project")
              return projects.find((project) => project.id === scope.projectId)?.name ?? scope.projectId;
            if (scope.kind === "workspace")
              return (
                hostState.workspaces.find((workspace) => workspace.id === scope.workspaceId)?.name ?? scope.workspaceId
              );
            return executor;
          }),
          ...refs.visibleSessions.map(
            ({ agentId }) => hostState.agents.find((agent) => agent.id === agentId)?.title ?? agentId,
          ),
        ]
      : [
          ...accountPools.filter((pool) => pool.members.some(({ target }) => matches(target))).map((pool) => pool.name),
          ...bindings.filter(({ target }) => matches(target)).map((binding) => binding.executor),
          ...hostState.agents.filter((agent) => matches(agent.authBindingOverride)).map((agent) => agent.title),
        ];
    if (!references.length && !refs?.blocked) return false;
    await api.overlays.confirm({
      title: t("accountChoice.referenced"),
      body: formatList(references, locale),
      ok: t("common.close"),
    });
    return true;
  };
  const defaults = bindingActions({
    api,
    targetClient,
    executors,
    bindings,
    profiles,
    credentials,
    pools: accountPools,
    projects,
    // Existing archived scopes still need an identifiable removal confirmation.
    workspaces: hostState.workspaces ?? [],
  });
  const changeBinding = async (busyKey: string, ...args: Parameters<typeof defaults.change>) => {
    if (!canAuth || !connected || bindingBusyKey) return;
    setBindingBusyKey(busyKey);
    try {
      await defaults.change(...args);
    } finally {
      setBindingBusyKey(null);
    }
  };
  const toggleCredentialAgentBinding = (cred: HostCredential, exec: ExecutorInfo, isBound: boolean) =>
    changeBinding(
      `${cred.id}:${rawExecId(exec.id)}`,
      rawExecId(exec.id),
      { kind: "executor_default" },
      isBound ? null : { kind: "host_credential", credentialId: cred.id },
    );
  const removeProfile = async (profile: AgentProfile) => {
    if (!targetProfilesClient || latestProfiles.current !== targetProfilesClient) return;
    try {
      if (await showProfileReferences(profile.id)) return;
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
      return;
    }
    const ok = await api.overlays.confirm({
      title: `${t("common.delete")} ${profile.name}`,
      body: profile.mode === "external" ? t("accounts.profileExternalDeleteSafe") : profile.directory,
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok || latestProfiles.current !== targetProfilesClient) return;
    try {
      await targetProfilesClient.remove(profile.id);
      api.overlays.toast(t("common.delete"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  type LabeledScope =
    { kind: "project"; projectId: string; label: string } | { kind: "workspace"; workspaceId: string; label: string };
  const addScopedCredentialBinding = (cred: HostCredential, exec: ExecutorInfo, scope: LabeledScope) =>
    changeBinding(cred.id, rawExecId(exec.id), scope, { kind: "host_credential", credentialId: cred.id });
  const removeScopedBinding = (bindingId: string) => {
    const before = bindings.find((item) => item.id === bindingId);
    if (before) return changeBinding(bindingId, before.executor, before.scope, null);
  };

  const signInExecutor = (exec: ExecutorInfo, destination: ReturnType<typeof executorSignIn>) => {
    if (destination.kind !== "signIn" && destination.kind !== "probe") return;
    if (destination.profile) {
      signInProfile(exec, destination.profile);
      return;
    }
    if (!requireTargetedLogin(exec)) return;
    openAuthWizard(api, {
      executor: exec,
      hostKey: effectiveKey,
      remoteHost: !local,
      settingsLogin: reviewSignIn(defaultBindingByExec.get(rawExecId(exec.id)), undefined, exec),
      onSuccess: () => void quotas.refresh(),
    });
  };

  const changeLogin = async (
    exec: ExecutorInfo,
    account: AccountSummary,
    switchTo?: AccountSummary,
    explicitProfile?: AgentProfile,
  ) => {
    const auth = targetClient.agentAuth;
    if (!auth || !canAuth || !connected || authActionBusy || !requireTargetedLogin(exec)) return;
    const rawId = rawExecId(exec.id);
    const active = explicitProfile?.lastAccountSummary ?? uniqueActiveAccount(exec.auth);
    const location =
      active && displayedLogin(active, defaultBindingByExec.get(rawId), profiles, credentials, explicitProfile);
    if (!location || !active || !account.stableIdentity || (switchTo && !switchTo.stableIdentity)) {
      api.overlays.toast(t("accounts.profileAction.pending"), { kind: "info" });
      return;
    }
    await changeReviewedLogin({
      api,
      targetClient,
      exec,
      rawId,
      location,
      active,
      account,
      switchTo,
      hostName: activeSource?.alias || activeSource?.name || hostState.host?.name || effectiveKey,
      setBusy: setAuthActionBusy,
      sharedDefault: () => {
        const id = chatWorkspace();
        const state = api.host.directory?.hostState?.(effectiveKey) ?? (local ? api.host.getState() : null);
        const workspace = id && state?.workspaces.find((ws) => ws.id === unscopeIdentifier(id));
        if (!state || !workspace) return null;
        const rule = effectiveAccountBinding(state.executorBindings ?? [], rawId, workspace.id, workspace.projectId);
        return rule && rule.target.kind !== "native_default"
          ? choiceLabel(
              t,
              rule.target,
              exec,
              state.agentProfiles ?? [],
              state.vaultCredentials ?? [],
              state.accountPools ?? [],
            )
          : null;
      },
      onSuccess: () => void quotas.refresh(),
      onCheck: async (profile) => {
        if (profile) await probeProfile(profile);
        else if (api.host.directory?.refreshExecutor) await api.host.directory.refreshExecutor(effectiveKey, rawId);
        else await api.host.refreshExecutorModels?.(exec.id);
      },
    });
  };

  const undoImport = async (profile: AgentProfile) => {
    if (!requireTargetedLogin(executors.find((item) => rawExecId(item.id) === profile.executor))) return;
    const operation = profile.importRecovery;
    if (!targetClient.profiles || !operation?.canRollback || probingProfileId || !connected) return;
    if (
      !(await api.overlays.confirm({
        title: t("accounts.profileAction.undo"),
        body: t("accounts.profileAction.undoBody", { profile: profile.name }),
        ok: t("accounts.profileAction.undo"),
        danger: true,
      }))
    )
      return;
    setProbingProfileId(profile.id);
    try {
      const restored = await targetClient.profiles.update(profile.id, { rollbackImport: operation.id });
      if (restored.importRecovery || restored.configRevision === profile.configRevision)
        throw new Error(t("accounts.profileAction.unknown"));
      api.overlays.toast(t("set.saved"), { kind: "ok" });
      void quotas.refresh();
    } catch (error) {
      api.overlays.toast(formatUserError(error, t), { kind: "err" });
    } finally {
      setProbingProfileId(null);
    }
  };

  const renderVault = (sections: AccountSections) => {
    const visibleCredentials = sections.filtered
      ? credentials.filter((item) => sections.credentials.has(item.id))
      : credentials;
    if (sections.filtered && !visibleCredentials.length) return null;
    return (
      <SetSection
        key="vault"
        setting="accounts.vaultSection"
        title={t("accounts.vaultSection")}
        actions={
          <div className="acct-sec-acts">
            {secLevel ? (
              <span className={`acct-sec-badge${secLevel === "file_protected" ? " is-warn" : ""}`}>
                <Icon name="shield" cls="xs" />
                {t(`accounts.vaultLevel.${secLevel}`)}
              </span>
            ) : null}
            {canAuth && !vaultBlocked && targetClient.vault ? (
              <button type="button" className="btn xs primary" onClick={() => openAddCredentialWizard()}>
                <Icon name="plus" cls="xs" />
                {t("accounts.vaultAdd")}
              </button>
            ) : null}
          </div>
        }
      >
        {visibleCredentials.length > 0 ? (
          visibleCredentials.map((cred) => {
            const controls = sections.credentials.get(cred.id);
            const normUrl = normalizeBaseUrl(cred.baseUrl);
            const matchedSvc = normUrl ? localServiceByUrl.get(normUrl) : undefined;
            const isLocalCred = isLocalServiceCred(cred);
            const isModelCred = cred.kind === "api_key" || cred.kind === "custom_gateway";
            const models = isModelCred ? modelsForCredential(cred, matchedSvc, verifiedModelsById[cred.id]) : [];

            const boundExternalExecs = installedExternal.filter((e) => {
              const b = defaultBindingByExec.get(rawExecId(e.id));
              return b?.target.kind === "host_credential" && b.target.credentialId === cred.id;
            });
            const compatibleExternalExecs = isModelCred
              ? installedExternal.filter((e) => {
                  const raw = rawExecId(e.id);
                  const b = defaultBindingByExec.get(raw);
                  const alreadyBound = b?.target.kind === "host_credential" && b.target.credentialId === cred.id;
                  return alreadyBound || isExecutorCompatibleWithCredential(raw, cred);
                })
              : [];
            const otherRefs = cred.usedBy.filter(
              (u) => (u.kind !== "builtin_engine" || u.dependency) && u.kind !== "executor",
            );

            const modelsDrawerOpen = openDrawer?.credId === cred.id && openDrawer.kind === "models";
            const assignDrawerOpen = openDrawer?.credId === cred.id && openDrawer.kind === "assign";
            const isHighlighted = highlightedCredId === cred.id;

            // Honest combined status badge (live loopback health + vault verify status).
            let statusLabel: string;
            let statusCls = "";
            let showLiveDot = false;
            if (cred.verifyStatus === "invalid" || (matchedSvc?.requiresAuth && cred.verifyStatus !== "ok")) {
              statusLabel = matchedSvc?.requiresAuth ? t("accounts.localServicesNeedsKey") : t("accounts.vaultInvalid");
              statusCls = "err";
            } else if (matchedSvc?.healthy) {
              statusLabel = t("accounts.vaultRunningConnected");
              statusCls = "ok";
              showLiveDot = true;
            } else if (cred.verifyStatus === "ok") {
              statusLabel = t("accounts.vaultVerified");
              statusCls = "ok";
            } else if (isLocalCred && vaultStatus && !matchedSvc) {
              statusLabel = t("accounts.vaultLocalStopped");
            } else {
              statusLabel = t("accounts.vaultUnverified");
            }

            const iconTone = statusCls === "ok" ? " is-ok" : statusCls === "err" ? " is-err" : "";

            const openMoreMenu = (anchor: HTMLElement) => {
              const items: MenuItem[] = [
                {
                  label: t("accounts.vaultEdit"),
                  icon: "edit",
                  run: () => openEditCredentialDialog(cred),
                },
              ];
              if (controls) items.push(...controls.menu(anchor));
              const credBaseUrl = cred.baseUrl;
              if (credBaseUrl) {
                items.push({
                  label: t("accounts.vaultCopyBaseUrl"),
                  icon: "copy",
                  run: async () => {
                    await writeClipboardText(credBaseUrl);
                    api.overlays.toast(t("accounts.vaultCopiedBaseUrl"), { kind: "ok" });
                  },
                });
              }
              const provLinks = getProviderLinks(cred.provider);
              const provName = getProviderCatalogEntry(cred.provider)?.name ?? cred.provider;
              if (provLinks.apiKeyUrl) {
                const url = provLinks.apiKeyUrl;
                items.push({
                  label: t("accounts.getApiKeyLink", { name: provName }),
                  icon: "externalLink",
                  run: () => openExternalUrl(url, api.platform),
                });
              }
              if (provLinks.billingUrl) {
                const url = provLinks.billingUrl;
                items.push({
                  label: t("accounts.openBillingLink"),
                  icon: "externalLink",
                  run: () => openExternalUrl(url, api.platform),
                });
              }
              items.push({ sep: true });
              items.push({
                label: t("common.delete"),
                icon: "trash",
                danger: true,
                run: () => void removeCred(cred),
              });
              api.overlays.menu(anchor, items, { align: "end" });
            };

            return (
              <article
                aria-label={cred.label}
                tabIndex={-1}
                className={`acct-cred-item${isHighlighted ? " is-highlighted" : ""}`}
                key={cred.id}
                data-od-id={`vault.${cred.id}`}
              >
                <div className="set-row acct-cred-row">
                  <span className={`acct-cred-ico is-brand${iconTone}`} aria-hidden="true">
                    <ProviderLogo provider={cred.provider} kind={cred.kind} />
                  </span>
                  <div className="rt">
                    <div className="rt-title">
                      <b id={controls?.identityId}>{cred.label}</b>
                      <span className={`set-status${statusCls ? ` ${statusCls}` : ""}`}>
                        {showLiveDot ? <i className="acct-live-dot" aria-hidden="true" /> : null}
                        {statusLabel}
                      </span>
                    </div>
                    <span className="set-sub acct-cred-sub">
                      {isLocalCred && cred.baseUrl ? (
                        <>
                          <span className="mono">{cred.baseUrl}</span>
                          <span> · {localServiceKindLabel(t, matchedSvc?.kind ?? cred.provider)}</span>
                        </>
                      ) : (
                        <span className="mono">
                          {cred.provider} · {cred.hint}
                          {cred.baseUrl ? ` · ${cred.baseUrl}` : ""}
                        </span>
                      )}
                    </span>
                    {controls?.reading}
                    {cred.verifyStatus === "invalid" && cred.lastVerifyError ? (
                      <span className="set-sub acct-cred-err">{cred.lastVerifyError}</span>
                    ) : null}

                    {(isModelCred &&
                      (models.length > 0 || (canAuth && targetClient.bindings && installedExternal.length > 0))) ||
                    otherRefs.length > 0 ? (
                      <div className="acct-usage-row">
                        {isModelCred && models.length > 0 ? (
                          <button
                            type="button"
                            className={`acct-chip is-active${modelsDrawerOpen ? " is-open" : ""}`}
                            aria-expanded={modelsDrawerOpen}
                            onClick={() => {
                              setOpenDrawer((cur) =>
                                cur?.credId === cred.id && cur.kind === "models"
                                  ? null
                                  : { credId: cred.id, kind: "models" },
                              );
                            }}
                          >
                            <span className="num">{t("accounts.localServicesModelsCount", { n: models.length })}</span>
                            <Icon name={modelsDrawerOpen ? "down" : "chev"} cls="xs" />
                          </button>
                        ) : null}

                        {isModelCred && canAuth && targetClient.bindings && installedExternal.length > 0 ? (
                          <button
                            type="button"
                            className={`acct-chip${boundExternalExecs.length > 0 ? " is-bound" : ""}${assignDrawerOpen ? " is-open" : ""}`}
                            aria-expanded={assignDrawerOpen}
                            onClick={() =>
                              setOpenDrawer((cur) =>
                                cur?.credId === cred.id && cur.kind === "assign"
                                  ? null
                                  : { credId: cred.id, kind: "assign" },
                              )
                            }
                          >
                            <span>
                              {boundExternalExecs.length > 0
                                ? t("accounts.vaultAssignedAgents", {
                                    items: formatList(
                                      boundExternalExecs.map((e) => e.name),
                                      locale,
                                    ),
                                  })
                                : t("accounts.vaultAssignAgents")}
                            </span>
                            <Icon name={assignDrawerOpen ? "down" : "chev"} cls="xs" />
                          </button>
                        ) : null}

                        {otherRefs.map((ref) => (
                          <span className="ag-prov-badge" key={`${ref.kind}:${ref.dependency ?? ""}:${ref.id}`}>
                            {formatUsageRefLabel(ref, t, executors)}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="ctl acct-cred-ctl">
                    {isModelCred &&
                      (!isLocalCred || cred.provider.toLowerCase() === "magpie" || controls?.canChat) &&
                      !vaultBlocked &&
                      canAuth &&
                      controls?.chat}
                    {controls?.check}
                    {canAuth && !vaultBlocked && targetClient.vault ? (
                      <>
                        <button
                          type="button"
                          className="btn xs"
                          disabled={verifyingId === cred.id}
                          onClick={() => void verifyCred(cred)}
                        >
                          {verifyingId === cred.id ? t("accounts.vaultTesting") : t("accounts.vaultTest")}
                        </button>
                        <button
                          type="button"
                          className="ibtn xs acct-more-btn"
                          aria-label={t("accounts.vaultMoreActions")}
                          aria-haspopup="menu"
                          onClick={(ev) => openMoreMenu(ev.currentTarget)}
                        >
                          <Icon name="more" cls="sm" />
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>

                {modelsDrawerOpen && models.length > 0 ? (
                  <div className="acct-drawer">
                    <div className="acct-drawer-head">
                      <span>{t("accounts.vaultModelsDrawerTitle")}</span>
                    </div>
                    <div className="acct-model-grid">
                      {models.slice(0, MAX_INLINE_MODELS).map((m) => (
                        <button
                          type="button"
                          key={m.id}
                          className="acct-model-chip"
                          onClick={() => {
                            void writeClipboardText(m.display).then(() => {
                              api.overlays.toast(t("set.copied"), { kind: "ok" });
                            });
                          }}
                        >
                          <span className="mono">{m.display}</span>
                          <Icon name="copy" cls="xs" />
                        </button>
                      ))}
                    </div>
                    {models.length > MAX_INLINE_MODELS ? (
                      <small className="acct-drawer-foot num">
                        {t("accounts.vaultModelsMore", { total: models.length })}
                      </small>
                    ) : null}
                  </div>
                ) : null}

                {assignDrawerOpen ? (
                  <div className="acct-drawer">
                    <div className="acct-drawer-head">
                      <span>{t("accounts.vaultAssignDrawerTitle")}</span>
                    </div>
                    {compatibleExternalExecs.length > 0 ? (
                      <div className="acct-bind-list">
                        {compatibleExternalExecs.map((exec) => {
                          const raw = rawExecId(exec.id);
                          const existing = defaultBindingByExec.get(raw);
                          const existingTarget = existing?.target;
                          const isBoundToThis =
                            existingTarget?.kind === "host_credential" && existingTarget.credentialId === cred.id;
                          const otherBoundLabel =
                            !isBoundToThis && existingTarget?.kind === "host_credential"
                              ? (credentialById.get(existingTarget.credentialId)?.label ?? null)
                              : !isBoundToThis && existingTarget?.kind === "isolated_profile"
                                ? (profiles.find((p) => p.id === existingTarget.profileId)?.name ?? null)
                                : null;
                          const busy = bindingBusyKey === `${cred.id}:${raw}`;
                          const subText = !defaults.supported(raw)
                            ? t("accountChoice.upgrade")
                            : isBoundToThis
                              ? t("accounts.vaultAssignStatusBoundThis")
                              : otherBoundLabel
                                ? t("accounts.vaultAssignStatusBoundOther", { label: otherBoundLabel })
                                : exec.readiness.status === "needs-login"
                                  ? t("set.agents.needsLogin")
                                  : t("accounts.vaultAssignStatusNative");
                          return (
                            <div className="acct-bind-row" key={exec.id}>
                              <span className="set-logo" style={{ width: 22, height: 22 }}>
                                <ExecLogo executor={exec.id} />
                              </span>
                              <div className="acct-bind-copy">
                                <b>{exec.name}</b>
                                <small
                                  className={exec.readiness.status === "needs-login" && !isBoundToThis ? "is-att" : ""}
                                >
                                  {subText} ·{" "}
                                  {t("accountChoice.impact", {
                                    scope: t("accounts.scopeDefault"),
                                    executor: exec.name,
                                  })}
                                </small>
                              </div>
                              <button
                                type="button"
                                role="switch"
                                className="switch"
                                aria-checked={isBoundToThis}
                                aria-label={`${cred.label} · ${exec.name}`}
                                disabled={!defaults.supported(raw) || busy || bindingBusyKey !== null}
                                onClick={() => void toggleCredentialAgentBinding(cred, exec, isBoundToThis)}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <small className="acct-drawer-foot">{t("accounts.vaultAssignEmpty")}</small>
                    )}

                    {compatibleExternalExecs.length > 0 && (projects.length > 0 || workspaces.length > 0) ? (
                      <div className="acct-scope-block">
                        <div className="acct-scope-head">
                          <span className="acct-drawer-head">{t("accounts.scopeBindingsTitle")}</span>
                          <button
                            type="button"
                            className="btn xs"
                            disabled={
                              bindingBusyKey !== null ||
                              !compatibleExternalExecs.some((exec) => defaults.supported(rawExecId(exec.id)))
                            }
                            onClick={(ev) => {
                              const items: MenuItem[] = [];
                              for (const exec of compatibleExternalExecs) {
                                if (!defaults.supported(rawExecId(exec.id))) continue;
                                for (const proj of projects.slice(0, 8)) {
                                  items.push({
                                    label: `${exec.name} · ${proj.name}`,
                                    sub: t("accounts.scopeProject"),
                                    icon: "folder",
                                    run: () =>
                                      void addScopedCredentialBinding(cred, exec, {
                                        kind: "project",
                                        projectId: proj.id,
                                        label: proj.name,
                                      }),
                                  });
                                }
                                for (const ws of workspaces.slice(0, 8)) {
                                  items.push({
                                    label: `${exec.name} · ${ws.name}`,
                                    sub: t("accounts.scopeWorkspace"),
                                    icon: "branch",
                                    run: () =>
                                      void addScopedCredentialBinding(cred, exec, {
                                        kind: "workspace",
                                        workspaceId: ws.id,
                                        label: ws.name,
                                      }),
                                  });
                                }
                              }
                              if (items.length > 0) {
                                api.overlays.menu(ev.currentTarget, items.slice(0, 20), { align: "end" });
                              }
                            }}
                          >
                            <Icon name="plus" cls="xs" />
                            {t("accounts.scopeBindingAdd")}
                          </button>
                        </div>
                        {(() => {
                          const scopedBindings = bindings.filter(
                            (b) =>
                              b.scope.kind !== "executor_default" &&
                              b.target.kind === "host_credential" &&
                              b.target.credentialId === cred.id,
                          );
                          if (scopedBindings.length === 0) return null;
                          return (
                            <div className="acct-scope-chips">
                              {scopedBindings.map((b) => {
                                const execName =
                                  executors.find((e) => rawExecId(e.id) === b.executor)?.name ?? b.executor;
                                const scope = b.scope;
                                const scopeName =
                                  scope.kind === "project"
                                    ? (projects.find((p) => p.id === scope.projectId)?.name ?? scope.projectId)
                                    : scope.kind === "workspace"
                                      ? (hostState.workspaces?.find((w) => w.id === scope.workspaceId)?.name ??
                                        scope.workspaceId)
                                      : "";
                                return (
                                  <span className="acct-scope-pill" key={b.id}>
                                    <span>
                                      {execName} · {scopeName}
                                    </span>
                                    <button
                                      type="button"
                                      aria-label={t("accounts.scopeBindingRemove")}
                                      disabled={!defaults.supported(b.executor) || bindingBusyKey !== null}
                                      onClick={() => void removeScopedBinding(b.id)}
                                    >
                                      <Icon name="x" cls="xs" />
                                    </button>
                                  </span>
                                );
                              })}
                            </div>
                          );
                        })()}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })
        ) : (
          <div className="set-row">
            <div className="rt">
              <span className="set-sub">{t("accounts.vaultEmpty")}</span>
            </div>
          </div>
        )}
      </SetSection>
    );
  };
  const renderSignIns = (sections: AccountSections, tools: ExecutorInfo[]) => {
    if (sections.filtered && !tools.length) return null;
    return (
      <SetSection
        key="native"
        setting="accounts.nativeSection"
        title={t("accounts.nativeSection")}
        actions={
          !tools.length && onNavigateAgents ? (
            <button type="button" className="btn xs ghost" onClick={onNavigateAgents}>
              {t("set.providers.openAgents")}
              <Icon name="arrowR" cls="xs" />
            </button>
          ) : undefined
        }
      >
        {tools.length > 0 ? (
          tools.map((e) => {
            const rawId = rawExecId(e.id);
            const activeAcct = uniqueActiveAccount(e.auth);
            const controls = activeAcct && sections.native.get(activeAcct);
            const receiptMissing = !!targetClient.agentAuth?.confirmLogin && !e.accountLifecycle?.loginReceipt;
            const accounts = e.auth?.accounts ?? [];
            const [readiness, tone] = statusChip(t, e);
            const statusFor = (item: AccountSummary) => sections.native.get(item)?.loginStatus ?? accountStatus(item);
            const activeStatus = activeAcct && statusFor(activeAcct);
            const needsLogin = activeStatus === "expired" || activeStatus === "invalid";
            const connectedIdentity = activeAcct
              ? [
                  activeAcct.email ?? activeAcct.displayName ?? activeAcct.id,
                  activeAcct.provider,
                  activeAcct.plan,
                  loginScopeLabel(activeAcct, accounts),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : e.readiness.status === "error" || e.readiness.status === "partial"
                ? e.readiness.message
                : null;
            const magpie = activeAcct?.source === "host_vault" && activeAcct.provider === "magpie";
            const execBinding = defaultBindingByExec.get(rawId);
            const destination = executorSignIn(e, execBinding, profiles, activeStatus ?? undefined);
            const login = activeAcct && displayedLogin(activeAcct, execBinding, profiles, credentials);
            const pool =
              destination.kind === "pool"
                ? accountPools.find((item) => item.executor === rawId && item.id === destination.poolId)
                : undefined;
            const pending = destination.kind === "unavailable" || (destination.kind === "pool" && !pool);
            const probe = destination.kind === "probe";
            const needsUpgrade = destination.kind === "signIn" && !supportsTargetedLogin(e);
            const signInDisabled =
              !connected ||
              !!authActionBusy ||
              needsUpgrade ||
              (probe && (!!probingProfileId || !targetClient.profiles));
            const canSwitch = Boolean(
              canAuth &&
                supportsTargetedLogin(e) &&
                login &&
                activeAcct &&
                accounts.length > 1 &&
                e.auth?.canSwitchAccount &&
                targetClient.agentAuth,
            );
            // Ordinary maintenance shares a single menu with sign-out. Keep recovery and
            // switching available without opening it, and never nest a provider picker.
            const maintenance: MenuItem[] = [];
            if (
              canAuth &&
              supportsTargetedLogin(e) &&
              activeAcct &&
              login &&
              e.auth?.canLogout &&
              targetClient.agentAuth
            ) {
              const byProvider = rawId === "opencode" && e.auth.topology === "multi-provider" && accounts.length > 1;
              const targets = byProvider
                ? accounts.filter(
                    (a) =>
                      a.stableIdentity &&
                      (a.source === "native_store" || (login.profile && a.source === "isolated_profile")),
                  )
                : [activeAcct];
              for (const account of targets) {
                maintenance.push({
                  label: byProvider
                    ? `${t("accounts.logout")} · ${account.displayName ?? account.provider}`
                    : magpie
                      ? t("host.disconnect")
                      : t("accounts.logout"),
                  ...(byProvider
                    ? {
                        sub: [
                          login.profile?.name ?? t("accountChoice.sharedLogin"),
                          account.provider,
                          loginScopeLabel(account, accounts),
                          account.id,
                        ]
                          .filter(Boolean)
                          .join(" · "),
                      }
                    : {}),
                  danger: true,
                  disabled: receiptMissing,
                  run: () => void changeLogin(e, account),
                });
              }
            }
            const needsSharedSignIn = (item: AccountSummary) =>
              canSwitch &&
              destination.kind === "signIn" &&
              destination.ready &&
              !destination.profile &&
              !item.isActive &&
              item.source === "native_store" &&
              item.authKind === "subscription_oauth" &&
              (statusFor(item) === "expired" || statusFor(item) === "invalid");
            const methodInMenu =
              destination.kind === "signIn" &&
              destination.ready &&
              maintenance.length > 0 &&
              !accounts.some(needsSharedSignIn);
            if (methodInMenu) {
              maintenance.unshift({
                label: t("auth.chooseMethod"),
                icon: "key",
                disabled: signInDisabled,
                run: () => signInExecutor(e, destination),
              });
            }
            // Switch-only identities belong in the switch menu. Keep a direct action when
            // the login can actually be pinned, needs attention, or is a search result.
            const alternatives = accounts.flatMap((item) => {
              if (item === activeAcct) return [];
              const option = sections.native.get(item);
              if (!option || (!sections.filtered && canSwitch && !option.chat && !option.attention)) return [];
              return (
                <div key={option.identityId} className="acct-alternative">
                  <span id={option.identityId} className="set-sub">
                    {[item.email ?? item.displayName ?? item.id, loginScopeLabel(item, accounts), item.provider]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {option.reading}
                  {needsSharedSignIn(item) && (
                    <span className="set-sub">{t("accounts.profileAction.otherSignIn")}</span>
                  )}
                  {option.chat || option.check ? (
                    <div className="acct-alternative-actions">
                      {option.check}
                      {option.chat}
                    </div>
                  ) : null}
                </div>
              );
            });
            const boundCred =
              execBinding?.target.kind === "host_credential"
                ? (credentialById.get(execBinding.target.credentialId) ?? null)
                : null;
            const nativeGatewayHost = (() => {
              if (boundCred) return null;
              const rawUrl = activeAcct?.endpoint || null;
              if (rawUrl) {
                try {
                  return new URL(rawUrl).host || rawUrl;
                } catch {
                  return rawUrl.replace(/^https?:\/\//i, "").split("/")[0] || rawUrl;
                }
              }
              return e.environment?.detectedGateway ?? null;
            })();
            return (
              <article className="set-row acct-native-login" aria-label={e.name} tabIndex={-1} key={e.id}>
                <span className="set-logo" style={{ width: 28, height: 28 }}>
                  <ExecLogo executor={e.id} />
                </span>
                <div className="rt">
                  <div id={controls?.identityId}>
                    <div className="rt-title">
                      <b>{e.name}</b>
                      {needsLogin ? (
                        <span className="set-status err">
                          {t(activeStatus === "invalid" ? "accounts.profileAction.invalid" : "accounts.statusExpired")}
                        </span>
                      ) : (tone !== "ok" || controls?.showReady) &&
                        (activeAcct ||
                          (e.readiness.status !== "ready" &&
                            (e.readiness.status !== "needs-login" || !canAuth || pending || pool))) ? (
                        <span className={`set-status ${tone}`}>{readiness}</span>
                      ) : null}
                      {pool ? (
                        <span className="ag-prov-badge is-native">
                          {t("accounts.profileAction.pool", { name: pool.name })}
                        </span>
                      ) : (destination.kind === "signIn" || probe) && destination.profile ? (
                        <span className="ag-prov-badge is-native">
                          {t("flow.isolatedBadge", { name: destination.profile.name })}
                        </span>
                      ) : boundCred ? (
                        <span className="ag-prov-badge is-native">
                          {t("accounts.nativeBoundBadge", { label: boundCred.label })}
                        </span>
                      ) : nativeGatewayHost ? (
                        <span className="ag-prov-badge is-native">
                          {t("accounts.nativeGatewayBadge", { host: nativeGatewayHost })}
                        </span>
                      ) : null}
                    </div>
                    {connectedIdentity && <span className="set-sub">{connectedIdentity}</span>}
                  </div>
                  {controls?.reading}
                  {pending && <span className="set-sub">{t("accountChoice.unavailable")}</span>}
                  {alternatives}
                </div>
                <div className="ctl">
                  {controls?.check}
                  {controls?.chat}
                  {canSwitch && activeAcct && login ? (
                    <button
                      type="button"
                      className="btn xs"
                      data-shared-login-action=""
                      aria-haspopup="menu"
                      aria-describedby={
                        [controls?.identityId, receiptMissing && sections.upgradeId].filter(Boolean).join(" ") ||
                        undefined
                      }
                      disabled={!connected || !!authActionBusy || receiptMissing}
                      onClick={(event) =>
                        api.overlays.menu(
                          event.currentTarget,
                          [...accounts]
                            .sort((a, b) => {
                              const rank = (s: typeof a.status) =>
                                s === "active" || s === "available"
                                  ? 2
                                  : s === "rate_limited"
                                    ? 0
                                    : s === "expired" || s === "invalid"
                                      ? -1
                                      : 1;
                              const diff = rank(statusFor(b) ?? b.status) - rank(statusFor(a) ?? a.status);
                              return diff !== 0 ? diff : Number(b.isActive) - Number(a.isActive);
                            })
                            .map((a) => {
                              const status = statusFor(a);
                              const statusLabel =
                                status === "rate_limited"
                                  ? t("accounts.statusRateLimited")
                                  : status === "invalid"
                                    ? t("accounts.profileAction.invalid")
                                    : status === "expired"
                                      ? t("accounts.statusExpired")
                                      : null;
                              return {
                                label: a.email ?? a.displayName ?? a.id,
                                sub: [
                                  login.profile?.name ?? t("accountChoice.sharedLogin"),
                                  a.provider,
                                  statusLabel,
                                  a.plan,
                                  loginScopeLabel(a, accounts),
                                ]
                                  .filter(Boolean)
                                  .join(" · "),
                                checked: a.isActive,
                                disabled:
                                  a.isActive ||
                                  a.stableIdentity !== true ||
                                  (a.source !== "native_store" &&
                                    !(login.profile && a.source === "isolated_profile")) ||
                                  status === "expired" ||
                                  status === "invalid",
                                run: () => changeLogin(e, activeAcct, a),
                              };
                            }),
                          { align: "end" },
                        )
                      }
                    >
                      {t("accounts.switchAccount")}
                    </button>
                  ) : null}
                  {canAuth && (probe || (destination.kind === "signIn" && !methodInMenu)) ? (
                    <button
                      type="button"
                      className={
                        probe ? "btn xs" : destination.ready ? "btn xs ghost" : needsLogin ? "btn xs primary" : "btn xs"
                      }
                      aria-describedby={
                        [controls?.identityId, needsUpgrade && sections.upgradeId].filter(Boolean).join(" ") ||
                        undefined
                      }
                      disabled={signInDisabled}
                      onClick={() => signInExecutor(e, destination)}
                    >
                      {probe
                        ? t("accounts.profileProbe")
                        : destination.ready
                          ? t("accounts.profileAction.methods")
                          : t(destination.label)}
                    </button>
                  ) : null}
                  {maintenance.length > 0 ? (
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("agents.store.moreActions")}
                      aria-haspopup="menu"
                      aria-describedby={
                        [controls?.identityId, receiptMissing && sections.upgradeId].filter(Boolean).join(" ") ||
                        undefined
                      }
                      disabled={!connected || !!authActionBusy}
                      onClick={(event) => api.overlays.menu(event.currentTarget, maintenance, { align: "end" })}
                    >
                      <Icon name="more" cls="sm" />
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })
        ) : (
          <div className="set-row">
            <div className="rt">
              <span className="set-sub">{t("accounts.nativeEmpty")}</span>
            </div>
          </div>
        )}
      </SetSection>
    );
  };

  const renderSections = (sections: AccountSections) => {
    const visibleProfiles = profiles
      .filter((profile) => sections.profiles.has(profile.id))
      .sort((a, b) => (sections.profiles.get(a.id)?.rank ?? 0) - (sections.profiles.get(b.id)?.rank ?? 0));
    const tools = installedExternal.filter(
      (e) =>
        !sections.filtered ||
        sections.matchingTools.has(e.id) ||
        e.auth?.accounts.some((item) => sections.native.has(item)),
    );
    const upgrade =
      sections.requiresUpgrade ||
      (canAuth &&
        installedExternal.some((exec) => {
          const shown =
            tools.includes(exec) || visibleProfiles.some((profile) => profile.executor === rawExecId(exec.id));
          if (!shown) return false;
          return (
            !supportsTargetedLogin(exec) ||
            (!!targetClient.agentAuth?.confirmLogin &&
              !exec.accountLifecycle?.loginReceipt &&
              (exec.auth?.canLogout || exec.auth?.canSwitchAccount))
          );
        }));
    return (
      <>
        {upgrade && (
          <p className="set-sub" id={sections.upgradeId}>
            {t("accountChoice.upgrade")}
          </p>
        )}
        {renderSignIns(sections, tools)}
        {!sections.filtered && pendingLocalServices.length > 0 ? (
          <section className="acct-service-banner" aria-label={t("accounts.localServices")}>
            <div className="ag-focus-head">
              <span className="ag-focus-head-title">
                <Icon name="sparkles" cls="sm" />
                {t("accounts.localServices")}
              </span>
              <span className="acct-banner-hint">{t("accounts.localServicesHint")}</span>
            </div>
            {pendingLocalServices.map((svc) => {
              const busy = adoptingId === svc.id;
              return (
                <div className="acct-service-row" key={svc.id}>
                  <span className="acct-cred-ico is-brand" aria-hidden="true">
                    <ProviderLogo provider={svc.kind} kind="custom_gateway" />
                  </span>
                  <div className="acct-service-copy">
                    <div className="acct-service-title">
                      <b>{svc.name}</b>
                      {svc.requiresAuth ? (
                        <span className="set-status att">{t("accounts.localServicesNeedsKey")}</span>
                      ) : (
                        <span className="set-status ok num">
                          <i className="acct-live-dot" aria-hidden="true" />
                          {svc.models.length > 0
                            ? `${t("accounts.localServicesRunning")} · ${t("accounts.localServicesModelsCount", { n: svc.models.length })}`
                            : t("accounts.localServicesRunning")}
                        </span>
                      )}
                    </div>
                    <small>
                      <span className="mono">{svc.baseUrl}</span>
                      <span> · {localServiceKindLabel(t, svc.kind)}</span>
                    </small>
                  </div>
                  <button
                    type="button"
                    className="btn xs primary"
                    disabled={!canAuth || vaultBlocked || adoptingId !== null}
                    onClick={() => void adoptLocalService(svc)}
                  >
                    {busy
                      ? t("accounts.localServicesAdopting")
                      : svc.requiresAuth
                        ? t("accounts.localServicesAdoptWithKey")
                        : t("accounts.localServicesAdopt")}
                  </button>
                </div>
              );
            })}
          </section>
        ) : null}

        {/* 2b. Transient Just-Adopted Ready Banner (dismissible; absent on subsequent visits) */}
        {justAdopted ? (
          <section className="acct-ready-banner" aria-live="polite">
            <div className="acct-service-row acct-ready-row">
              <span className="acct-cred-ico is-ok" aria-hidden="true">
                <Icon name="check" cls="sm" />
              </span>
              <div className="acct-service-copy">
                <div className="acct-service-title">
                  <b>{t("accounts.localServicesReadyTitle", { name: justAdopted.name })}</b>
                  {justAdopted.modelCount > 0 ? (
                    <span className="set-status ok num">
                      {t("accounts.localServicesReadyModels", { n: justAdopted.modelCount })}
                    </span>
                  ) : null}
                </div>
                <small className="acct-ready-sub">{t("accounts.localServicesReadySub")}</small>
              </div>
              <div className="acct-ready-acts">
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => pulseCredential(justAdopted.credentialId, true)}
                >
                  {t("accounts.localServicesLocate")}
                </button>
                <button
                  type="button"
                  className="ibtn xs"
                  aria-label={t("accounts.localServicesDismiss")}
                  onClick={() => setJustAdopted(null)}
                >
                  <Icon name="x" cls="xs" />
                </button>
              </div>
            </div>
          </section>
        ) : null}

        {/* 2c. Model Gateways & API Credentials */}
        {renderVault(sections)}
        {visibleProfiles.length || (!sections.filtered && canAuth && targetClient.profiles) ? (
          <SetSection
            setting="accounts.profilesSection"
            title={t("accounts.profilesSection")}
            actions={
              canAuth && targetClient.profiles ? (
                <div className="acct-prof-actions">
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={discoveringAccounts}
                    onClick={() => void runAccountDiscovery({ openWizardOnResult: true })}
                  >
                    <Icon name="search" cls="xs" />
                    {discoveringAccounts ? t("accounts.discoverScanning") : t("accounts.discoverBtn")}
                  </button>
                  <button type="button" className="btn xs ghost" onClick={openImportWizard}>
                    <Icon name="key" cls="xs" />
                    {t("accounts.importBtn")}
                  </button>
                  <button type="button" className="btn sm primary" onClick={() => openAddProfileWizard()}>
                    <Icon name="plus" cls="xs" />
                    {t("accounts.profilesAdd")}
                  </button>
                </div>
              ) : undefined
            }
          >
            {unmanagedDiscovered.length > 0 && canAuth && targetClient.profiles ? (
              <div className="acct-discover-banner" data-testid="accounts-discover-banner">
                <div className="acct-discover-banner-main">
                  <div className="acct-discover-logos" aria-hidden="true">
                    {[...new Set(unmanagedDiscovered.map((c) => c.executor))].map((ex) => (
                      <span className="set-logo" key={ex} style={{ width: 22, height: 22 }}>
                        <ExecLogo executor={ex} />
                      </span>
                    ))}
                  </div>
                  <div className="acct-discover-copy">
                    <b>{t("accounts.discoverBannerTitle", { count: unmanagedDiscovered.length })}</b>
                    <span className="set-sub">{t("accounts.discoverBannerSub")}</span>
                  </div>
                </div>
                <button type="button" className="btn xs primary" onClick={openDiscoverWizard}>
                  {t("accounts.discoverReview")}
                </button>
              </div>
            ) : null}
            {profiles.length === 0 ? (
              <div className="set-row acct-profiles-empty">
                <span className="set-sub">
                  {t(connected ? "accounts.profilesEmpty" : "accountChoice.noOfflineReadings")}
                </span>
              </div>
            ) : null}
            {visibleProfiles.map((prof) => {
              const controls = sections.profiles.get(prof.id);
              if (!controls) return null;
              const isDefault = bindings.some(
                (b) =>
                  b.executor === prof.executor &&
                  b.scope.kind === "executor_default" &&
                  b.target.kind === "isolated_profile" &&
                  b.target.profileId === prof.id,
              );
              const exec = executors.find((e) => rawExecId(e.id) === prof.executor);
              const execInstalled = Boolean(exec && exec.readiness.status !== "not-installed");
              const profAcct = prof.lastAccountSummary;
              const status = controls.loginStatus;
              const profSignedIn = Boolean(
                !prof.loginUnconfirmed && profAcct && status !== "expired" && status !== "invalid",
              );
              const profStatusBadge = prof.loginUnconfirmed
                ? { cls: "att", label: t("accounts.vaultUnverified") }
                : status === "expired"
                  ? { cls: "err", label: t("accounts.statusExpired") }
                  : status === "invalid"
                    ? {
                        cls: "err",
                        label: t(
                          profAcct?.authKind === "subscription_oauth"
                            ? "accounts.profileAction.invalid"
                            : "accounts.vaultInvalid",
                        ),
                      }
                    : status === "rate_limited"
                      ? { cls: "att", label: t("accounts.statusRateLimited") }
                      : profSignedIn
                        ? { cls: "ok", label: t("set.agents.ready") }
                        : { cls: "att", label: t("accounts.vaultUnverified") };
              const profileScopedBindings = bindings.filter(
                (b) =>
                  b.executor === prof.executor &&
                  b.scope.kind !== "executor_default" &&
                  b.target.kind === "isolated_profile" &&
                  b.target.profileId === prof.id,
              );
              const rename = () =>
                formDialog(api.overlays, {
                  title: t("common.rename"),
                  sub: exec?.name ?? prof.executor,
                  ok: t("common.save"),
                  fields: [{ id: "name", label: t("common.name"), value: prof.name }],
                  submit: async (values) => {
                    const name = values.name?.trim();
                    if (!name) return { field: "name", message: t("common.nameRequired") };
                    if (profiles.some((p) => p.executor === prof.executor && p.id !== prof.id && p.name === name))
                      return { field: "name", message: t("accounts.profileDuplicate") };
                    await targetClient.profiles?.update(prof.id, { name });
                    void quotas.refresh();
                    return null;
                  },
                });
              const checkOnly = profileNeedsCheck(prof);
              const showMethod = !checkOnly && profSignedIn;
              const openProfileMenu = (anchor: HTMLElement) => {
                const items: MenuItem[] = [];
                if (exec && execInstalled && showMethod) {
                  items.push({
                    label: t("auth.chooseMethod"),
                    icon: "key",
                    disabled: !supportsTargetedLogin(exec)
                      ? t("accountChoice.upgrade")
                      : !!authActionBusy || probingProfileId === prof.id,
                    run: () => signInProfile(exec, prof),
                  });
                }
                if (targetClient.profiles) {
                  items.push({
                    label: t("common.rename"),
                    icon: "edit",
                    run: () => {
                      rename();
                    },
                  });
                  if (execInstalled)
                    items.push({
                      label: t("accounts.profileAddAnother"),
                      icon: "plus",
                      run: () => openAddProfileWizard(prof.executor),
                    });
                }
                items.push(...controls.menu(anchor));
                if (targetClient.profiles && !controls.check && !checkOnly) {
                  items.push({
                    label: t("accounts.profileProbe"),
                    icon: "reload",
                    disabled: !!probingProfileId,
                    run: () => probeProfile(prof),
                  });
                }
                if (
                  exec &&
                  supportsTargetedLogin(exec) &&
                  profSignedIn &&
                  profAcct &&
                  displayedLogin(profAcct, undefined, profiles, credentials, prof) &&
                  !checkOnly &&
                  targetClient.agentAuth &&
                  (exec.auth?.canLogout || (exec.auth?.supportsIsolatedProfiles && !exec.auth.accounts.length))
                ) {
                  items.push({
                    label: t("accounts.logout"),
                    danger: true,
                    disabled:
                      targetClient.agentAuth.confirmLogin && !exec.accountLifecycle?.loginReceipt
                        ? t("accountChoice.upgrade")
                        : !connected || !!authActionBusy,
                    run: () => changeLogin(exec, profAcct, undefined, prof),
                  });
                }
                if (local && api.platform.revealPath) {
                  items.push({
                    label: t("accounts.profileRevealDir"),
                    icon: "folder",
                    run: () => void api.platform.revealPath?.(prof.directory),
                  });
                }
                items.push({ sep: true });
                items.push({
                  label: t("common.delete"),
                  icon: "trash",
                  danger: true,
                  run: () => void removeProfile(prof),
                });
                api.overlays.menu(anchor, items, { align: "end" });
              };
              return (
                <article
                  className="set-row acct-profile-row"
                  tabIndex={-1}
                  ref={sections.focusProfile(prof.id)}
                  key={prof.id}
                  aria-label={prof.name}
                  data-od-id={`profile.${prof.id}`}
                >
                  <span className="set-logo" style={{ width: 26, height: 26 }}>
                    <ExecLogo executor={prof.executor} />
                  </span>
                  <div className="rt">
                    <div id={controls.identityId}>
                      <div className="rt-title">
                        <b>{prof.name}</b>
                        {profiles.some(
                          (p) => p.id !== prof.id && p.executor === prof.executor && p.name === prof.name,
                        ) ? (
                          <span className="set-sub mono">{prof.id.slice(-6)}</span>
                        ) : null}
                        {(controls.showReady || profStatusBadge.cls !== "ok") && (
                          <span className={`set-status ${profStatusBadge.cls}`}>{profStatusBadge.label}</span>
                        )}
                        <span className={`ag-prov-badge${prof.mode === "managed" ? " is-native" : ""}`}>
                          {prof.mode === "managed" ? t("accounts.profileManaged") : t("accounts.profileExternal")}
                        </span>
                        {prof.vaultSecretBacked ? (
                          <span className="ag-prov-badge is-native">{t("accounts.profileVaultBadge")}</span>
                        ) : null}
                        {isDefault ? <span className="set-status ok">{t("accounts.scopeDefault")}</span> : null}
                      </div>
                      <span className="set-sub acct-profile-id">
                        {[
                          exec?.name ?? prof.executor,
                          profAcct?.email ?? prof.authCredentialHint ?? profAcct?.displayName ?? prof.sourceHint,
                          profAcct?.orgOrWorkspace ?? profAcct?.organizationId,
                          profAcct?.plan,
                        ]
                          .filter((value, i, values) => value && value !== prof.name && values.indexOf(value) === i)
                          .join(" · ")}
                      </span>
                    </div>
                    {controls.reading}
                    {profileScopedBindings.length > 0 ? (
                      <div className="acct-scope-chips" style={{ marginTop: 6 }}>
                        {profileScopedBindings.map((b) => {
                          const scope = b.scope;
                          const scopeName =
                            scope.kind === "project"
                              ? (projects.find((p) => p.id === scope.projectId)?.name ?? scope.projectId)
                              : scope.kind === "workspace"
                                ? (hostState.workspaces?.find((w) => w.id === scope.workspaceId)?.name ??
                                  scope.workspaceId)
                                : "";
                          return (
                            <span className="acct-scope-pill" key={b.id}>
                              <span>{scopeName}</span>
                              {canAuth && targetClient.bindings ? (
                                <button
                                  type="button"
                                  aria-label={`${t("accounts.scopeBindingRemove")} · ${scopeName}`}
                                  disabled={!connected || !defaults.supported(b.executor) || bindingBusyKey !== null}
                                  onClick={() => void removeScopedBinding(b.id)}
                                >
                                  <Icon name="x" cls="xs" />
                                </button>
                              ) : null}
                            </span>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                  {canAuth ? (
                    <div className="ctl">
                      {controls.check}
                      {exec && execInstalled && profSignedIn && controls.chat}
                      {prof.importRecovery?.canRollback ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          disabled={!connected || !!probingProfileId}
                          onClick={() => void undoImport(prof)}
                        >
                          {t("accounts.profileAction.undo")}
                        </button>
                      ) : null}
                      {exec && execInstalled && !showMethod && !(checkOnly && controls.check) ? (
                        <button
                          type="button"
                          className={checkOnly ? "btn sm" : "btn sm primary"}
                          disabled={
                            !connected ||
                            !!authActionBusy ||
                            !!probingProfileId ||
                            (checkOnly ? !targetClient.profiles : !supportsTargetedLogin(exec))
                          }
                          aria-describedby={
                            !checkOnly && !supportsTargetedLogin(exec)
                              ? `${controls.identityId} ${sections.upgradeId}`
                              : controls.identityId
                          }
                          onClick={() => (checkOnly ? void probeProfile(prof) : signInProfile(exec, prof))}
                        >
                          {probingProfileId === prof.id ? <span className="spin" aria-hidden="true" /> : null}
                          {checkOnly
                            ? t("accounts.profileProbe")
                            : profAcct?.authKind === "subscription_oauth" &&
                                (status === "expired" || status === "invalid")
                              ? t("accounts.relogin")
                              : t("accounts.signIn")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("agents.store.moreActions")}
                        aria-haspopup="menu"
                        disabled={!connected}
                        aria-describedby={controls.identityId}
                        onClick={(ev) => openProfileMenu(ev.currentTarget)}
                      >
                        <Icon name="more" cls="sm" />
                      </button>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </SetSection>
        ) : null}
        {!sections.filtered && (accountPools.length > 0 || (canAuth && targetClient.pools)) ? (
          <AccountPoolsSection
            showReviewNotices={false}
            api={api}
            targetClient={targetClient}
            canAuth={canAuth}
            pools={accountPools}
            profiles={profiles}
            credentials={credentials}
            bindings={bindings}
            executors={choiceExecutors}
            quotas={displayedQuotas}
            projects={projects}
            workspaces={workspaces}
          />
        ) : null}

        {sections.subscriptions.length > 0 && (
          <SetSection title={t("accounts.overview")}>
            <AccountQuotaList
              quotas={sections.subscriptions}
              now={Date.now()}
              showAll
              actions={{
                local,
                recheck: connected && canReadQuotas && getQuotas ? recheckQuotas : undefined,
                upstream,
                refreshing: quotas.loading || quotas.refreshing,
                busyId: authActionBusy,
              }}
            />
          </SetSection>
        )}
      </>
    );
  };

  return (
    <div ref={pageRootRef}>
      <PageHead
        title={t("accounts.title")}
        actions={<HostPicker sources={sources} value={effectiveKey} onChange={setHostKey} />}
      />

      {showWebStepUpBanner ? <StepUpInlinePanel client={targetClient} onUnlocked={() => loadVaultStatus()} /> : null}

      {canAuth && connected && targetClient.agentAuth?.confirmLogin && (
        <LoginActionNotices key={quotaResource.key} api={api} client={targetClient} />
      )}
      {canAuth && vaultBlocked ? (
        <section
          className="acct-service-banner acct-vault-recovery"
          aria-label={t("accounts.vaultProtected")}
          aria-busy={checkingVault}
        >
          <div className="acct-vault-actions">
            <div className="acct-service-copy" role="status">
              <b className="acct-service-title">
                <Icon name="shield" cls="sm" />
                {checkingVault ? t("accounts.vaultChecking") : t("accounts.vaultProtected")}
              </b>
              <p>{t("accounts.vaultProtectedHint")}</p>
            </div>
            <div className="acct-vault-choices">
              {credentials.length > 0 ? (
                <button
                  type="button"
                  className="btn xs"
                  aria-expanded={showAffected}
                  onClick={() => setShowAffected((v) => !v)}
                >
                  {t("accounts.vaultAffected")}
                  <Icon name={showAffected ? "down" : "chev"} cls="xs" />
                </button>
              ) : null}
              <button
                type="button"
                className="btn xs primary"
                disabled={!connected || checkingVault}
                onClick={() => void recoverVault("recheck")}
              >
                {t("accounts.vaultRecheck")}
              </button>
              {vaultStatus?.canRestore ? (
                <button
                  type="button"
                  className="btn xs"
                  disabled={!connected || checkingVault}
                  onClick={() => void recoverVault("restore")}
                >
                  {t("accounts.vaultRestore")}
                </button>
              ) : null}
            </div>
          </div>
          {showAffected ? (
            <ul>
              {credentials.map((c) => (
                <li key={c.id}>
                  {c.label}
                  {c.usedBy.length
                    ? " · " +
                      formatList(
                        c.usedBy.map((u) => formatUsageRefLabel(u, t, executors)),
                        locale,
                      )
                    : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      <AccountCenter
        key={quotaResource.key}
        offlineReadings={offlineReadings}
        revealProfile={revealProfile?.scope === quotaResource.key ? revealProfile : null}
        api={api}
        workspaceId={chatWorkspaceId}
        targetClient={targetClient}
        profiles={profiles}
        credentials={credentials}
        executors={choiceExecutors}
        pools={accountPools}
        projects={projects}
        workspaces={workspaces}
        bindings={bindings}
        quotas={displayedQuotas}
        canAuth={canAuth}
        connected={connected}
        loading={quotas.loading || quotas.refreshing}
        error={quotas.error}
        onRefresh={recheckQuotas}
        canRefresh={Boolean(getQuotas && canReadQuotas)}
        probingProfileId={probingProfileId}
        onProbe={(profile) => probeProfile(profile, !profile.loginUnconfirmed)}
        onAddProfile={openAddProfileWizard}
        onAddCredential={() =>
          vaultBlocked
            ? api.overlays.toast(t("accounts.vaultProtectedHint"), { kind: "err" })
            : openAddCredentialWizard()
        }
        onChat={startChat}
      >
        {renderSections}
      </AccountCenter>
      {pluginPreview && !storeBuild && connected && !activeSource?.capabilities && targetClient.plugins ? (
        <PluginProviders
          client={targetClient}
          address={activeSource?.reference ? scopeIdentifier(activeSource.reference, PLUGIN_HOME) : PLUGIN_HOME}
        />
      ) : null}
    </div>
  );
}

let nextCustomHeaderRowId = 0;
function makeCustomHeaderRowId(): string {
  nextCustomHeaderRowId += 1;
  return `hdr-${nextCustomHeaderRowId}`;
}

function AddCredentialWizardBody({
  isRemote,
  initial,
  onCreate,
  close,
}: {
  isRemote: boolean;
  initial?: AddCredentialInitial | undefined;
  onCreate: (
    input: {
      label: string;
      kind: HostCredentialKind;
      provider: string;
      secrets: Record<string, string>;
      baseUrl?: string | null;
      region?: string | null;
      headers?: Record<string, string>;
    },
    opts?: { skipVerify?: boolean },
  ) => Promise<void>;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const providers = useMemo(() => getProviderPresets(t, isRemote), [t, isRemote]);
  const fallbackPreset: ProviderPreset = providers[0] ?? {
    id: "openai-compatible",
    category: "gateway",
    label: t("accounts.preset.openaiCompatible"),
    kind: "api_key",
    placeholder: "sk-...",
    desc: "",
  };
  const initialPreset = useMemo(() => {
    if (!initial?.provider) return fallbackPreset;
    const exact = providers.find((p) => p.id === initial.provider);
    if (exact) return exact;
    const cat = getProviderCatalogEntry(initial.provider);
    return (
      (cat && providers.find((p) => p.id === cat.id)) ??
      providers.find((p) => p.id === "openai-compatible") ??
      fallbackPreset
    );
  }, [fallbackPreset, initial?.provider, providers]);

  const [category, setCategory] = useState<ProviderCategory>(initialPreset.category);
  const [provider, setProvider] = useState(initialPreset.id);
  const [gatewayProtocol, setGatewayProtocol] = useState<"openai" | "anthropic" | "gemini">(
    initialPreset.id === "anthropic-compatible"
      ? "anthropic"
      : initialPreset.id === "gemini-compatible"
        ? "gemini"
        : "openai",
  );
  const [explicitProvider, setExplicitProvider] = useState<string | null>(initial?.provider ?? null);
  const selected = providers.find((p) => p.id === provider) ?? fallbackPreset;
  const [label, setLabel] = useState(initial?.label ?? selected.label);
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const remoteMagpie = initial?.remoteMagpie === true && initial.provider === "magpie";
  const [baseUrl, setBaseUrl] = useState(remoteMagpie ? "" : (initial?.baseUrl ?? selected.defaultUrl ?? ""));
  const remoteBase = remoteMagpie ? remoteMagpieBaseUrl(baseUrl) : null;
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [region, setRegion] = useState("");
  const [customHeaders, setCustomHeaders] = useState<Array<{ id: string; key: string; value: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allowSkipVerify, setAllowSkipVerify] = useState(false);
  const secretInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initial?.baseUrl || initial?.hint) {
      requestAnimationFrame(() => secretInputRef.current?.focus());
    }
  }, [initial?.baseUrl, initial?.hint]);

  const selectProvider = (id: string) => {
    setProvider(id);
    setExplicitProvider(null);
    setAllowSkipVerify(false);
    setError(null);
    const next = providers.find((p) => p.id === id);
    if (next) {
      setCategory(next.category);
      setLabel(next.label);
      setBaseUrl(next.defaultUrl ?? "");
      if (next.id === "anthropic-compatible") setGatewayProtocol("anthropic");
      else if (next.id === "gemini-compatible") setGatewayProtocol("gemini");
      else if (next.id === "openai-compatible") setGatewayProtocol("openai");
    }
  };

  const detectedKey = useMemo(() => detectProviderFromApiKey(secret), [secret]);
  const detectedPreset = useMemo(() => {
    if (!detectedKey) return null;
    if (detectedKey.provider === provider) return null;
    if (selected.kind === "custom_gateway") return null;
    return providers.find((p) => p.id === detectedKey.provider) ?? null;
  }, [detectedKey, provider, providers, selected.kind]);

  const isCustomGatewayCard =
    provider === "openai-compatible" || provider === "anthropic-compatible" || provider === "gemini-compatible";
  const effectiveProviderId = useMemo(() => {
    if (explicitProvider) return explicitProvider;
    if (isCustomGatewayCard) {
      if (gatewayProtocol === "anthropic") return "anthropic-compatible";
      if (gatewayProtocol === "gemini") return "gemini-compatible";
      return "openai-compatible";
    }
    return selected.id;
  }, [explicitProvider, gatewayProtocol, isCustomGatewayCard, selected.id]);

  const allowsKeyless =
    !remoteMagpie &&
    (Boolean(selected.keylessAllowed) ||
      (Boolean(baseUrl.trim()) &&
        (selected.kind === "custom_gateway" || isLoopbackUrl(baseUrl.trim()) || initial?.kind === "custom_gateway")));
  const invalidKey = remoteMagpie && !!secret.trim() && isAnonymousMagpieKey(secret.trim());
  const canSubmit = Boolean(
    label.trim() && (secret.trim() || allowsKeyless) && (!remoteMagpie || (remoteBase && !invalidKey)),
  );

  const submit = async (skipVerify = false) => {
    if (busy || !canSubmit) return;
    setBusy(true);
    setError(null);
    const headerRecord: Record<string, string> = {};
    for (const row of customHeaders) {
      const k = row.key.trim();
      const v = row.value.trim();
      if (k && v) headerRecord[k] = v;
    }
    try {
      await onCreate(
        {
          label: label.trim(),
          kind: explicitProvider && initial?.kind ? initial.kind : selected.kind,
          provider: effectiveProviderId,
          secrets: { apiKey: secret.trim() || "local" },
          baseUrl: remoteBase ?? (baseUrl.trim() || null),
          ...(region.trim() ? { region: region.trim() } : {}),
          ...(Object.keys(headerRecord).length > 0 ? { headers: headerRecord } : {}),
        },
        { skipVerify },
      );
    } catch (err) {
      setError(formatUserError(err, t));
      if (!skipVerify && !remoteMagpie) setAllowSkipVerify(true);
    } finally {
      setBusy(false);
    }
  };

  const visiblePresets = useMemo(() => providers.filter((p) => p.category === category), [category, providers]);
  const categories: Array<{ id: ProviderCategory; label: string }> = [
    { id: "popular", label: t("accounts.cat.popular") },
    { id: "china", label: t("accounts.cat.china") },
    { id: "global", label: t("accounts.cat.global") },
    { id: "gateway", label: t("accounts.cat.gateway") },
  ];

  return (
    <div className="wiz-shell">
      <WizardStep stepKey="cred">
        <WizardHead
          title={t(remoteMagpie ? "magpie.addRemote" : "accounts.vaultWizardTitle")}
          sub={
            remoteMagpie
              ? t("magpie.directHint")
              : initial?.hint
                ? initial.hint
                : isRemote
                  ? `${t("ob.accounts.remoteHint")} · ${t("accounts.vaultSecretNote")}`
                  : t("accounts.vaultSecretNote")
          }
        />
        {!remoteMagpie && (
          <>
            <div className="acct-cat-tabs" role="tablist" aria-label={t("accounts.vaultProvider")}>
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={category === cat.id}
                  className={`acct-cat-pill${category === cat.id ? " is-active" : ""}`}
                  onClick={() => setCategory(cat.id)}
                >
                  {cat.label}
                </button>
              ))}
            </div>
            <WizardOptionGroup mode="radio" layout="grid" label={t("accounts.vaultProvider")}>
              {visiblePresets.map((p) => (
                <WizardOptionCard
                  key={p.id}
                  compact
                  leading={
                    <span className="acct-preset-logo">
                      <ProviderLogo provider={p.id} kind={p.kind} />
                    </span>
                  }
                  title={p.label}
                  description={p.desc}
                  selected={provider === p.id}
                  onSelect={() => selectProvider(p.id)}
                />
              ))}
            </WizardOptionGroup>
          </>
        )}
        {isCustomGatewayCard ? (
          <div className="field">
            <span className="field-l">{t("accounts.gatewayProtocol")}</span>
            <div className="acct-proto-pills">
              {(["openai", "anthropic", "gemini"] as const).map((proto) => (
                <button
                  key={proto}
                  type="button"
                  aria-pressed={gatewayProtocol === proto}
                  className={`acct-cat-pill${gatewayProtocol === proto ? " is-active" : ""}`}
                  onClick={() => setGatewayProtocol(proto)}
                >
                  {t(`accounts.gatewayProtocol.${proto}`)}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="vault-label">{t("accounts.vaultLabel")}</label>
          <input id="vault-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="field">
          <div className="acct-field-head">
            <label htmlFor="vault-secret">{t(remoteMagpie ? "magpie.secret" : "accounts.vaultSecret")}</label>
            {!remoteMagpie && (selected.apiKeyUrl || selected.billingUrl || selected.docsUrl) ? (
              <div className="acct-official-links">
                {selected.apiKeyUrl ? (
                  <button
                    type="button"
                    className="acct-ext-link"
                    onClick={() => {
                      if (selected.apiKeyUrl) openExternalUrl(selected.apiKeyUrl, api.platform);
                    }}
                  >
                    <span>{t("accounts.getApiKeyLink", { name: selected.label.split(" ")[0] ?? selected.label })}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ) : null}
                {selected.billingUrl ? (
                  <button
                    type="button"
                    className="acct-ext-link"
                    onClick={() => {
                      if (selected.billingUrl) openExternalUrl(selected.billingUrl, api.platform);
                    }}
                  >
                    <span>{t("accounts.openBillingLink")}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ) : null}
                {selected.docsUrl && !selected.apiKeyUrl ? (
                  <button
                    type="button"
                    className="acct-ext-link"
                    onClick={() => {
                      if (selected.docsUrl) openExternalUrl(selected.docsUrl, api.platform);
                    }}
                  >
                    <span>{t("accounts.openDocsLink")}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="auth-secret-wrap">
            <input
              ref={secretInputRef}
              id="vault-secret"
              type={showSecret ? "text" : "password"}
              autoComplete="off"
              className="input mono"
              placeholder={
                remoteMagpie
                  ? "sk-magpie-key-…"
                  : allowsKeyless
                    ? t("accounts.vaultSecretOptionalLocal")
                    : selected.placeholder
              }
              value={secret}
              onChange={(e) => {
                setSecret(e.target.value);
                if (allowSkipVerify) setAllowSkipVerify(false);
              }}
            />
            <button
              type="button"
              className="ibtn sm auth-secret-eye"
              aria-pressed={showSecret}
              aria-label={t(showSecret ? "auth.hideSecret" : "auth.showSecret")}
              onClick={() => setShowSecret((v) => !v)}
            >
              <Icon name={showSecret ? "unlock" : "read"} cls="sm" />
            </button>
          </div>
          {detectedPreset ? (
            <div className="acct-detect-bar" role="status">
              <span className="acct-preset-logo is-xs">
                <ProviderLogo provider={detectedPreset.id} kind={detectedPreset.kind} />
              </span>
              <span>{t("accounts.keyDetectedHint", { provider: detectedPreset.label })}</span>
              <button type="button" className="btn xs" onClick={() => selectProvider(detectedPreset.id)}>
                {t("accounts.keyDetectedSwitch", { provider: detectedPreset.label })}
              </button>
            </div>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor="vault-baseurl">{t(remoteMagpie ? "magpie.address" : "accounts.vaultBaseUrl")}</label>
          <input
            id="vault-baseurl"
            className="input mono"
            placeholder={
              remoteMagpie
                ? "https://magpie.example.com"
                : (selected.defaultUrl ?? t("ob.accounts.hostAddressPlaceholder"))
            }
            aria-invalid={remoteMagpie && !!baseUrl.trim() && !remoteBase}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              if (allowSkipVerify) setAllowSkipVerify(false);
            }}
          />
        </div>
        {invalidKey && (
          <div role="alert" className="notice err">
            {t("accounts.vaultInvalid")}
          </div>
        )}
        {remoteMagpie && baseUrl.trim() && !remoteBase && (
          <div role="alert" className="notice err">
            {t("magpie.invalidAddress")}
          </div>
        )}
        {remoteBase?.startsWith("http:") && (
          <div role="status" className="notice">
            {t("magpie.httpWarning")}
          </div>
        )}
        {!remoteMagpie && (
          <div className="acct-adv-wrap">
            <button
              type="button"
              className="btn xs ghost"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <Icon name={showAdvanced ? "down" : "chev"} cls="xs" />
              {t("accounts.advancedToggle")}
            </button>
            {showAdvanced ? (
              <div className="acct-adv-body">
                <div className="field">
                  <label htmlFor="vault-region">{t("accounts.regionLabel")}</label>
                  <input
                    id="vault-region"
                    className="input mono"
                    placeholder={t("accounts.regionPlaceholder")}
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                  />
                </div>
                <div className="field">
                  <div className="acct-field-head">
                    <span className="field-l">{t("accounts.customHeaders")}</span>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() =>
                        setCustomHeaders((prev) => [...prev, { id: makeCustomHeaderRowId(), key: "", value: "" }])
                      }
                    >
                      <Icon name="plus" cls="xs" />
                      {t("accounts.addHeader")}
                    </button>
                  </div>
                  {customHeaders.map((row) => (
                    <div className="acct-header-row" key={row.id}>
                      <input
                        className="input mono"
                        placeholder={t("accounts.headerNamePlaceholder")}
                        value={row.key}
                        onChange={(e) =>
                          setCustomHeaders((prev) =>
                            prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)),
                          )
                        }
                      />
                      <input
                        className="input mono"
                        placeholder={t("accounts.headerValuePlaceholder")}
                        value={row.value}
                        onChange={(e) =>
                          setCustomHeaders((prev) =>
                            prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="ibtn xs"
                        aria-label={t("accounts.removeHeader")}
                        onClick={() => setCustomHeaders((prev) => prev.filter((r) => r.id !== row.id))}
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        )}
        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
        {allowSkipVerify ? (
          <div className="auth-alt-action">
            <button type="button" className="btn sm" disabled={busy || !canSubmit} onClick={() => void submit(true)}>
              {t("auth.saveAnyway")}
            </button>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryType="button"
        primaryLabel={t(remoteMagpie ? "accounts.vaultSaveAndVerify" : "common.save")}
        primaryDisabled={busy || !canSubmit}
        onPrimary={() => void submit(false)}
      />
    </div>
  );
}

function EditCredentialDialogBody({
  cred,
  hint,
  onSave,
  close,
}: {
  cred: HostCredential;
  hint?: string | undefined;
  onSave: (patch: HostCredentialUpdate) => Promise<void>;
  close: () => void;
}) {
  const t = useT();
  const [label, setLabel] = useState(cred.label);
  const [baseUrl, setBaseUrl] = useState(cred.baseUrl ?? "");
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [region, setRegion] = useState(cred.region ?? "");
  const [customHeaders, setCustomHeaders] = useState<Array<{ id: string; key: string; value: string }>>([]);
  const [headersTouched, setHeadersTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const secretInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (hint) {
      requestAnimationFrame(() => secretInputRef.current?.focus());
    }
  }, [hint]);

  const submit = async () => {
    if (busy || !label.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const headersObj: Record<string, string> = {};
      for (const row of customHeaders) {
        const k = row.key.trim();
        if (k) headersObj[k] = row.value.trim();
      }
      await onSave({
        label: label.trim(),
        baseUrl: baseUrl.trim() || null,
        region: region.trim() || null,
        ...(headersTouched ? { headers: headersObj } : {}),
        ...(secret.trim() ? { secrets: { apiKey: secret.trim() } } : {}),
      });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-shell">
      <WizardStep stepKey="edit-cred">
        <WizardHead title={cred.label} sub={hint ?? t("accounts.vaultRotateHint")} />
        <div className="field">
          <label htmlFor="vault-edit-label">{t("accounts.vaultLabel")}</label>
          <input id="vault-edit-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="vault-edit-baseurl">{t("accounts.vaultBaseUrl")}</label>
          <input
            id="vault-edit-baseurl"
            className="input mono"
            placeholder="https://..."
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="vault-edit-secret">{t("accounts.vaultSecret")}</label>
          <div className="auth-secret-wrap">
            <input
              ref={secretInputRef}
              id="vault-edit-secret"
              type={showSecret ? "text" : "password"}
              autoComplete="off"
              className="input mono"
              placeholder={cred.hint}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
            <button
              type="button"
              className="ibtn sm auth-secret-eye"
              aria-pressed={showSecret}
              aria-label={t(showSecret ? "auth.hideSecret" : "auth.showSecret")}
              onClick={() => setShowSecret((v) => !v)}
            >
              <Icon name={showSecret ? "unlock" : "read"} cls="sm" />
            </button>
          </div>
        </div>
        <div className="acct-adv-wrap">
          <Disclosure
            variant="pill"
            summary={t("accounts.advancedToggle")}
            open={Boolean(cred.region || cred.headerNames.length > 0) || undefined}
          >
            <div className="acct-adv-body">
              <div className="field">
                <label htmlFor="vault-edit-region">{t("accounts.regionLabel")}</label>
                <input
                  id="vault-edit-region"
                  className="input mono"
                  placeholder={t("accounts.regionPlaceholder")}
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                />
              </div>
              <div className="field">
                <div className="acct-field-head">
                  <span className="field-l">
                    {t("accounts.customHeaders")}
                    {cred.headerNames.length > 0 && !headersTouched ? ` (${cred.headerNames.join(", ")})` : ""}
                  </span>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => {
                      setHeadersTouched(true);
                      setCustomHeaders((prev) => [...prev, { id: makeCustomHeaderRowId(), key: "", value: "" }]);
                    }}
                  >
                    <Icon name="plus" cls="xs" />
                    {t("accounts.addHeader")}
                  </button>
                </div>
                {customHeaders.map((row) => (
                  <div className="acct-header-row" key={row.id}>
                    <input
                      className="input mono"
                      placeholder={t("accounts.headerNamePlaceholder")}
                      value={row.key}
                      onChange={(e) => {
                        setHeadersTouched(true);
                        setCustomHeaders((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)),
                        );
                      }}
                    />
                    <input
                      className="input mono"
                      placeholder={t("accounts.headerValuePlaceholder")}
                      value={row.value}
                      onChange={(e) => {
                        setHeadersTouched(true);
                        setCustomHeaders((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)),
                        );
                      }}
                    />
                    <button
                      type="button"
                      className="ibtn xs"
                      aria-label={t("accounts.removeHeader")}
                      onClick={() => {
                        setHeadersTouched(true);
                        setCustomHeaders((prev) => prev.filter((r) => r.id !== row.id));
                      }}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </Disclosure>
        </div>
        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryType="button"
        primaryLabel={t("common.save")}
        primaryDisabled={busy || !label.trim()}
        onPrimary={() => void submit()}
      />
    </div>
  );
}

function AddProfileWizardBody({
  hostName,
  executors,
  existing,
  initialExecutor,
  targetClient,
  pickFolder,
  onCreate,
  close,
}: {
  hostName: string;
  executors: ExecutorInfo[];
  existing: readonly AgentProfile[];
  initialExecutor?: string | undefined;
  targetClient: HostClient;
  pickFolder?: (() => Promise<string | null>) | undefined;
  onCreate: (
    input:
      | { mode: "managed"; executor: string; name: string; cloneBaseConfig: boolean }
      | { mode: "external"; executor: string; name: string; directory: string },
  ) => Promise<void>;
  close: () => void;
}) {
  const t = useT();
  const [executor, setExecutor] = useState(
    initialExecutor ??
      rawExecId(
        executors.find(
          (e) => e.auth?.supportsIsolatedProfiles !== false && e.manifest?.supportsIsolatedProfiles !== false,
        )?.id ?? "",
      ),
  );
  const [search, setSearch] = useState("");
  const matches = executors.filter((e) =>
    [e.name, rawExecId(e.id)].some((v) => v.toLowerCase().includes(search.trim().toLowerCase())),
  );
  const selected = executors.find((e) => rawExecId(e.id) === executor);
  const available =
    !!selected &&
    selected.auth?.supportsIsolatedProfiles !== false &&
    selected.manifest?.supportsIsolatedProfiles !== false &&
    selected.readiness.status !== "not-installed";
  const [customName, setCustomName] = useState<string | null>(null);
  const names = new Set(existing.filter((p) => p.executor === executor).map((p) => p.name));
  const base = t("accounts.profileDefaultName");
  let suggestion = base;
  for (let i = 2; names.has(suggestion); i++) suggestion = `${base} ${i}`;
  const name = customName ?? suggestion;
  const duplicate = names.has(name.trim());
  const [mode, setMode] = useState<"managed" | "external">("managed");

  const [cloneBaseConfig, setCloneBaseConfig] = useState(true);
  const [directory, setDirectory] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!available || duplicate || busy || !name.trim() || (mode === "external" && !directory.trim())) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "managed") {
        await onCreate({ mode: "managed", executor, name: name.trim(), cloneBaseConfig });
      } else {
        await onCreate({ mode: "external", executor, name: name.trim(), directory: directory.trim() });
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-shell">
      <WizardStep stepKey="profile">
        <WizardHead title={`${selected?.name ?? t("set.agents")} · ${hostName}`} sub={t("accounts.profilesSubtitle")} />
        {executors.length > 6 ? (
          <input
            {...accountSearchProps(search, setSearch)}
            className="input"
            aria-label={t("set.agents.search")}
            placeholder={t("set.agents.search")}
          />
        ) : null}
        <fieldset className="acct-profile-options" aria-label={t("set.agents")}>
          {matches.map((e) => {
            const id = rawExecId(e.id);
            const supported =
              e.auth?.supportsIsolatedProfiles !== false && e.manifest?.supportsIsolatedProfiles !== false;
            return (
              <button
                type="button"
                className="btn"
                key={id}
                disabled={busy || !supported || e.readiness.status === "not-installed"}
                aria-pressed={id === executor}
                onClick={() => {
                  setExecutor(id);
                  setSearch("");
                  setError(null);
                }}
              >
                <ExecLogo executor={id} />
                <span className="ell">{e.name}</span>
                {id === executor ? <Icon name="check" cls="xs" /> : null}
              </button>
            );
          })}
          {!matches.length ? <span className="set-sub">{t("set.agents.noMatch", { q: search })}</span> : null}
        </fieldset>
        <div className="field">
          <label htmlFor="prof-name">{t("common.name")}</label>
          <input
            id="prof-name"
            className="input"
            maxLength={80}
            value={name}
            aria-invalid={duplicate}
            onChange={(e) => setCustomName(e.target.value)}
          />
          {duplicate ? (
            <span className="set-sub" role="alert">
              {t("accounts.profileDuplicate")}
            </span>
          ) : null}
        </div>
        <WizardOptionGroup mode="radio" layout="grid" label={t("accounts.profilesAdd")}>
          <WizardOptionCard
            compact
            icon="shield"
            title={t("accounts.profileManaged")}
            description={t("accounts.profileManagedDesc")}
            selected={mode === "managed"}
            onSelect={() => setMode("managed")}
          />
          <WizardOptionCard
            compact
            icon="folder"
            title={t("accounts.profileExternal")}
            description={t("accounts.profileExternalDesc")}
            selected={mode === "external"}
            onSelect={() => setMode("external")}
          />
        </WizardOptionGroup>
        {mode === "managed" ? (
          <WizardToggleList>
            <WizardToggleRow
              icon="copy"
              title={t("accounts.profileCloneOption")}
              description={t("accounts.profileCloneDesc")}
              checked={cloneBaseConfig}
              onChange={setCloneBaseConfig}
            />
          </WizardToggleList>
        ) : (
          <div className="field">
            <label htmlFor="prof-dir">{t("accounts.profileExternal")}</label>
            {pickFolder ? (
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  id="prof-dir"
                  className="input mono"
                  style={{ flex: 1 }}
                  value={directory}
                  onChange={(e) => setDirectory(e.target.value)}
                />
                <button
                  type="button"
                  className="btn sm"
                  onClick={async () => {
                    const picked = await pickFolder();
                    if (picked) setDirectory(picked);
                  }}
                >
                  <Icon name="folder" cls="xs" />
                </button>
              </div>
            ) : (
              <RemoteDirBrowser client={targetClient} value={directory} onChange={setDirectory} />
            )}
          </div>
        )}
        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
        {!available ? (
          <div className="notice att" role="status">
            {t("accounts.profileUnsupportedHint")}
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryType="button"
        primaryBusy={busy}
        primaryLabel={t("accounts.profileCreateAndLogin")}
        primaryDisabled={
          !available ||
          busy ||
          duplicate ||
          !name.trim() ||
          (mode === "external" && !directory.trim()) ||
          !selected ||
          !matches.includes(selected)
        }
        onPrimary={() => void submit()}
      />
    </div>
  );
}

function PluginProviders({ address, client }: { address: string; client: HostClient }) {
  const t = useT();
  const { target, data, offline } = usePluginList(address);
  if (!target?.operator || target.client !== client || !data?.canManage || data.safeMode?.enabled) return null;
  const providers = data.items.filter(
    (item) => item.provider && item.status === "active" && !item.unavailable && !item.dataLocked,
  );
  if (!providers.length) return null;
  return (
    <SetSection title={t("plugins.providers")}>
      {providers.map((item) => (
        <Row
          key={item.installationId}
          title={<bdi>{item.title}</bdi>}
          sub={<bdi dir="ltr">{item.provider?.baseUrl}</bdi>}
        >
          <ConnectProvider item={item} target={target} disabled={offline} />
        </Row>
      ))}
    </SetSection>
  );
}
