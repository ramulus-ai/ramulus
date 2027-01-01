// New-Agent draft tab: nothing exists until the first send, which
// issues agent.create and turns this tab into the Agent's conversation in place.
import "./new-agent-orchestration.css";
import { cacheScopeKey, type HostStore, newCommandId } from "@ramulus/client";
import {
  type AccountPool,
  type AgentAuthOverride,
  type AgentProfile,
  accountBindingPreview,
  type BuiltinSkillsPolicy,
  builtinSkillsPoliciesEqual,
  type CommandOf,
  type ExecutorBinding,
  effectiveAccountBinding,
  type HostCredential,
  isAllBuiltinSkillsEnabled,
  isExecutorCompatibleWithProvider,
  matchModelOption,
  normalizeBuiltinSkillsPolicy,
  type PeerHostSummary,
  type ProfilePackage,
  type Receipt,
  rawExecutorKey,
  type SuitePackage,
  unscopeIdentifier,
} from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { openConnectionPopover } from "../host/ConnectionControls.tsx";
import { useHostLabels } from "../host/display-names.ts";
import { buildConnectionGuidance, useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { runCommand, useEnsureDeferredSnapshot, useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import { updateComposerMemory, useComposerMemory } from "../model/host-composer-memory.ts";
import { permissionHostKey, useHostPermissionPrefs } from "../model/host-permission-settings.ts";
import { isRemote } from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { pluginPreview, storeBuild } from "../plugins/channel.ts";
import { rememberCreation } from "../plugins/creation.ts";
import { accountStatus } from "../settings/accounts/account-quotas.ts";
import { useAccountClock } from "../settings/accounts/use-account-clock.ts";
import { canManageAgentAuth, canManageAgentSoftware } from "../settings/agents/use-agent-software.ts";
import { useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { animateMobileCreate, captureMobileCreateComposer, handoffMobileCreate } from "../shell/stage-motion.ts";
import {
  forgetWorkspaceOrchDefault,
  pinWorkspaceOrchDefault,
  resolveInitialExecutor,
  resolvePreferredModelConfig,
  resolveWorkspaceOrchDefault,
} from "../state/composer-memory.ts";
import { reviewedDraftDefault } from "../state/draft-store.ts";
import { resolvePermission } from "../state/permissions.ts";
import {
  type ComposerPrefs,
  composerOf,
  type DraftSubmission,
  type StashedNewDraft,
  useUi,
} from "../state/ui-store.ts";
import type { DraftWorktreeState } from "../state/worktree-draft.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { WizardFooter, WizardHead, WizardStep, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { DraftBuiltinSkillsChip } from "./BuiltinSkillsPicker.tsx";
import { openEmptyDraft, reviewCarriedCreate } from "./CarriedCreateReview.tsx";
import { Composer, type ComposerProps } from "./Composer.tsx";
import {
  DraftOrchBar,
  resolveDraftOrchState,
  resolveProfileChoices,
  resolveSuiteChoices,
} from "./DraftOrchPickers.tsx";
import { DraftStarters } from "./DraftStarters.tsx";
import {
  DraftTargetBar,
  DraftTrayActions,
  DraftWorktreeFields,
  openDraftWorktreeOptions,
} from "./DraftTargetPickers.tsx";
import { DraftWelcome } from "./DraftWelcome.tsx";
import { agentKey, wsAndRest } from "./keys.ts";
import { preloadConversation } from "./lazy-surfaces.ts";
import {
  accountChoiceExecutor,
  accountDraftAuthority,
  accountDraftScope,
  accountMenuItems,
  accountRulePreview,
  choiceLabel,
  choiceQuota,
  credentialSummary,
  defaultScopeLabel,
  draftProfileOption,
  hasIndependentCredential,
  matchesNativeTarget,
  nativeAccountLabel,
  nativeTarget,
  poolChoicePreview,
  poolOption,
  profileLoginIssue,
  sharedAccount,
  switchSharedLogin,
} from "./model/account-choice.ts";
import { type OptimisticSend, recordFirstPrompt } from "./model/entries.ts";
import { useWorktreeBase } from "./model/worktree-telemetry.ts";
import { OpeningPrompt } from "./Thread.tsx";
import { useAuthorizedSubmission } from "./use-draft-submission.ts";
import {
  confirmWorktreeInstall,
  type InstallIssue,
  installIssueLabel,
  prepareWorktreeCommand,
  runWorktreeInstall,
  worktreeInstallCommand,
} from "./WorktreeInstall.tsx";
import { scopedCheckoutInput, sparseChoicesKey } from "./WorktreeScopePicker.tsx";

function AgentPeerPermissions({
  peers,
  initial,
  close,
  apply,
}: {
  peers: readonly PeerHostSummary[];
  initial: readonly string[];
  close: () => void;
  apply: (ids: string[]) => void;
}) {
  const t = useT();
  const [selected, setSelected] = useState([...initial]);
  return (
    <form
      className="wiz-form"
      onSubmit={(event) => {
        event.preventDefault();
        apply(selected);
        close();
      }}
    >
      <WizardStep stepKey="agent-peer-permissions">
        <WizardHead title={t("host.allowAgentDispatch")} sub={t("host.allowAgentDispatchDescription")} />
        <div className="wiz-scroll">
          <WizardToggleList>
            {peers.map((peer) => {
              const cap = peer.capacity;
              const loadPart = cap ? t("sb.hostLoad", { active: cap.slots.hostUsed }) : null;
              const platformPart = cap ? `${cap.platform.os}/${cap.platform.arch}` : null;
              const wsPart = peer.delegationWorkspaceIds?.length ? `${peer.delegationWorkspaceIds.length} ws` : null;
              const desc = [
                peer.connection === "live" ? t("orch.crossHost.peerOnline") : t("orch.crossHost.peerOffline"),
                loadPart,
                platformPart,
                wsPart,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <WizardToggleRow
                  key={peer.hostId}
                  icon="server"
                  title={peer.alias || peer.name}
                  description={desc}
                  checked={selected.includes(peer.hostId)}
                  onChange={(enabled) =>
                    setSelected((current) =>
                      enabled ? [...current, peer.hostId] : current.filter((id) => id !== peer.hostId),
                    )
                  }
                />
              );
            })}
          </WizardToggleList>
        </div>
      </WizardStep>
      <WizardFooter onCancel={close} primaryLabel={t("common.save")} />
    </form>
  );
}

type WorktreeAttempt = NonNullable<ComposerPrefs["pendingWorktree"]>;

type DraftFirstPrompt = OptimisticSend & { workspaceId: string };

function checkoutScope(host: HostStore, workspaceId: string) {
  const source = host.directory?.sourceForWorkspace(workspaceId);
  const scope = host.scopeForResource?.(workspaceId);
  return JSON.stringify([source?.key, source?.reference, scope ? cacheScopeKey(scope) : host.getState().host?.id]);
}

/** A creation receipt can arrive before its tree row. Keep the draft mounted across
 * that gap, with a bounded fallback when the stream is delayed. */
function waitForCreatedRow(host: HostStore, collection: "agents" | "workspaces", id: string) {
  const present = () => host.getState()[collection].some((row) => row.id === id);
  if (present()) return;
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, 250);
    const unsubscribe = (host.subscribeTree ?? host.subscribe)(() => {
      if (present()) finish();
    });
  });
}

function firstPromptFromSubmission(submission: DraftSubmission | undefined, tabKey: string): DraftFirstPrompt | null {
  if (submission?.command.type !== "agent.create") return null;
  const { commandId, text, mentions, attachments } = submission.command;
  return {
    agentId: tabKey,
    workspaceId: submission.command.workspaceId,
    commandId,
    text,
    mentions,
    ...(attachments ? { attachments } : {}),
    startedAt: submission.sentAt ?? Date.now(),
  };
}

const EMPTY_PROFILES: readonly AgentProfile[] = [];
const EMPTY_CREDS: readonly HostCredential[] = [];
const EMPTY_BINDINGS: readonly ExecutorBinding[] = [];
const EMPTY_POOLS: readonly AccountPool[] = [];

export function NewAgentDraft({
  tabKey,
  defaultWorkspaceId,
  layout = "tab",
}: {
  tabKey: string;
  defaultWorkspaceId?: string | null | undefined;
  layout?: "tab" | "mobile-hub";
}) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const hidden = useTabHidden();
  const t = useT();
  const locale = useLocale();
  const isMobileHub = layout === "mobile-hub";
  const keyWs = tabKey.includes(":") ? wsAndRest(tabKey).ws : "";
  const fallbackWs = defaultWorkspaceId ?? (keyWs || null);
  const prefs = useUi((s) => composerOf(s, tabKey));
  const pending = useAuthorizedSubmission(tabKey);
  const wsId = prefs.workspaceId ?? fallbackWs;
  const stashedDraft = useUi((s) => (wsId ? s.newDraftStash[wsId] : undefined));
  const ws = useHostTree((s) => {
    const exact = wsId ? s.workspaces.find((w) => w.id === wsId) : undefined;
    if (exact && (!isMobileHub || (!exact.archived && exact.role !== "companion"))) return exact;
    if (isMobileHub && fallbackWs) {
      const fb = s.workspaces.find((w) => w.id === fallbackWs && !w.archived && w.role !== "companion");
      if (fb) return fb;
    }
    return exact;
  });
  const composerMemory = useComposerMemory(ws?.id ?? wsId);
  const project = useHostTree((s) => s.projects.find((p) => p.id === ws?.projectId));
  const host = useHostTree((s) => s.host);
  const executors = useHostTree((s) => (ws ? api.host.executorsForWorkspace?.(ws.id) : null) ?? s.executors);
  const agents = useStableAgents();
  const workspaces = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  const labels = useHostLabels();
  const hostSources = useHostTree((s) => s.hostSources);
  const peers = useHostTree((s) => {
    const hostKey = permissionHostKey(api.host, { workspaceId: ws?.id ?? wsId });
    return typeof hostKey === "string" ? api.host.directory?.hostState?.(hostKey)?.peerHosts : s.peerHosts;
  });
  const draftHostKey = ws ? (api.host.directory?.sourceForWorkspace(ws.id)?.key ?? "local") : "local";
  const agentProfiles = useHostTree(
    (s) =>
      (api.host.directory?.hostState?.(draftHostKey) ?? (draftHostKey === "local" ? s : null))?.agentProfiles ??
      EMPTY_PROFILES,
  );
  const vaultCredentials = useHostTree(
    (s) =>
      (api.host.directory?.hostState?.(draftHostKey) ?? (draftHostKey === "local" ? s : null))?.vaultCredentials ??
      EMPTY_CREDS,
  );
  const executorBindings = useHostTree(
    (s) =>
      (api.host.directory?.hostState?.(draftHostKey) ?? (draftHostKey === "local" ? s : null))?.executorBindings ??
      EMPTY_BINDINGS,
  );
  const accountPools = useHostTree(
    (s) =>
      (api.host.directory?.hostState?.(draftHostKey) ?? (draftHostKey === "local" ? s : null))?.accountPools ??
      EMPTY_POOLS,
  );
  const authOverride = prefs.accountChoice;
  const rawExec = rawExecutorKey(prefs.executor);
  useAccountClock({ profiles: agentProfiles, executors, pools: accountPools });
  const activeExec = useMemo(() => {
    const current = executors.find((item) => rawExecutorKey(item.id) === rawExec);
    return current && accountChoiceExecutor(current, executorBindings, accountPools);
  }, [executors, rawExec, executorBindings, accountPools]);
  const effBinding = effectiveAccountBinding(
    executorBindings,
    rawExec ?? "",
    ws && unscopeIdentifier(ws.id),
    ws && unscopeIdentifier(ws.projectId),
  );
  const expectedDefault =
    ws && !authOverride && activeExec?.accountRoutingVersion && activeExec.kind === "external"
      ? accountBindingPreview(effBinding, {
          profile: (id) => agentProfiles.find((item) => item.id === id),
          credential: (id) => vaultCredentials.find((item) => item.id === id),
          pool: (id) => accountPools.find((item) => item.id === id),
          accounts: activeExec.auth?.accounts,
        })
      : null;
  const hasInput = useUi((state) => Boolean(state.drafts[tabKey] || state.draftMaterials[tabKey]?.length));
  const carriesHistory = useUi(
    (state) =>
      state.draftMaterials[tabKey]?.some(
        (item) =>
          item.kind === "context_bundle" ||
          (item.kind === "snippet" &&
            (!!item.sourceAgentId || item.sourceKind === "conversation" || item.sourceKind === "history")),
      ) ?? false,
  );
  const accountAuthority = ws && expectedDefault ? accountDraftAuthority(api.host, ws.id) : null;
  const previewForWorkspace = (workspaceId: string) =>
    ws && expectedDefault
      ? JSON.stringify([draftHostKey, accountAuthority, workspaceId, ws.projectId, rawExec, expectedDefault])
      : null;
  const preview = ws ? previewForWorkspace(ws.id) : null;
  const reviewedDefault = prefs.reviewedDefault ?? null;
  // Attachments, restored drafts and account changes can arrive without an editor event.
  useLayoutEffect(() => {
    if (pending) return;
    const next = reviewedDraftDefault(prefs, hasInput, preview);
    if (next === reviewedDefault) return;
    api.ui.getState().set((state) => ({
      comp: { ...state.comp, [tabKey]: { ...composerOf(state, tabKey), reviewedDefault: next } },
    }));
  }, [api.ui, hasInput, pending, prefs, preview, reviewedDefault, tabKey]);
  const defaultChanged = hasInput && !authOverride && reviewedDefault !== null && reviewedDefault !== preview;
  const setAuthOverride = (accountChoice: { executor: string; hostKey: string; target: AgentAuthOverride } | null) => {
    api.ui.getState().set((state) => ({
      comp: {
        ...state.comp,
        [tabKey]: {
          ...composerOf(state, tabKey),
          reviewedDefault: hasInput && !accountChoice ? preview : null,
          accountChoice: accountChoice && ws ? { ...accountChoice, scope: accountDraftScope(api.host, ws.id) } : null,
        },
      },
    }));
  };
  const [dispatchScope, setDispatchScope] = useState<{ workspaceId: string; peerIds: string[] } | null>(null);
  useEnsureDeferredSnapshot(!hidden && !!ws, "library", "accounts");
  const library = useHostTree((s) => s.library);
  const librarySettings = useHostTree((s) => s.librarySettings);
  const globalBuiltinSkills = useMemo(
    () => normalizeBuiltinSkillsPolicy(librarySettings?.builtinSkills),
    [librarySettings?.builtinSkills],
  );
  const effectiveBuiltinSkills = useMemo(
    () => normalizeBuiltinSkillsPolicy(prefs.builtinSkills ?? globalBuiltinSkills),
    [prefs.builtinSkills, globalBuiltinSkills],
  );
  const localCtrl = useLocalHostControl({
    enabled: Boolean(ws?.unavailable && (!ws.hostId || !host || ws.hostId === host.id)),
  });
  const conn = useConnectionOverview();
  const [acceptedRun, setAcceptedRun] = useState<{ id: string; prompt: DraftFirstPrompt } | null>(null);
  const waitingRunId = acceptedRun?.id ?? null;
  const waitingRun = useHostTree((s) => (waitingRunId ? s.runs.find((r) => r.id === waitingRunId) : undefined));
  const openingPrompt = firstPromptFromSubmission(pending, tabKey) ?? acceptedRun?.prompt ?? null;
  const wsOrchDefault = resolveWorkspaceOrchDefault(composerMemory, ws?.id ?? wsId);
  const suite = prefs.orchTouched ? (prefs.suite ?? null) : wsOrchDefault.suite;
  const profile = prefs.orchTouched ? (prefs.profile ?? null) : wsOrchDefault.profile;
  const autoSyncedReadOnlyRef = useRef(false);
  useEffect(() => {
    if (prefs.perm !== "read-only") autoSyncedReadOnlyRef.current = false;
  }, [prefs.perm]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const accountMenuButton = useRef<HTMLButtonElement>(null);
  const sendOrigin = useRef<ReturnType<typeof captureMobileCreateComposer>>(null);
  const sendMotion = useRef<ReturnType<typeof animateMobileCreate>>(undefined);
  const sendingFromHub = isMobileHub && !!pending?.sending;
  useLayoutEffect(() => {
    if (!sendingFromHub || !sendOrigin.current) return;
    let mounted = true;
    // Wait for the compact composer to settle its layout effects before measuring.
    queueMicrotask(() => {
      if (mounted && wrapRef.current) sendMotion.current = animateMobileCreate(wrapRef.current, sendOrigin.current);
    });
    return () => {
      mounted = false;
      sendMotion.current?.cancel();
      sendMotion.current = undefined;
    };
  }, [sendingFromHub]);
  const openCreatedConversation = useCallback(
    (agentId: string) => {
      const key = agentKey(agentId);
      const creation = pluginPreview && !storeBuild && api.ui.getState().comp[tabKey]?.pluginCreation;
      if (creation && creation.tab === tabKey) rememberCreation(api.host, creation, agentId);
      if (isMobileHub) {
        // A late receipt must not pull the user back from a different screen.
        if (!wrapRef.current) return key;
        handoffMobileCreate(wrapRef.current, key);
        api.openTab(key, { dest: "workbench" });
      } else {
        // Carry keyboard focus across the swap only if the user stayed in this editor.
        const editor = wrapRef.current?.querySelector<HTMLElement>(".composer-editor");
        const pane = !env.keyboardAware && editor && editor === document.activeElement && editor.closest(".pane-body");
        api.replaceKey(tabKey, key);
        if (pane) {
          requestAnimationFrame(() => {
            if (!pane.isConnected || document.activeElement !== document.body) return;
            const reply = pane.querySelector<HTMLElement>(`.dock[data-target="${CSS.escape(key)}"] .composer-editor`);
            if (reply && !reply.closest("[inert]")) reply.focus({ preventScroll: true });
          });
        }
      }
      return key;
    },
    [api, env.keyboardAware, isMobileHub, tabKey],
  );

  const focusNewComposer = useCallback(() => {
    requestAnimationFrame(() => {
      const el = wrapRef.current?.querySelector<HTMLElement>(".composer-editor, textarea");
      if (!el) return;
      el.focus();
      if (el instanceof HTMLTextAreaElement) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      } else if (typeof window !== "undefined" && typeof document !== "undefined") {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    });
  }, []);

  const hostStore = useHostStore();
  const listSuites = hostStore.client.listSuites;
  const suitesCatalog = useHostResource<SuitePackage[]>(
    hostStore,
    listSuites ? "library:suites" : null,
    (signal) =>
      listSuites ? listSuites.call(hostStore.client, signal) : Promise.reject(new Error("listSuites unavailable")),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(ws && !hidden && listSuites) },
  );
  const listProfiles = hostStore.client.listProfiles;
  const profilesCatalog = useHostResource<ProfilePackage[]>(
    hostStore,
    listProfiles ? "library:profiles" : null,
    (signal) =>
      listProfiles
        ? listProfiles.call(hostStore.client, signal)
        : Promise.reject(new Error("listProfiles unavailable")),
    {
      staleTimeMs: 60_000,
      tags: ["library:profiles"],
      enabled: Boolean(ws && !hidden && listProfiles),
    },
  );

  const suiteChoices = useMemo(
    () => resolveSuiteChoices(suitesCatalog.data, library, profilesCatalog.data),
    [library, profilesCatalog.data, suitesCatalog.data],
  );

  const permissionPrefs = useHostPermissionPrefs(ws?.id ?? wsId);
  const draftPermission = resolvePermission({
    prefs: permissionPrefs,
    surface: "workbench",
    workspaceId: ws ? unscopeIdentifier(ws.id) : null,
    executor: executors.find((exec) => exec.id === prefs.executor),
    explicit: prefs.perm,
  }).effective;
  const dispatchPeers =
    draftPermission !== "read-only" && ws
      ? (peers ?? []).filter((peer) => peer.enabled && (!peer.paired || peer.capabilities.includes("dispatch")))
      : [];
  const allowedPeerHostIds =
    dispatchScope && dispatchScope.workspaceId === ws?.id
      ? dispatchScope.peerIds.filter((id) => dispatchPeers.some((peer) => peer.hostId === id))
      : permissionPrefs.autoDispatchPeers
        ? dispatchPeers.map((peer) => peer.hostId)
        : [];

  // Untouched, empty drafts follow Host updates. Never replace an explicit pick or a prompt in progress.
  useEffect(() => {
    if (!executors.length) return;
    const current = executors.find((e) => e.id === prefs.executor);
    const state = api.ui.getState();
    const untouched =
      !prefs.executorTouched &&
      !prefs.modelTouched &&
      !state.drafts[tabKey] &&
      !state.draftMaterials[tabKey]?.length &&
      !state.submissions[tabKey];
    if (
      current &&
      !untouched &&
      (prefs.executorTouched || current.readiness.status === "ready" || current.readiness.status === "partial")
    )
      return;
    const targetWs = ws?.id ?? wsId;
    const resolvedExec = resolveInitialExecutor({
      prefs: composerMemory,
      executors,
      workspaceId: targetWs,
      explicitExecutorId: prefs.executorTouched ? prefs.executor : null,
    });
    const e = resolvedExec.executor;
    if (!e || (!untouched && e === current)) return;
    const sameRaw = Boolean(prefs.executor && rawExecutorKey(prefs.executor) === rawExecutorKey(e.id));
    const canCarryModel =
      !untouched &&
      sameRaw &&
      prefs.model !== null &&
      (e.readiness.models.length === 0 ||
        e.readiness.modelsOmitted ||
        matchModelOption(prefs.model, e.readiness.models));
    const preferred = canCarryModel
      ? { model: prefs.model, effort: prefs.effort, fast: Boolean(prefs.fast) }
      : resolvePreferredModelConfig({ prefs: composerMemory, exec: e, workspaceId: targetWs });
    if (
      e === current &&
      prefs.model === preferred.model &&
      prefs.effort === preferred.effort &&
      Boolean(prefs.fast) === preferred.fast
    )
      return;
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          executor: e.id,
          model: preferred.model,
          effort: preferred.effort,
          fast: preferred.fast,
        },
      },
    }));
  }, [
    composerMemory,
    prefs.executor,
    prefs.executorTouched,
    prefs.modelTouched,
    prefs.model,
    prefs.effort,
    prefs.fast,
    executors,
    api,
    tabKey,
    ws?.id,
    wsId,
  ]);

  // If a receipt without agentId was returned (e.g. legacy remote Host or recovered run), stay in Workbench and
  // switch in place as soon as the run creates its Agent.
  useEffect(() => {
    if (!acceptedRun || !waitingRun) return;
    if (waitingRun.agentId) {
      recordFirstPrompt({
        ...acceptedRun.prompt,
        agentId: waitingRun.agentId,
        turnId: waitingRun.turnId,
      });
      setAcceptedRun(null);
      openCreatedConversation(waitingRun.agentId);
      return;
    }
    if (
      waitingRun.status === "rejected" ||
      waitingRun.status === "cancelled" ||
      waitingRun.status === "failed" ||
      waitingRun.status === "skipped"
    ) {
      setAcceptedRun(null);
      api.overlays.toast(waitingRun.reason ?? t(`plans.status.${waitingRun.status}`), { kind: "err" });
    }
  }, [acceptedRun, api, openCreatedConversation, t, waitingRun]);

  const [creatingWt, setCreatingWt] = useState(false);
  const [installIssue, setInstallIssue] = useState<{ id: string; status: InstallIssue }>();
  const installMonitor = useRef<AbortController | null>(null);
  const [reviewScope, setReviewScope] = useState<DraftWorktreeState["scope"]>();
  const currentTarget = useRef({ tabKey, workspaceId: ws?.id });
  currentTarget.current = { tabKey, workspaceId: ws?.id };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      installMonitor.current?.abort();
    };
  }, []);
  const worktreeEnabled = Boolean(ws?.git && !ws.unavailable && !ws.archived);
  const unresolved = prefs.pendingWorktree;
  const wtDraft = prefs.draftWorktree;
  const [wtError, setWtError] = useState<{ draft: typeof wtDraft; message: string }>();
  // Only a live, confirmed missing request is retryable. Restored attempts are for lookup only.
  const [missingRequest, setMissingRequest] = useState<WorktreeAttempt>();
  const canRetryCheckout = !!unresolved && missingRequest === unresolved;
  const [checkingWt, setCheckingWt] = useState(false);
  const authority = useHostTree(() => (ws && (wtDraft || unresolved) ? checkoutScope(api.host, ws.id) : null));
  const differentSource = unresolved
    ? unresolved.command.sourceWorkspaceId !== ws?.id || unresolved.scope !== authority
    : wtDraft?.state.mode === "new" &&
      (prefs.workspaceId !== ws?.id || wtDraft.authority !== authority || !worktreeEnabled);
  const wt: DraftWorktreeState =
    wtDraft && !differentSource && wtDraft.authority === authority && prefs.workspaceId === ws?.id
      ? wtDraft.state
      : { mode: "current", branch: "", baseRef: null, carry: "none" };
  const base = useWorktreeBase(ws, wt.baseRef, worktreeEnabled && wt.mode === "new");
  const checkoutLocked = creatingWt || !!unresolved;
  const waitingForHost = !ws && conn.phase !== "live" && conn.fleetSummary.online === 0;
  const showConnecting = useDelayedPending(waitingForHost && conn.isBusy);

  if (!ws) {
    const canPairRemote = Boolean(api.platform.remoteHosts);
    const canScanQr = typeof api.platform.device?.scanQrCode === "function";
    const guidance = buildConnectionGuidance(conn, api.platform.kind, canPairRemote, t);
    const emptyContent =
      conn.phase === "no_host" ? (
        <EmptyState
          surface="stage"
          scene="stage"
          title={t("conn.guide.noHostTitle")}
          body={t("conn.guide.noHostBody")}
          actions={
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
              {canPairRemote ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() =>
                    void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api))
                  }
                >
                  <Icon name={canScanQr ? "camera" : "plus"} cls="sm" />
                  {t(canScanQr ? "ob.connect.scanQr" : "host.addRemote")}
                </button>
              ) : null}
              <button type="button" className="btn ghost" onClick={() => api.openOnboarding("connect")}>
                <Icon name="sparkles" cls="sm" />
                {t("conn.openGuide")}
              </button>
            </div>
          }
        />
      ) : waitingForHost ? (
        conn.isBusy && !showConnecting ? null : (
          <EmptyState
            surface="stage"
            scene="stage"
            role="status"
            title={
              conn.phase === "local_stopped" ? t("host.diag.stageStoppedTitle") : (guidance?.title ?? conn.statusText)
            }
            body={guidance?.body}
            actions={
              conn.isBusy ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  onClick={(e) => {
                    switch (guidance?.primaryAction) {
                      case "start_local":
                        return void conn.localCtrl.startNow();
                      case "connect_paused":
                        return void conn.connectPausedHosts();
                      case "retry":
                        return void conn.retry();
                      default:
                        openConnectionPopover(api, e.currentTarget);
                    }
                  }}
                >
                  {t(
                    guidance?.primaryAction === "start_local"
                      ? "host.quickStart"
                      : guidance?.primaryAction === "connect_paused"
                        ? "conn.connectNow"
                        : guidance?.primaryAction === "retry"
                          ? "common.retry"
                          : "conn.viewDetails",
                  )}
                </button>
              )
            }
          />
        )
      ) : (
        <EmptyState
          surface="stage"
          scene="files"
          title={t("draft.noWorkspace")}
          body={t("draft.noWorkspaceBody")}
          actions={
            <button type="button" className="btn primary" onClick={() => api.actions.addWorkspace()}>
              <Icon name="folder" cls="sm" />
              {t("create.addWorkspace")}
            </button>
          }
        />
      );
    if (isMobileHub) {
      return (
        <div className="mob-create-stage">
          <div className="mob-create-scroll" data-shell-swipe="reading">
            <div className="mob-create-empty">{emptyContent}</div>
          </div>
        </div>
      );
    }
    return (
      <div className="stage-empty" data-shell-swipe="reading">
        {emptyContent}
      </div>
    );
  }

  const source = api.host.directory?.sourceForWorkspace(ws.id);
  const projectName = labels.personal(project, source) ?? project?.name;
  const workspaceName = labels.workspace(ws);
  const where =
    projectName && projectName.trim().toLowerCase() !== workspaceName.trim().toLowerCase()
      ? `${projectName} · ${workspaceName}`
      : workspaceName;
  const selectTargetWorkspace = (nextWsId: string, checkoutId?: string) =>
    api.ui.getState().set((s) => {
      const current = composerOf(s, tabKey);
      if (current.pendingWorktree?.command.commandId !== checkoutId) return {};
      if (!checkoutId && nextWsId === ws.id && !differentSource) return {};
      const cur = { ...current, draftWorktree: undefined, pendingWorktree: undefined };
      // Finishing a checkout continues this draft on the same Host, including its model.
      if (checkoutId) {
        const reviewed = cur.reviewedDefault ?? null;
        return {
          comp: {
            ...s.comp,
            [tabKey]: {
              ...cur,
              workspaceId: nextWsId,
              reviewedDefault: reviewed && reviewed === preview ? previewForWorkspace(nextWsId) : reviewed,
            },
          },
        };
      }
      if (cur.executorTouched) {
        return { comp: { ...s.comp, [tabKey]: { ...cur, workspaceId: nextWsId } } };
      }
      return {
        comp: {
          ...s.comp,
          [tabKey]: {
            ...cur,
            workspaceId: nextWsId,
            modelTouched: false,
            executor: null,
            model: null,
            effort: null,
            fast: false,
          },
        },
      };
    });

  const applyStashedDraft = (stash: StashedNewDraft) => {
    const state = api.ui.getState();
    if (
      state.newDraftStash[ws.id] !== stash ||
      state.drafts[tabKey] ||
      state.draftMaterials[tabKey]?.length ||
      state.submissions[tabKey]
    )
      return;
    state.set((s) => {
      const nextStash = { ...s.newDraftStash };
      delete nextStash[ws.id];
      const nextMaterials = { ...s.draftMaterials };
      if (stash.materials.length > 0) nextMaterials[tabKey] = stash.materials;
      return {
        newDraftStash: nextStash,
        drafts: stash.text ? { ...s.drafts, [tabKey]: stash.text } : s.drafts,
        draftMaterials: nextMaterials,
        comp: {
          ...s.comp,
          [tabKey]: {
            ...composerOf(s, tabKey),
            accountChoice: stash.accountChoice ?? null,
            reviewedDefault: stash.reviewedDefault ?? null,
            ...(stash.suite !== undefined || stash.profile !== undefined
              ? {
                  suite: stash.suite ?? null,
                  profile: stash.profile ?? null,
                  orchTouched: Boolean(stash.suite || stash.profile),
                }
              : {}),
          },
        },
      };
    });
    triggerHaptic(api.platform, api.ui, "selection");
    focusNewComposer();
  };

  const dismissStashedDraft = () => {
    const saved = api.ui.getState().newDraftStash[ws.id];
    if (!saved || saved !== stashedDraft) return;
    api.ui.getState().set((s) => {
      if (!s.newDraftStash[ws.id]) return {};
      const nextStash = { ...s.newDraftStash };
      delete nextStash[ws.id];
      return { newDraftStash: nextStash };
    });
    api.overlays.toast(t("draft.discardedSaved"), {
      kind: "info",
      ms: 6000,
      action: {
        label: t("common.undo"),
        run: () => {
          api.ui.getState().set((s) => ({
            newDraftStash: s.newDraftStash[ws.id] ? s.newDraftStash : { ...s.newDraftStash, [ws.id]: saved },
          }));
        },
      },
    });
  };

  const remote = source ? !source.local : isRemote(ws, host);
  const hostKey = source?.key ?? "local";
  const hostKind = source ? (source.local ? "local" : "remote") : host?.kind;
  const targetClient = api.host.directory?.clientForHost?.(hostKey) ?? api.host.client;
  const canAuth = canManageAgentAuth(api.platform.kind, hostKind, targetClient.baseUrl, source);
  const canSoftware = canManageAgentSoftware(api.platform.kind, hostKind, targetClient.baseUrl, source);
  const activeOverride =
    activeExec?.accountRoutingVersion &&
    authOverride?.hostKey === hostKey &&
    authOverride.executor === rawExec &&
    authOverride.scope === accountDraftScope(api.host, ws.id)
      ? authOverride
      : null;
  const matchingPools = accountPools.filter((pool) => pool.executor === rawExec);
  const matchingProfiles = agentProfiles.filter((profile) => profile.executor === rawExec);
  const matchingCreds = vaultCredentials.filter(
    (credential) =>
      rawExec && isExecutorCompatibleWithProvider(rawExec, credential.provider, credential.kind, credential.baseUrl),
  );
  const selectedLabel = activeOverride
    ? choiceLabel(t, activeOverride.target, activeExec, matchingProfiles, matchingCreds, matchingPools)
    : null;
  const inherited =
    effBinding && effBinding.target.kind !== "native_default"
      ? choiceLabel(t, effBinding.target, activeExec, matchingProfiles, matchingCreds, matchingPools)
      : null;
  const missingBinding = Boolean(
    effBinding && effBinding.target.kind !== "native_default" && (!inherited || !activeExec?.accountRoutingVersion),
  );
  const staleChoice = authOverride ? !selectedLabel : missingBinding || defaultChanged;

  // Resolve the old label only from the still-authorized catalog. A different Host or grant
  // can have the same short IDs, and a saved label is not proof that a choice is still visible.
  const movedHost = authOverride && authOverride.hostKey !== hostKey;
  const movedScope = authOverride && authOverride.scope !== accountDraftScope(api.host, ws.id);
  const priorWorkspace =
    authOverride && !movedHost && movedScope
      ? api.host.getState().workspaces.find((item) => {
          const owner = api.host.directory?.sourceForWorkspace(item.id)?.key ?? "local";
          return (
            owner === hostKey &&
            !item.unavailable &&
            authOverride.scope === accountDraftScope(api.host, item.id) &&
            accountDraftAuthority(api.host, item.id) === accountDraftAuthority(api.host, ws.id)
          );
        })
      : null;
  const priorExecutor =
    authOverride && !movedHost && (priorWorkspace || (!movedScope && authOverride.executor !== rawExec))
      ? executors.find((item) => rawExecutorKey(item.id) === authOverride.executor)
      : null;
  const priorLabel =
    priorExecutor && authOverride
      ? choiceLabel(
          t,
          authOverride.target,
          accountChoiceExecutor(priorExecutor, executorBindings, accountPools),
          agentProfiles.filter((profile) => profile.executor === authOverride.executor),
          vaultCredentials.filter((credential) =>
            isExecutorCompatibleWithProvider(
              authOverride.executor,
              credential.provider,
              credential.kind,
              credential.baseUrl,
            ),
          ),
          accountPools.filter((pool) => pool.executor === authOverride.executor),
        )
      : null;

  const effectiveTarget = activeOverride?.target ?? effBinding?.target;
  const defaultScope = defaultScopeLabel(t, effBinding?.scope);
  const shared = sharedAccount(activeExec?.auth?.accounts);
  const accountContext = {
    profiles: matchingProfiles,
    credentials: matchingCreds,
    workspace: ws,
    model: prefs.model,
    native: shared,
    nativeAccounts: activeExec?.auth?.accounts,
  };
  const requireIndependent = activeExec?.accountLifecycle?.pooledReadiness === true;
  const pool =
    effectiveTarget?.kind === "account_pool" && requireIndependent
      ? matchingPools.find((item) => item.id === effectiveTarget.poolId)
      : undefined;
  const login = pool ? poolChoicePreview(pool, accountContext).selected?.member.target : effectiveTarget;
  const loginProfile =
    login?.kind === "isolated_profile" ? matchingProfiles.find((profile) => profile.id === login.profileId) : undefined;
  const profileIssue = loginProfile && profileLoginIssue(t, loginProfile, requireIndependent);
  const accountProfile = loginProfile?.lastAccountSummary?.id.trim() && !profileIssue ? loginProfile : undefined;
  const independentCredential = hasIndependentCredential(activeExec, login, matchingCreds, prefs.model);
  const supportsCarry = activeExec?.accountLifecycle?.carriedCreate === true;
  const defaultOption = missingBinding
    ? { summary: defaultScope, available: false, name: undefined, notice: null }
    : accountRulePreview(t, locale, defaultScope, effBinding?.target, matchingPools, accountContext);
  const selection =
    activeOverride && selectedLabel
      ? accountRulePreview(t, locale, null, activeOverride.target, matchingPools, accountContext)
      : defaultOption;
  const invalidAccount =
    staleChoice ||
    !selection.available ||
    (requireIndependent && login?.kind === "isolated_profile" && !accountProfile);
  const independentReady =
    !invalidAccount &&
    activeExec?.readiness.status === "needs-login" &&
    (independentCredential ||
      accountProfile?.lastAccountSummary?.status === "active" ||
      accountProfile?.lastAccountSummary?.status === "available");
  const hasReadyExecutor =
    independentReady ||
    executors.some(
      (e) => e.readiness.status === "ready" || e.readiness.status === "partial" || e.readiness.status === "probing",
    );
  const needsLoginQuick = executors.filter((e) => e.readiness.status === "needs-login").slice(0, 3);
  const flagshipMissing = executors
    .filter((e) => e.kind === "external" && e.readiness.status === "not-installed")
    .sort((a, b) => {
      const rank = (id: string) => {
        const raw = api.host.directory?.unscopeExecutorId?.(id).executor ?? id;
        return raw === "codex" ? 2 : raw === "claude" ? 1 : 0;
      };
      return rank(b.id) - rank(a.id);
    })
    .slice(0, 2);

  const zeroReadyCard =
    executors.length > 0 && !hasReadyExecutor ? (
      <section className="zero-agent-card" aria-label={t("agents.store.zeroReadyTitle")}>
        <b>{t("agents.store.zeroReadyTitle")}</b>
        <p>{t("agents.store.zeroReadyDesc")}</p>
        {needsLoginQuick.length > 0 ? (
          <div className="zero-agent-quick">
            {needsLoginQuick.map((e) => (
              <div className="zero-agent-row" key={e.id}>
                <span className="set-logo" style={{ width: 22, height: 22 }}>
                  <ExecLogo executor={e.id} />
                </span>
                <span className="ell">{e.name}</span>
                <button
                  type="button"
                  className="btn xs primary"
                  onClick={() => {
                    if (canAuth) {
                      void import("../settings/agents/AuthWizard.tsx").then((m) =>
                        m.openAuthWizard(api, { executor: e, hostKey, remoteHost: remote }),
                      );
                    } else {
                      api.ui.getState().set(() => ({ settings: "agents" }));
                    }
                  }}
                >
                  {t("agents.store.pill.signIn")}
                </button>
              </div>
            ))}
          </div>
        ) : flagshipMissing.length > 0 ? (
          <div className="zero-agent-quick">
            {flagshipMissing.map((e) => {
              const rawId = api.host.directory?.unscopeExecutorId?.(e.id).executor ?? e.id;
              return (
                <div className="zero-agent-row" key={e.id}>
                  <span className="set-logo" style={{ width: 22, height: 22 }}>
                    <ExecLogo executor={e.id} />
                  </span>
                  <span className="ell">{e.name}</span>
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={async () => {
                      if (canSoftware && targetClient.agentSoftware) {
                        try {
                          await targetClient.agentSoftware.request(rawId as never, { action: "install" });
                          api.overlays.toast(`${e.name} · ${t("agentSoftware.phase.installing")}`, {
                            kind: "info",
                          });
                        } catch (err) {
                          api.overlays.toast(formatUserError(err, t), { kind: "err" });
                        }
                      }
                      api.ui.getState().set(() => ({ settings: "agents" }));
                    }}
                  >
                    {t("agents.store.pill.get")}
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
        <div className="zero-agent-acts">
          <button
            type="button"
            className="btn sm primary"
            onClick={() => api.ui.getState().set(() => ({ settings: "agents" }))}
          >
            <Icon name="agent" cls="xs" />
            {t("agents.store.manageAgents")}
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => api.ui.getState().set(() => ({ settings: "providers" }))}
          >
            <Icon name="key" cls="xs" />
            {t("accounts.title")}
          </button>
        </div>
      </section>
    ) : null;

  const welcome = openingPrompt ? null : (
    <>
      <DraftWelcome where={where} compact={isMobileHub} />
      <DraftTargetBar
        project={project}
        workspace={ws}
        projects={projects}
        workspaces={workspaces}
        agents={agents}
        host={host}
        hostSources={hostSources}
        hostLabels={labels}
        sourceForWorkspace={(id) => api.host.directory?.sourceForWorkspace(id)}
        disabled={!!pending || !!waitingRunId || checkoutLocked}
        onSelectWorkspace={(nextId) => selectTargetWorkspace(nextId)}
        onAddWorkspace={(pid) => api.actions.addWorkspace(pid)}
        onCreateProject={() => api.actions.createProject()}
        worktreeEnabled={false}
        showHistory={false}
      />
      {zeroReadyCard}
    </>
  );

  const setWt = (state: DraftWorktreeState) => {
    if (
      !mounted.current ||
      currentTarget.current.tabKey !== tabKey ||
      currentTarget.current.workspaceId !== ws.id ||
      checkoutLocked
    )
      return;
    setWtError(undefined);
    if (!state.scope || state.scope !== wt.scope) setReviewScope(undefined);
    api.ui.getState().set((s) => {
      const current = composerOf(s, tabKey);
      if (current.pendingWorktree || current.workspaceId !== prefs.workspaceId) return {};
      const draftWorktree = { authority: checkoutScope(api.host, ws.id), state };
      return { comp: { ...s.comp, [tabKey]: { ...current, workspaceId: ws.id, draftWorktree } } };
    });
  };
  const showWorktreeDrawer = wt.mode === "new" && worktreeEnabled;

  const isCurrentCheckout = (attempt: WorktreeAttempt) => {
    const ui = api.ui.getState();
    const current = composerOf(ui, tabKey);
    return (
      mounted.current &&
      currentTarget.current.tabKey === tabKey &&
      currentTarget.current.workspaceId === ws.id &&
      (current.workspaceId ?? fallbackWs) === ws.id &&
      current.pendingWorktree?.command.commandId === attempt.command.commandId &&
      checkoutScope(api.host, ws.id) === attempt.scope &&
      (api.host.connectionForWorkspace?.(ws.id) ?? api.host.getState().connection) !== "unauthorized"
    );
  };

  type InstallAction = "start" | "recover" | "retry" | "skip";
  const finishCheckout = async (
    attempt: WorktreeAttempt,
    receipt: Receipt | null,
    action: InstallAction = "recover",
  ) => {
    if (!isCurrentCheckout(attempt)) return { cancel: true };
    const id = receipt?.result?.workspaceId;
    if (receipt?.status === "accepted" && id) {
      await waitForCreatedRow(api.host, "workspaces", id);
      if (!isCurrentCheckout(attempt)) return { cancel: true };
      const row = api.host.getState().workspaces.find((w) => w.id === id);
      if (
        !row ||
        row.archived ||
        row.unavailable ||
        row.hostId !== ws.hostId ||
        id === ws.id ||
        !row.worktree ||
        row.originWorkspaceId !== ws.id ||
        row.branch !== attempt.command.branch
      ) {
        api.overlays.toast(t("wt.wizard.unknownTitle"), { kind: "info" });
        return { cancel: true };
      }
      if (attempt.install || (action === "start" && wt.install && wt.scope)) {
        if (checkoutScope(api.host, id) !== attempt.scope) return { cancel: true };
        let request = attempt.install;
        if (request && (request.workspaceId !== id || request.commit !== attempt.command.expectedSparseCommit)) {
          api.overlays.toast(t("wt.scope.blocked"), { kind: "err" });
          return { cancel: true };
        }
        if (action === "start" && !request && wt.scope && wt.install) {
          request = prepareWorktreeCommand(id, wt.scope.commit, wt.install.targets);
        }
        if (!request) return { cancel: true };
        if (action === "skip" || action === "retry") {
          if (request.commandId !== installIssue?.id) return { cancel: true };
          if (action === "retry") {
            const check = await api.host.client.worktreeDependencies?.(id, request.packages);
            if (!isCurrentCheckout(attempt)) return { cancel: true };
            if (!check?.install || check.status === "blocked" || check.commit !== request.commit) {
              setInstallIssue({ id: request.commandId, status: "blocked" });
              return { cancel: true };
            }
            if (!(await confirmWorktreeInstall(api, check.install.command)) || !isCurrentCheckout(attempt))
              return { cancel: true };
            request = worktreeInstallCommand(id, request.commit, request.packages);
          }
        }
        if (action !== "skip") {
          const install = request;
          if (action !== "recover") {
            // Persist the exact command before launch. A restored draft may only observe it.
            api.ui.getState().set((s) => {
              const current = composerOf(s, tabKey);
              return { comp: { ...s.comp, [tabKey]: { ...current, pendingWorktree: { ...attempt, install } } } };
            });
            api.ui.flush?.();
          }
          const controller = new AbortController();
          installMonitor.current = controller;
          const status = await runWorktreeInstall(
            api.host,
            install,
            controller.signal,
            action === "recover" ? "recover" : "start",
          );
          if (!isCurrentCheckout(attempt) || controller.signal.aborted) return { cancel: true };
          if (status !== "done") {
            if (status !== "unknown") setInstallIssue({ id: install.commandId, status });
            return { cancel: true };
          }
        }
      }
      selectTargetWorkspace(id, attempt.command.commandId);
      if (receipt.result?.sourceCleanupWarning)
        api.overlays.toast(receipt.result.sourceCleanupWarning, { kind: "info" });
      // An explicit account choice belongs to one workspace. Let the destination
      // picker ask for review before copying attachments or submitting the draft.
      if (authOverride && authOverride.scope !== accountDraftScope(api.host, id)) return { cancel: true };
      return { workspaceId: id };
    }
    if (receipt?.status === "rejected" && receipt.error?.code !== "outcome_unknown") {
      clearCheckout(attempt.command.commandId);
      if (
        wt.scope &&
        [
          "sparse_ref_changed",
          "sparse_package_unresolved",
          "sparse_directory_not_found",
          "sparse_ref_not_found",
        ].includes(receipt.error?.code ?? "")
      ) {
        api.host.resources?.invalidate(sparseChoicesKey(ws.id, attempt.command.baseRef ?? "HEAD"), {
          hard: true,
          exact: true,
        });
        setReviewScope(wt.scope);
      } else {
        const message =
          receipt.error?.code === "branch_already_exists"
            ? t("draft.wt.branchExists")
            : formatUserError(receipt.error ?? t("host.operation.failed"), t);
        setWtError({ draft: wtDraft, message });
      }
    }
    return { cancel: true };
  };

  const clearCheckout = (commandId: string, dismiss = false) =>
    api.ui.getState().set((s) => {
      const current = composerOf(s, tabKey);
      if (current.pendingWorktree?.command.commandId !== commandId) return {};
      return {
        comp: {
          ...s.comp,
          [tabKey]: { ...current, pendingWorktree: undefined, ...(dismiss ? { draftWorktree: undefined } : {}) },
        },
      };
    });

  // Recovery resolves the destination only. The user retains the draft and sends it explicitly.
  const checkCheckout = async (action: Exclude<InstallAction, "start"> = "recover") => {
    if (!unresolved || creatingWt || checkingWt || !isCurrentCheckout(unresolved)) return;
    setCheckingWt(true);
    try {
      const original = await api.host.recoverReceipt?.(unresolved.command);
      if (!isCurrentCheckout(unresolved)) return;
      if (
        original &&
        original.error?.code !== "outcome_unknown" &&
        (original.status === "rejected" || original.result?.workspaceId)
      ) {
        await finishCheckout(unresolved, original, action);
        return;
      }
      const operation = api.host
        .getState()
        .worktreeOps?.find(
          (op) =>
            op.kind === "create" && op.sourceWorkspaceId === ws.id && op.commandId === unresolved.command.commandId,
        );
      if (!operation || operation.status === "pending") {
        api.overlays.toast(t("wt.wizard.unknownTitle"), { kind: "info" });
        return;
      }
      if (operation.status === "failed") {
        clearCheckout(unresolved.command.commandId);
        api.overlays.toast(operation.error ?? t("host.operation.failed"), { kind: "err" });
        return;
      }
      const result = await runCommand(api.host, "worktree.reconcile", { operationId: operation.id });
      if (!isCurrentCheckout(unresolved)) return;
      if (result.error) {
        api.overlays.toast(result.error, { kind: "err" });
        return;
      }
      if (!result.receipt?.result?.workspaceId) {
        clearCheckout(unresolved.command.commandId);
        api.overlays.toast(t("orch.reconciled"), { kind: "info" });
        return;
      }
      await finishCheckout(unresolved, result.receipt, action);
    } catch (error) {
      api.overlays.toast(formatUserError(error, t), { kind: "err" });
    } finally {
      setCheckingWt(false);
    }
  };

  const createDraftCheckout = async (promptText: string) => {
    const target = composerOf(api.ui.getState(), tabKey);
    if (
      creatingWt ||
      !mounted.current ||
      currentTarget.current.tabKey !== tabKey ||
      currentTarget.current.workspaceId !== ws.id ||
      !wtDraft ||
      target.draftWorktree !== wtDraft ||
      wtDraft.authority !== checkoutScope(api.host, ws.id) ||
      target.pendingWorktree !== unresolved ||
      (wt.scope && reviewScope === wt.scope)
    )
      return { cancel: true };

    let attempt = unresolved;
    if (attempt) {
      if (!canRetryCheckout || !isCurrentCheckout(attempt)) return { cancel: true };
    } else {
      if (!base.ref) return { cancel: true };
      const slug = promptText
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/g, "-")
        .slice(0, 32)
        .replace(/^-+|-+$/g, "");
      const commandId = newCommandId();
      const automatic = slug ? `feat/${slug}` : `feat/wt-${commandId.slice(-6)}`;
      const taken = base.branches.data?.local.some((ref) => ref.name === automatic);
      const branch = wt.branch.trim() || (taken ? `${automatic}-${commandId.slice(-6)}` : automatic);
      const command: CommandOf<"worktree.create"> = {
        type: "worktree.create",
        commandId,
        sourceWorkspaceId: ws.id,
        branch,
        createBranch: true,
        ...base.input,
        path: null,
        name: branch,
        projectId: ws.projectId,
        grantToCaller: true,
        carryChanges: api.host.getState().changesByWorkspace[ws.id]?.data?.files.length ? wt.carry : "none",
        includeUntracked: true,
        runBootstrap: true,
        ...scopedCheckoutInput(wt.scope),
      };
      attempt = { command, scope: wtDraft.authority };
      // Keep read-only drafts restricted across receipt recovery and attachment retries.
      const perm = target.perm ?? (draftPermission === "read-only" ? "read-only" : null);
      api.ui.getState().set((s) => ({
        comp: { ...s.comp, [tabKey]: { ...target, perm, workspaceId: ws.id, pendingWorktree: attempt } },
      }));
      api.ui.flush?.();
    }

    setCreatingWt(true);
    setWtError(undefined);
    setMissingRequest(undefined);
    try {
      if (!isCurrentCheckout(attempt)) return { cancel: true };
      const { type, commandId, ...input } = attempt.command;
      // Check again before an explicit retry. A receipt may have arrived since the first lookup.
      if (unresolved) {
        const prior = await api.host.recoverReceipt?.(attempt.command);
        if (!isCurrentCheckout(attempt) || prior === undefined) return { cancel: true };
        if (prior) return await finishCheckout(attempt, prior, "start");
      }
      const result = await runCommand(api.host, type, input, commandId);
      if (!isCurrentCheckout(attempt)) return { cancel: true };
      if (result.transportUnknown) {
        const receipt = await api.host.recoverReceipt?.(attempt.command);
        if (!isCurrentCheckout(attempt)) return { cancel: true };
        if (receipt === null) setMissingRequest(attempt);
        return await finishCheckout(attempt, receipt ?? null, "start");
      }
      if (result.error && !result.receipt) {
        clearCheckout(commandId);
        setWtError({ draft: wtDraft, message: result.error });
        return { cancel: true };
      }
      return await finishCheckout(attempt, result.receipt, "start");
    } finally {
      setCreatingWt(false);
    }
  };

  const worktreeDrawerEl = showWorktreeDrawer ? (
    <div className="new-tray-drawer is-wt">
      <DraftWorktreeFields workspace={ws} state={wt} disabled={creatingWt} locked={!!unresolved} onChange={setWt} />
    </div>
  ) : null;

  const pinOrch = async (sel?: { suite: string | null; profile: string | null }) => {
    const nextSuite = sel ? sel.suite : suite;
    const nextProfile = sel ? sel.profile : profile;
    if (
      !(await updateComposerMemory(api, ws.id, (cur) =>
        pinWorkspaceOrchDefault(cur, { workspaceId: ws.id, suite: nextSuite, profile: nextProfile }),
      ))
    )
      return;
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          suite: nextSuite,
          profile: nextProfile,
          orchTouched: false,
        },
      },
    }));
    api.overlays.toast(t("draft.orch.pinnedToast"), { kind: "ok" });
  };

  const clearOrchPin = async () => {
    if (!(await updateComposerMemory(api, ws.id, (cur) => forgetWorkspaceOrchDefault(cur, ws.id)))) return;
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          suite: null,
          profile: null,
          orchTouched: false,
        },
      },
    }));
    api.overlays.toast(t("draft.orch.clearedWorkspaceDefaultToast"), { kind: "ok" });
  };

  const ruleLabel = authOverride ? selectedLabel : inherited;
  const showRule = ruleLabel && (!staleChoice || !selection.available);
  const notice = movedHost
    ? t("accountChoice.otherHost")
    : priorLabel && priorWorkspace
      ? t("accountChoice.otherWorkspace", { account: priorLabel, workspace: priorWorkspace.name })
      : priorLabel && priorExecutor
        ? t("accountChoice.otherExecutor", { account: priorLabel, executor: priorExecutor.name })
        : requireIndependent && profileIssue
          ? profileIssue
          : showRule
            ? selection.notice
            : invalidAccount && hasInput
              ? t("accountChoice.drift")
              : null;
  const accountNotice =
    !openingPrompt && notice ? (
      <div className="new-account-notice" role="status">
        <Icon name="info" cls="xs" />
        <span>{notice}</span>
      </div>
    ) : null;

  const orchBarEl = openingPrompt
    ? null
    : (() => {
        let authChip: ReactNode = null;
        if (rawExec) {
          const canPin = activeExec?.auth?.canPinAccount;
          const nativeAccounts =
            canPin || activeExec?.auth?.canSwitchAccount
              ? (activeExec?.auth?.accounts.filter(
                  (item) =>
                    item.source === "native_store" &&
                    (canPin ? item.stableIdentity : item.stableIdentity !== false) &&
                    item.id,
                ) ?? [])
              : [];
          if (
            defaultChanged ||
            authOverride ||
            effBinding ||
            matchingPools.length > 0 ||
            matchingProfiles.length > 0 ||
            matchingCreds.length > 0 ||
            nativeAccounts.length > 0
          ) {
            const defaultDetail = missingBinding
              ? t("accountChoice.reselect")
              : (inherited ??
                (shared
                  ? nativeAccountLabel(shared, accountContext.nativeAccounts)
                  : t("newAgent.authEffectiveNative")));
            const accountLabel = authOverride ? (selectedLabel ?? t("accountChoice.reselect")) : defaultDetail;
            const shortName = showRule ? selection.name : null;
            authChip = (
              <button
                type="button"
                ref={accountMenuButton}
                className={`new-orch-aux is-account${activeOverride ? " is-active" : ""}`}
                aria-label={`${t("newAgent.authShort")} · ${accountLabel}`}
                aria-haspopup="menu"
                disabled={!!pending || !!waitingRunId}
                onClick={(event) =>
                  api.overlays.menu(
                    event.currentTarget,
                    accountMenuItems(t, () => api.openSettings("providers"), [
                      {
                        label: t("newAgent.authEffectiveDefault", { detail: defaultDetail }),
                        sub: defaultOption.summary,
                        checked: !authOverride && !invalidAccount,
                        disabled: !defaultOption.available,
                        run: () => setAuthOverride(null),
                      },
                      ...(nativeAccounts.length && (canPin || (canAuth && targetClient.agentAuth))
                        ? [
                            { sep: true as const },
                            ...nativeAccounts.map((acct) => {
                              const status = accountStatus(acct);
                              return {
                                label: nativeAccountLabel(acct, accountContext.nativeAccounts),
                                sub: [
                                  canPin ? t("accountChoice.fixed") : t("accountChoice.shared"),
                                  status === "expired" && t("accounts.statusExpired"),
                                  status === "invalid" && t("newAgent.authCredInvalid"),
                                  acct.provider,
                                  acct.plan,
                                  choiceQuota(t, locale, acct, prefs.model),
                                ]
                                  .filter(Boolean)
                                  .join(" · "),
                                ...(canPin
                                  ? { checked: !invalidAccount && matchesNativeTarget(activeOverride?.target, acct) }
                                  : {}),
                                disabled:
                                  !activeExec?.accountRoutingVersion ||
                                  (!canPin && acct.isActive) ||
                                  status === "invalid" ||
                                  status === "expired",
                                run: () => {
                                  if (canPin)
                                    setAuthOverride({ executor: rawExec, hostKey, target: nativeTarget(acct) });
                                  else if (activeExec)
                                    void switchSharedLogin(api, hostKey, activeExec, rawExec, acct, ws.id);
                                },
                              };
                            }),
                          ]
                        : []),
                      ...(matchingPools.length ? [{ sep: true as const }] : []),
                      ...matchingPools.map((pool) => {
                        const label = t("newAgent.authOverridePool", { name: pool.name });
                        const option = poolOption(t, locale, pool, accountContext);
                        return {
                          label,
                          sub: option.summary,
                          disabled: !activeExec?.accountRoutingVersion || !option.available,
                          icon: "bolt" as const,
                          checked:
                            !invalidAccount &&
                            activeOverride?.target.kind === "account_pool" &&
                            activeOverride.target.poolId === pool.id,
                          run: () =>
                            setAuthOverride({
                              hostKey,
                              executor: rawExec,
                              target: {
                                kind: "account_pool",
                                poolId: pool.id,
                                expectedRevision: pool.configRevision ?? null,
                              },
                            }),
                        };
                      }),
                      ...(matchingProfiles.length ? [{ sep: true as const }] : []),
                      ...matchingProfiles.map((p) => {
                        const option = draftProfileOption(t, locale, p, prefs.model, requireIndependent);
                        return {
                          label: t("newAgent.authOverrideProfile", { name: p.name }),
                          sub: [t("accountChoice.fixed"), option.summary].join(" · "),
                          disabled: !activeExec?.accountRoutingVersion || !option.available,
                          checked:
                            !invalidAccount &&
                            activeOverride?.target.kind === "isolated_profile" &&
                            activeOverride.target.profileId === p.id,
                          run: () =>
                            setAuthOverride({
                              hostKey,
                              executor: rawExec,
                              target: {
                                kind: "isolated_profile",
                                profileId: p.id,
                                expectedRevision: p.configRevision ?? null,
                              },
                            }),
                        };
                      }),
                      ...(matchingCreds.length ? [{ sep: true as const }] : []),
                      ...matchingCreds.map((c) => ({
                        label: t("newAgent.authOverrideCred", { name: c.label }),
                        sub:
                          c.verifyStatus === "invalid"
                            ? `${c.provider} · ${t("newAgent.authCredInvalid")}`
                            : `${c.provider} · ${credentialSummary(t, c)} · ${t("accountChoice.fixed")}`,
                        disabled: !activeExec?.accountRoutingVersion || c.verifyStatus === "invalid",
                        checked:
                          !invalidAccount &&
                          activeOverride?.target.kind === "host_credential" &&
                          activeOverride.target.credentialId === c.id,
                        run: () =>
                          setAuthOverride({
                            hostKey,
                            executor: rawExec,
                            target: {
                              kind: "host_credential",
                              credentialId: c.id,
                              expectedRevision: c.configRevision ?? null,
                            },
                          }),
                      })),
                    ]),
                    { align: "start", side: "top", cls: "wide" },
                  )
                }
              >
                <Icon name={shortName && effectiveTarget?.kind === "account_pool" ? "bolt" : "key"} cls="xs" />
                {shortName || authOverride ? (
                  <span className="tray-account-name">{shortName || accountLabel}</span>
                ) : (
                  <>
                    <span className="tray-lbl-full">{defaultDetail}</span>
                    <span className="tray-lbl-short">{t("newAgent.authShort")}</span>
                  </>
                )}
                <Icon name="down" cls="xs orch-chip-chev" />
              </button>
            );
          }
        }
        const peerChip: ReactNode =
          dispatchPeers.length > 0 ? (
            <button
              type="button"
              className={`new-orch-aux is-peer${allowedPeerHostIds.length > 0 ? " is-active" : ""}`}
              disabled={!!pending || !!waitingRunId}
              aria-label={t("host.allowAgentDispatch")}
              data-tip={t("host.allowAgentDispatch")}
              onClick={() =>
                api.overlays.dialog(
                  (close) => (
                    <AgentPeerPermissions
                      peers={dispatchPeers}
                      initial={allowedPeerHostIds}
                      apply={(peerIds) => setDispatchScope({ workspaceId: ws.id, peerIds })}
                      close={close}
                    />
                  ),
                  { title: t("host.allowAgentDispatch"), cls: "wiz" },
                )
              }
            >
              <Icon name="server" cls="xs" />
              <span className="tray-peer-lbl">{t("draft.orch.peerShort")}</span>
              {allowedPeerHostIds.length ? (
                <span className="orch-dock-count num">{allowedPeerHostIds.length}</span>
              ) : null}
            </button>
          ) : null;
        const builtinsChip: ReactNode = (
          <DraftBuiltinSkillsChip
            policy={effectiveBuiltinSkills}
            globalDefault={globalBuiltinSkills}
            disabled={!!pending || !!waitingRunId}
            onChange={(next: BuiltinSkillsPolicy) => {
              const normalized = normalizeBuiltinSkillsPolicy(next);
              const matchesGlobal = builtinSkillsPoliciesEqual(normalized, globalBuiltinSkills);
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: matchesGlobal ? null : normalized,
                  },
                },
              }));
            }}
            onResetToGlobal={() => {
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: null,
                  },
                },
              }));
            }}
            onSavedAsGlobal={() => {
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: null,
                  },
                },
              }));
            }}
          />
        );
        const extraAux = (
          <span className="new-orch-aux-grp">
            {builtinsChip}
            {authChip}
            {peerChip}
          </span>
        );
        return (
          <DraftOrchBar
            suite={suite}
            profile={profile}
            graphLaunchMode={prefs.graphLaunchMode}
            suitesCatalog={suitesCatalog.data}
            suitesLoading={suitesCatalog.loading}
            profilesCatalog={profilesCatalog.data}
            profilesLoading={profilesCatalog.loading}
            library={library}
            workspaceId={ws.id}
            parentExecutor={prefs.executor}
            extra={extraAux}
            disabled={!!pending || !!waitingRunId}
            workspaceDefault={wsOrchDefault}
            onPinWorkspaceDefault={pinOrch}
            onClearWorkspaceDefault={clearOrchPin}
            onSelectStarter={(_suiteName, prompt) => {
              api.ui.getState().set((s) => {
                const draftTokens = { ...s.draftTokens };
                delete draftTokens[tabKey];
                return {
                  drafts: { ...s.drafts, [tabKey]: prompt },
                  draftTokens,
                };
              });
              focusNewComposer();
            }}
            onChange={(next) => {
              const nextSuiteObj = next.suite ? (suiteChoices.find((s) => s.name === next.suite) ?? null) : null;
              const nextProfiles = resolveProfileChoices({
                activeSuite: nextSuiteObj,
                catalog: profilesCatalog.data,
                library,
              });
              const nextResolved = resolveDraftOrchState({
                selection: next,
                suites: suiteChoices,
                profiles: nextProfiles,
              });
              const nextIsReadOnly = nextResolved.effectiveProfile?.access === "read-only";
              api.ui.getState().set((s) => {
                const cur = composerOf(s, tabKey);
                let nextPerm = cur.perm;
                if (nextIsReadOnly) {
                  if (cur.perm === null || autoSyncedReadOnlyRef.current) {
                    nextPerm = "read-only";
                    autoSyncedReadOnlyRef.current = true;
                  }
                } else if (autoSyncedReadOnlyRef.current && cur.perm === "read-only") {
                  nextPerm = null;
                  autoSyncedReadOnlyRef.current = false;
                }
                return {
                  comp: {
                    ...s.comp,
                    [tabKey]: {
                      ...cur,
                      suite: next.suite,
                      profile: next.profile,
                      ...(next.graphLaunchMode ? { graphLaunchMode: next.graphLaunchMode } : {}),
                      perm: nextPerm,
                      orchTouched: true,
                    },
                  },
                };
              });
            }}
          />
        );
      })();

  const checkoutError = canRetryCheckout
    ? t("draft.wt.unconfirmed")
    : wtError && wtError.draft === wtDraft
      ? wtError.message
      : null;
  const worktreeControls =
    !openingPrompt && showWorktreeDrawer ? (
      <>
        {isMobileHub ? <div className="mob-create-tray has-wt">{worktreeDrawerEl}</div> : null}
        {checkoutError && !creatingWt ? (
          <div className="draft-wt-status" role="alert">
            <Icon name="info" cls="sm" />
            <span>{checkoutError}</span>
            {canRetryCheckout ? (
              <button
                type="button"
                className="ibtn"
                aria-label={t("draft.wt.current")}
                onClick={() => clearCheckout(unresolved.command.commandId, true)}
              >
                <Icon name="x" cls="sm" />
              </button>
            ) : null}
          </div>
        ) : null}
      </>
    ) : null;

  const preparingCheckout = (): ComposerProps["blocked"] => {
    if (checkingWt) return { text: t(unresolved?.install ? "wt.scope.installing" : "wt.wizard.creating") };
    if (installIssue && unresolved?.install?.commandId === installIssue.id) {
      const skip = { label: t("wt.scope.skip"), run: () => void checkCheckout("skip") };
      return installIssue.status === "blocked"
        ? { text: t("wt.scope.blocked"), err: true, action: skip }
        : {
            text: t(installIssueLabel(installIssue.status)),
            err: true,
            action: {
              label: t(installIssue.status === "failed" ? "common.retry" : "wt.scope.install"),
              run: () => void checkCheckout("retry"),
            },
            secondaryAction: skip,
          };
    }
    return {
      text: t(unresolved?.install ? "wt.scope.unknown" : "wt.wizard.unknownTitle"),
      action: { label: t("orch.reconcileTask"), run: () => void checkCheckout() },
    };
  };

  const pluginEdit =
    pluginPreview && !storeBuild && !openingPrompt && prefs.pluginEdit?.tab === tabKey ? prefs.pluginEdit : undefined;
  const creation =
    pluginPreview && !storeBuild && !openingPrompt && prefs.pluginCreation?.tab === tabKey
      ? prefs.pluginCreation
      : undefined;
  const pluginRequest = pluginEdit ?? creation;
  const origin = pluginEdit?.reference ?? creation;
  const scopedHost = source?.host ?? host;
  const sameTarget =
    !pluginRequest ||
    (ws.id === pluginRequest.address &&
      !ws.archived &&
      !source?.capabilities &&
      !!origin &&
      scopedHost?.id === origin.hostId &&
      scopedHost.dataEpoch === origin.dataEpoch &&
      !showWorktreeDrawer);
  const validEdit = sameTarget && (!pluginRequest || draftPermission !== "read-only");
  const invalidTarget = pluginEdit ? "plugins.shareInvalid" : "plugins.creationInvalid";
  const pluginAttachment = pluginRequest ? (
    <div className="plugin-edit-attachment" role="status">
      <Icon name="puzzle" cls="sm" />
      <div className="plugin-grow">
        {pluginEdit ? (
          <>
            <strong>
              <bdi>{pluginEdit.title}</bdi> ·{" "}
              {t("plugins.revision", { n: pluginEdit.reference.revision.toLocaleString(locale) })}
            </strong>
            <span className="plugin-caption">{t("plugins.shareOnSend")}</span>
          </>
        ) : (
          <strong>{t("plugins.withAgent")}</strong>
        )}
      </div>
      <button
        type="button"
        className="ibtn sm"
        aria-label={t(pluginEdit ? "plugins.detachCopy" : "plugins.detachCreation")}
        title={t(pluginEdit ? "plugins.detachCopy" : "plugins.detachCreation")}
        onClick={() =>
          api.ui.getState().set((s) => {
            const text = s.drafts[tabKey] ?? "";
            const prompt = t(pluginEdit ? "plugins.copyPrompt" : "plugins.agentPrompt");
            const rest =
              text === prompt ? "" : creation && text.startsWith(`${prompt}\n`) ? text.slice(prompt.length + 1) : text;
            return {
              comp: {
                ...s.comp,
                [tabKey]: { ...composerOf(s, tabKey), pluginEdit: undefined, pluginCreation: undefined },
              },
              ...(text !== rest ? { drafts: { ...s.drafts, [tabKey]: rest } } : {}),
            };
          })
        }
      >
        <Icon name="x" cls="sm" />
      </button>
    </div>
  ) : null;

  const checkoutBlock = (): ComposerProps["blocked"] => {
    if (differentSource) return { text: t("window.recovery"), err: true };
    if (unresolved) return creatingWt || (canRetryCheckout && showWorktreeDrawer) ? null : preparingCheckout();
    if (!showWorktreeDrawer) return null;
    if (wt.scope && reviewScope === wt.scope) {
      return {
        text: t("wt.scope.moved"),
        action: {
          label: t("wt.wizard.advanced"),
          run: () => openDraftWorktreeOptions(api, { workspace: ws, initial: wt, onChange: setWt }),
        },
      };
    }
    if (base.ref) return null;
    return base.pending
      ? { text: t("common.loading"), allowEditing: true }
      : {
          text: t("wt.base.unavailable"),
          err: true,
          allowEditing: true,
          action: { label: t("common.retry"), run: () => void base.branches.refresh() },
        };
  };

  const composerEl = (
    <Composer
      target={tabKey}
      draftAccountPreview={preview}
      accountProfile={accountProfile}
      draftAuth={staleChoice ? null : activeOverride?.target}
      independentCredential={independentCredential}
      reviewCarriedCreate={async (receipt) => {
        if (!supportsCarry || (!isMobileHub && api.activeKey() !== tabKey)) return false;
        const reference = receipt.result?.targetReference;
        const name =
          receipt.result?.targetKind === "native_account"
            ? (selectedLabel ?? inherited ?? undefined)
            : reference
              ? (matchingProfiles.find((item) => item.id === reference)?.name ??
                matchingCreds.find((item) => item.id === reference)?.label)
              : shared
                ? nativeAccountLabel(shared, accountContext.nativeAccounts)
                : undefined;
        const confirmed = await reviewCarriedCreate(api, ws.id, receipt, name);
        return confirmed && (isMobileHub ? !!wrapRef.current : api.activeKey() === tabKey);
      }}
      workspaceId={ws.id}
      fixedExecutor={null}
      running={false}
      newDraft
      autoFocus={!hidden && !env.keyboardAware}
      followUps={
        pluginAttachment ? (
          <>
            {worktreeControls}
            {pluginAttachment}
          </>
        ) : (
          worktreeControls
        )
      }
      savedDraft={
        !openingPrompt && stashedDraft
          ? { restore: () => applyStashedDraft(stashedDraft), discard: dismissStashedDraft }
          : undefined
      }
      blocked={
        !sameTarget
          ? { text: t(invalidTarget), allowEditing: true }
          : !validEdit
            ? {
                text: t("perm.read-only"),
                allowEditing: true,
                action: { label: t("composer.slash.permissions.desc"), run: "permissions" },
              }
            : ws.unavailable
              ? {
                  text: t("draft.wsUnavailable", { why: formatUserError(ws.unavailable, t) }),
                  err: true,
                  action: !remote
                    ? localCtrl.canStart
                      ? {
                          label: localCtrl.starting ? t("host.quickStarting") : t("host.quickStart"),
                          run: () => void localCtrl.startNow(),
                        }
                      : { label: t("host.openSettings"), run: () => api.openSettings("host") }
                    : {
                        label: t("common.retry"),
                        run: () => void api.host.directory?.recheck(undefined, { reason: "manual" }),
                      },
                }
              : source?.capabilities && !source.capabilities.includes("operate")
                ? { text: t("host.readOnly") }
                : (checkoutBlock() ??
                  (carriesHistory && !supportsCarry
                    ? {
                        allowEditing: true,
                        text: t("carriedCreate.upgrade"),
                        action: { label: t("accountChoice.newChat"), run: () => openEmptyDraft(api, ws.id) },
                      }
                    : invalidAccount
                      ? {
                          allowEditing: true,
                          text: hasInput
                            ? t("composer.notSent")
                            : showRule
                              ? t("accountChoice.review")
                              : t("accountChoice.unavailable"),
                          err: true,
                          action: {
                            label: t("accountChoice.reselect"),
                            run: () => {
                              accountMenuButton.current?.focus({ preventScroll: true });
                              accountMenuButton.current?.click();
                            },
                          },
                        }
                      : waitingRunId
                        ? { text: t("plans.status.starting") }
                        : null))
      }
      beforeSend={
        showWorktreeDrawer
          ? {
              run: createDraftCheckout,
              icon: "branch",
              label: t(unresolved?.install ? "wt.scope.installing" : "wt.wizard.creating"),
            }
          : undefined
      }
      prepareSend={(r, commandId) => {
        if (
          pluginRequest &&
          (!validEdit || r.prefs.perm === "read-only" || (r.overrideWorkspaceId ?? ws.id) !== pluginRequest.address)
        )
          throw new Error(t(invalidTarget));
        if (
          invalidAccount ||
          (authOverride &&
            (authOverride.scope !== accountDraftScope(api.host, r.overrideWorkspaceId ?? ws.id) ||
              authOverride.executor !== rawExecutorKey(r.prefs.executor) ||
              authOverride.hostKey !==
                (api.host.directory?.sourceForWorkspace(r.overrideWorkspaceId ?? ws.id)?.key ?? "local")))
        ) {
          throw new Error(t("accountChoice.unavailable"));
        }
        if (isMobileHub) {
          const stage = wrapRef.current;
          sendOrigin.current = captureMobileCreateComposer(stage);
          // A focused Send button would immediately re-expand the new reply capsule.
          const active = document.activeElement;
          if (active instanceof HTMLElement && stage?.contains(active)) active.blur();
        }
        return {
          type: "agent.create",
          ...(pluginEdit ? { pluginDraft: pluginEdit.reference } : {}),
          commandId,
          workspaceId: r.overrideWorkspaceId ?? ws.id,
          executor: r.prefs.executor,
          model: r.prefs.model,
          effort: r.prefs.effort,
          ...(r.prefs.fast ? { fast: true } : {}),
          permissionMode: r.prefs.perm,
          parentId: null,
          text: r.text,
          ...(r.startAsGoal ? { startAsGoal: true } : {}),
          mentions: r.mentions,
          ...(r.attachments?.length ? { attachments: r.attachments } : {}),
          ...(r.carriedContext ? { carriedContext: r.carriedContext } : {}),
          ...(suite ? { suite } : {}),
          ...(profile ? { profile } : {}),
          ...(prefs.graphLaunchMode === "confirm" ? { graphLaunchMode: "confirm" as const } : {}),
          ...(!isAllBuiltinSkillsEnabled(effectiveBuiltinSkills) || prefs.builtinSkills
            ? { builtinSkills: effectiveBuiltinSkills }
            : {}),
          ...(prefs.guidanceScenario ? { guidanceScenario: prefs.guidanceScenario } : {}),
          ...(prefs.browserSessionId ? { browserSessionId: prefs.browserSessionId } : {}),
          ...(prefs.computerSessionId ? { computerSessionId: prefs.computerSessionId } : {}),
          ...(r.prefs.perm !== "read-only" && allowedPeerHostIds.length ? { allowedPeerHostIds } : {}),
          ...(authOverride ? { authBindingOverride: authOverride.target } : expectedDefault ? { expectedDefault } : {}),
        };
      }}
      beforeAccept={async (receipt) => {
        const id = receipt.result?.agentId;
        if (!id) return;
        // Until the row arrives, Conversation can show the prompt but has no reply editor.
        await Promise.all([sendMotion.current?.finished, waitForCreatedRow(api.host, "agents", id)]);
      }}
      onSent={(receipt) => {
        const run = receipt.result?.runId;
        const id =
          receipt.result?.agentId ?? (run ? api.host.getState().runs.find((r) => r.id === run)?.agentId : null);
        const prompt = firstPromptFromSubmission(api.ui.getState().submissions[tabKey], tabKey);
        if (!prompt) return;
        if (!id) {
          if (run) setAcceptedRun({ id: run, prompt });
          return;
        }
        recordFirstPrompt({ ...prompt, agentId: id, turnId: receipt.result?.turnId ?? null });
        return openCreatedConversation(id);
      }}
    />
  );

  const leadsEl = openingPrompt ? null : (
    <DraftStarters key={ws.id} workspaceId={ws.id} agents={agents} onOpen={(id) => api.openTab(agentKey(id))} />
  );

  if (isMobileHub) {
    return (
      <div
        ref={wrapRef}
        onFocusCapture={() => void preloadConversation()}
        data-sending={sendingFromHub || undefined}
        className={`mob-create-stage${openingPrompt ? " is-sending" : ""}`}
      >
        <div className="mob-create-scroll" data-shell-swipe="reading">
          {openingPrompt ? (
            <OpeningPrompt
              prompt={openingPrompt}
              workspaceId={ws.id}
              sending={Boolean(pending?.sending || acceptedRun)}
            />
          ) : (
            <div className="mob-create-body">
              <div className="mob-create-hero">
                <DraftWelcome where={where} compact={isMobileHub} />
              </div>
              {zeroReadyCard}
              <fieldset className="mob-create-quick" aria-label={t("mobile.create.quickActions")}>
                {worktreeEnabled ? (
                  <button
                    type="button"
                    className={`mob-create-qbtn${wt.mode === "new" ? " is-active" : ""}`}
                    data-act="quick-worktree"
                    aria-pressed={wt.mode === "new"}
                    disabled={!!pending || !!waitingRunId || checkoutLocked}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setWt({ ...wt, mode: wt.mode === "new" ? "current" : "new" });
                    }}
                  >
                    <span className="mob-create-qic" aria-hidden="true">
                      <Icon name="branch" cls="sm" />
                    </span>
                    <span className="mob-create-qlbl ell">{t("mobile.create.worktree")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="mob-create-qbtn"
                    data-act="quick-project"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      api.actions.createProject();
                    }}
                  >
                    <span className="mob-create-qic" aria-hidden="true">
                      <Icon name="tree" cls="sm" />
                    </span>
                    <span className="mob-create-qlbl ell">{t("mobile.create.project")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-terminal"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.newTerminal(ws.id);
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="term" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.terminal")}</span>
                </button>
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-browser"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.newBrowser();
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="globe" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.browser")}</span>
                </button>
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-workspace"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.addWorkspace(ws.projectId);
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="folder" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.workspace")}</span>
                </button>
              </fieldset>
              {orchBarEl ? <div className="mob-create-orch-strip">{orchBarEl}</div> : null}
              {leadsEl}
            </div>
          )}
        </div>
        {accountNotice}
        {composerEl}
      </div>
    );
  }

  return (
    <div className={openingPrompt ? "conv" : "scroll new-agent-scroll"}>
      <div ref={wrapRef} data-shell-swipe="reading" className={openingPrompt ? "conv" : "newwrap"}>
        {openingPrompt ? (
          <OpeningPrompt
            prompt={openingPrompt}
            workspaceId={ws.id}
            sending={Boolean(pending?.sending || acceptedRun)}
          />
        ) : (
          welcome
        )}
        {accountNotice}
        {composerEl}
        {openingPrompt ? null : (
          <div className="new-composer-tray">
            <div className="new-tray-row">
              <div className="new-tray-left">{orchBarEl}</div>
              <DraftTrayActions
                workspace={ws}
                disabled={!!pending || !!waitingRunId || checkoutLocked}
                worktreeEnabled={worktreeEnabled}
                worktreeState={wt}
                onChangeWorktree={setWt}
              />
            </div>
          </div>
        )}
        {leadsEl}
      </div>
    </div>
  );
}
