import { type CompanionUpload, SILENT_RECONNECT_GRACE_MS } from "@ramulus/client";
import "./companion-dest-styles.ts";
import { resolveCompanionPalette } from "@ramulus/companion";
import type {
  AttachmentRef,
  CompanionConfigurePatch,
  CompanionMessageRef,
  CompanionRef,
  CompanionSummary,
  ComputerSession,
  PermissionMode,
} from "@ramulus/core";
import { splitHostScope } from "@ramulus/core";
import {
  type CSSProperties,
  type DragEvent,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { storeBuild } from "../plugins/channel.ts";
import { PluginActivityCard } from "../plugins/PluginActivityCard.tsx";
import { MobileCompanionTalkKey, useShell, useTabHidden } from "../shell/context.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { panes } from "../state/layout.ts";
import { useUi } from "../state/ui-store.ts";
import { motionTime } from "../ui/gesture-motion.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { computerKey } from "../workbench/keys.ts";
import { CompanionBackdropLayer } from "./CompanionBackdropLayer.tsx";
import { CompanionComposer, type CompanionDraftRestore } from "./CompanionComposer.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { CompanionStream } from "./CompanionStream.tsx";
import { CompanionTalkCapsule, openTalkMenu } from "./CompanionTalkCapsule.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { deriveStageContextRef } from "./companion-composer-refs.ts";
import { companionActionError } from "./companion-failure.ts";
import type { CompanionReplyQuote } from "./companion-reply-quote.ts";
import { findCompanionMessageMatches } from "./companion-transcript.ts";
import { companionTalkKey, isBorrowedWorkbenchTabKey } from "./keys.ts";
import { MobileCompanionHeader } from "./MobileCompanionHeader.tsx";
import { useCompanionPluginWorkspace } from "./plugin-workspace.ts";
import { TALK_TAB_MENU, useTalkInTab } from "./talk-tab.ts";

const EMPTY_COMPUTER_SESSIONS: readonly ComputerSession[] = [];

function hasDraggedFiles(e: DragEvent): boolean {
  return Boolean(e.dataTransfer && Array.from(e.dataTransfer.types ?? []).includes("Files"));
}

import {
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionDraft,
  useCompanionMatters,
  useCompanionPermissions,
  useCompanionStream,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTurns,
  useCompanionVoice,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

function CompanionConfigNotice({ error, retry }: { error: string | null; retry: () => void }) {
  const t = useT();
  const slow = useDelayedPending(!error, SILENT_RECONNECT_GRACE_MS);
  if (!error && !slow) return <SurfacePending variant="inline" />;
  return (
    <div className="companion-notice" data-tone={error ? "error" : undefined} role={error ? "alert" : "status"}>
      <span>{error ?? t("conn.directStage.signaling")}</span>
      <button type="button" className="btn xs" onClick={retry}>
        {t("common.retry")}
      </button>
    </div>
  );
}

export interface CompanionTalkViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionTalkView({ companionRef }: CompanionTalkViewProps) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();
  const conn = useConnectionOverview();
  const computerSessions = useVisibleHostTree((s) => s.computerSessions ?? EMPTY_COMPUTER_SESSIONS);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const agents = useVisibleHostTree((s) => s.agents);
  const [replyQuote, setReplyQuote] = useState<CompanionReplyQuote | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCursor, setSearchCursor] = useState(0);
  const [stageDragging, setStageDragging] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const dropIngestRef = useRef<((files: FileList | readonly File[]) => void) | null>(null);
  const followOnSendRef = useRef<(() => void) | null>(null);
  const restoreRef = useRef<CompanionDraftRestore>(null);
  const withdrawing = useRef(new Set<string>());

  const phoneTalkKey = useContext(MobileCompanionTalkKey);
  const hidden = useTabHidden();
  const talkInTab = useTalkInTab();
  const { allCompanions, primaryCompanion, connectionForHost } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const { setView, resumeCompanion, openMatter, configure, checkTurn } = useCompanionActions();

  const companion = useMemo(
    () =>
      summaryState.companion ??
      resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
      null,
    [allCompanions, companionRef, primaryCompanion?.companionId, summaryState.companion],
  );

  // A saved reference may belong to a remote Host whose directory is still
  // restoring. Only start panel reads with the resolved, scoped ID.
  const companionId = companion?.companionId ?? null;
  const mobileHeader = !!companionId && phoneTalkKey === companionTalkKey(companionId);
  const selectedConfig = useSelectedCompanionConfig(companionId);
  const plugins = useCompanionPluginWorkspace(api, hidden || storeBuild ? null : companionId);
  const pluginWorkspace = plugins?.canAuthor ? plugins : null;
  const plugin = pluginWorkspace?.current;
  const {
    activeMatters,
    matters,
    companionActiveMatterSlug,
    loading: loadingMatters,
  } = useCompanionMatters(companionId);

  const prevCompanionIdRef = useRef(companionId);
  useEffect(() => {
    if (prevCompanionIdRef.current === companionId) return;
    prevCompanionIdRef.current = companionId;
    setReplyQuote(null);

    setSearchOpen(false);
    setSearchQuery("");
    setSearchCursor(0);
    setStageDragging(false);
    dragDepthRef.current = 0;
  }, [companionId]);

  const layout = useUi((s) => (companionId ? s.groups[`companion@${companionId}`]?.root : null));
  const stageContexts = useMemo(() => {
    if (!layout || !companionId) return [];
    const items = new Map<string, NonNullable<ReturnType<typeof deriveStageContextRef>>>();
    for (const pane of panes(layout)) {
      const key = pane.tabs[pane.act];
      if (!key || key === companionTalkKey(companionId) || !isBorrowedWorkbenchTabKey(key)) continue;
      const item = deriveStageContextRef(key, { workspaces, agents, host: hostStore.getState().host });
      if (item) items.set(item.key, item);
    }
    return Array.from(items.values());
  }, [layout, companionId, hostStore, workspaces, agents]);

  const activeMatter = useMemo(() => {
    if (!companionActiveMatterSlug) return null;
    return (
      activeMatters.find((m) => m.companionId === companionId && m.matterId === companionActiveMatterSlug) ??
      activeMatters.find((m) => m.companionId === companionId && m.slug === companionActiveMatterSlug) ??
      null
    );
  }, [activeMatters, companionActiveMatterSlug, companionId]);

  // A saved matter slug can arrive before its directory. Don't open the
  // unfiltered conversation or announce an unavailable matter while resolving it.
  const missingMatter = !!companionActiveMatterSlug && !activeMatter;
  const resolvingMatter = missingMatter && loadingMatters;
  const stream = useCompanionStream(resolvingMatter ? null : companionId, activeMatter?.matterId ?? null, {
    includeDraft: false,
  });
  const target = `companion-main:${companionId}`;
  const localText = useUi((state) => state.drafts[target]);
  const isolated = !!api.platform.desktop?.windows;
  const saveText = useCallback(
    (text: string) => api.ui.setState((state) => ({ drafts: { ...state.drafts, [target]: text } })),
    [api.ui, target],
  );
  const setDraft = isolated ? saveText : stream.setDraft;
  const legacyText = useCompanionDraft(companionId, api.platform.desktop?.windows?.identity.id === "initial")?.text;
  useEffect(() => {
    if (!legacyText || localText !== undefined || !companionId) return;
    saveText(legacyText);
    if (api.ui.flush?.()) void hostStore.clearCompanionDraft?.(companionId);
  }, [legacyText, localText, companionId, saveText, api.ui, hostStore]);
  const { turns } = useCompanionTurns(companionId, 40);
  const { permissions, answerPermission } = useCompanionPermissions(companionId);
  const voice = useCompanionVoice(
    selectedConfig.config,
    selectedConfig.hostDefaults,
    !hidden && stream.status !== "loading",
  );
  const backdrop = companion?.appearance.backdropPreset ?? "none";
  const companionPalette = useMemo(
    () => (companion ? resolveCompanionPalette(companion.appearance) : null),
    [companion],
  );
  // The SDK already orders and deduplicates public messages, including progress.
  const visibleMessages = stream.messages;

  const activeMatterId = activeMatter?.matterId ?? null;
  const localDraft = useMemo(
    () =>
      isolated && localText && companionId
        ? { text: localText, companionId, matterId: activeMatterId, mode: "steer" as const, updatedAt: 0 }
        : null,
    [activeMatterId, companionId, isolated, localText],
  );
  const clearLocalDraft = useCallback(async () => saveText(""), [saveText]);
  const matterTitles = useMemo(() => new Map(matters.map((m) => [m.matterId, m.title])), [matters]);
  const currentTurn = turns.find(
    (turn) =>
      turn.turnId === summaryState.phase?.turnId && turn.companionId === companionId && turn.status === "running",
  );
  const origin = currentTurn?.originMessageId
    ? visibleMessages.find((message) => message.messageId === currentTurn.originMessageId)
    : null;
  // The main timeline can show messages from several matters. Only a proven
  // match may steer or stop the foreground turn from this composer.
  const activeTurnId =
    !missingMatter &&
    origin?.role === "user" &&
    origin.companionId === companionId &&
    origin.matterId === activeMatterId
      ? (currentTurn?.turnId ?? null)
      : null;
  const effectivePhase = activeTurnId ? summaryState.phase : null;

  // Message previews change on every reply. Keep the editor's identity,
  // mention targets and recall list stable while only the reply is changing.
  const composerIdentity = useShallow((item: CompanionSummary | null) =>
    item ? { companionId: item.companionId, hostId: item.hostId, name: item.name } : null,
  )(companion);
  const mentionTargets = useShallow((items: readonly CompanionSummary[]) =>
    items.filter((item) => item.companionId !== companionId),
  )(allCompanions);
  const historyPrompts = useShallow((messages: typeof visibleMessages) => {
    const out: string[] = [];
    for (let i = messages.length - 1; i >= 0 && out.length < 30; i--) {
      const m = messages[i];
      if (m && m.role === "user" && m.text.trim()) out.push(m.text);
    }
    return out;
  })(visibleMessages);

  const isPaused = companion?.status === "paused";
  const isWorkspaceUnavailable = companion?.status === "workspace_unavailable";
  const resolvedCompanionId = companion?.companionId ?? null;
  const isEmptyChat =
    visibleMessages.length === 0 &&
    stream.outbox.length === 0 &&
    permissions.length === 0 &&
    !effectivePhase &&
    stream.status === "ready" &&
    !stream.hasOlder &&
    !stream.hasNewer;

  // Never let an unrelated Agent's screen controls cover another Companion's chat.
  const liveComputerSession = useMemo(() => {
    if (!companionId) return null;
    const { scope, rawId } = splitHostScope(companionId);
    const active = computerSessions.filter((session) => {
      if (session.state !== "handoff_waiting" && session.state !== "agent_acting") return false;
      const owner = splitHostScope(session.agentId ?? session.handoff?.agentId ?? "");
      return owner.scope === scope && owner.rawId === `companion:${rawId}`;
    });
    return active.find((session) => session.state === "handoff_waiting") ?? active[0] ?? null;
  }, [companionId, computerSessions]);

  // A compact first page may not include the prompt needed for Stop or a
  // search result. Restore the usual window on demand, even if search opened
  // before the first page arrived.
  const { hasOlder, loadOlder } = stream;
  const loadedCount = visibleMessages.length;
  const needsHistory = searchOpen || (!!currentTurn?.originMessageId && !origin);
  useEffect(() => {
    if (needsHistory && hasOlder && loadedCount < 50) void loadOlder(50 - loadedCount);
  }, [needsHistory, hasOlder, loadedCount, loadOlder]);

  // In-conversation search state
  const searchMatches = useMemo(
    () => (searchOpen && searchQuery.trim() ? findCompanionMessageMatches(visibleMessages, searchQuery) : []),
    [searchOpen, searchQuery, visibleMessages],
  );
  const clampedSearchIdx =
    searchMatches.length > 0
      ? ((searchCursor % searchMatches.length) + searchMatches.length) % searchMatches.length
      : 0;
  const activeSearchMsgId = searchMatches.length > 0 ? (searchMatches[clampedSearchIdx] ?? null) : null;

  useEffect(() => {
    setSearchCursor(searchQuery.trim() && searchMatches.length > 0 ? searchMatches.length - 1 : 0);
  }, [searchQuery, searchMatches.length]);

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (!input || input.closest("[inert]")) return;
      input.focus({ preventScroll: true });
      input.select();
    });
  }, []);

  const showTabMenu = useEffectEvent((anchor: HTMLElement) => {
    if (!companion) return;
    return openTalkMenu(api, anchor, companion.companionId, effectivePhase, openSearchBar, "start");
  });
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !talkInTab || hidden || !resolvedCompanionId) return;
    let close: (() => void) | undefined;
    const open = (event: Event) => {
      close = showTabMenu((event as CustomEvent<HTMLElement>).detail);
    };
    stage.addEventListener(TALK_TAB_MENU, open);
    return () => {
      stage.removeEventListener(TALK_TAB_MENU, open);
      // The tab itself stays mounted when rotation restores the floating capsule.
      close?.();
    };
  }, [talkInTab, hidden, resolvedCompanionId]);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchCursor(0);
  }, []);

  const stepSearch = useCallback(
    (delta: 1 | -1) => {
      if (searchMatches.length === 0) return;
      setSearchCursor((prev) => (prev + delta + searchMatches.length) % searchMatches.length);
    },
    [searchMatches.length],
  );

  // Intercept Cmd+F / Ctrl+F when focus is inside the Companion talk stage (or no dialog is blocking)
  useEffect(() => {
    if (hidden) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        const stage = stageRef.current;
        if (!stage) return;
        const activeEl = document.activeElement;
        const insideStage = activeEl ? stage.contains(activeEl) || activeEl === document.body : true;
        if (!insideStage) return;
        e.preventDefault();
        openSearchBar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hidden, openSearchBar]);

  const registerDropIngest = useCallback((fn: ((files: FileList | readonly File[]) => void) | null) => {
    dropIngestRef.current = fn;
  }, []);
  const registerFollowOnSend = useCallback((fn: (() => void) | null) => {
    followOnSendRef.current = fn;
  }, []);

  const handleStageDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setStageDragging(true);
  }, []);

  const handleStageDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setStageDragging(true);
  }, []);

  const handleStageDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setStageDragging(false);
  }, []);

  const handleStageDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setStageDragging(false);
    if (e.defaultPrevented) return;
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    dropIngestRef.current?.(files);
  }, []);

  const handleTakeOverComputer = useCallback(
    async (sess: ComputerSession) => {
      try {
        await api.host.client.computer?.takeControl(sess.id);
        api.openTab(computerKey(sess.id), { dest: "companion", beside: true });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [api],
  );

  const handleEmergencyStopComputer = useCallback(
    async (sess: ComputerSession) => {
      try {
        await api.host.client.computer?.emergencyStop(sess.id, "companion_talk_banner_stop");
        api.overlays.toast(t("computer.emergencyStopped"), { kind: "err" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [api, t],
  );

  const handleStop = useCallback(async () => {
    if (!activeTurnId) return;
    const res = await stream.cancelTurn(activeTurnId);
    if (res.error) {
      api.overlays.toast(res.error, { kind: "err" });
      throw new Error(res.error);
    }
  }, [activeTurnId, api.overlays, stream.cancelTurn]);
  const handleRetryTurn = useCallback(
    async (turnId: string) => {
      const res = await stream.retryTurn(turnId);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      return res;
    },
    [api.overlays, stream.retryTurn],
  );
  const handleCheckTurn = useCallback(
    async (turnId: string) => (companionId ? checkTurn(companionId, turnId) : null),
    [companionId, checkTurn],
  );
  const handleWithdrawQueued = useCallback(
    async (turnId: string, restoreText: string, matterId: string | null) => {
      if (withdrawing.current.has(turnId)) return;
      withdrawing.current.add(turnId);
      try {
        const res = await stream.cancelTurn(turnId, { withdrawMessage: true });
        const receipt = res.receipt;
        const result = receipt?.result?.turnId === turnId ? receipt.result : null;
        if (res.transportUnknown || receipt?.error?.code === "outcome_unknown") {
          api.overlays.toast(t("err.outcomeUnknown"), { kind: "err" });
          return;
        }
        if (result?.status === "running" && receipt?.error?.code === "invalid_state") {
          api.overlays.toast(t("companion.stream.withdrawStarted"), {
            kind: "info",
            action: {
              label: t("companion.turn.stop"),
              run: async () => {
                const stopped = await stream.cancelTurn(turnId);
                if (stopped.error) api.overlays.toast(stopped.error, { kind: "err" });
              },
            },
          });
          return;
        }
        if (receipt?.status !== "accepted" || result?.withdrawn !== "true") {
          const ended = result && ["completed", "failed", "cancelled"].includes(result.status ?? "");
          api.overlays.toast(ended ? t("companion.stream.withdrawEnded") : companionActionError(res, t), {
            kind: "err",
          });
          return;
        }
        const emptyComposer = () => {
          const current = restoreRef.current;
          return current && current.companionId === companionId && current.matterId === matterId && current.isEmpty()
            ? current
            : null;
        };
        const copy = {
          label: t("ctx.copyRaw"),
          run: async () => {
            const ok = await writeClipboardText(restoreText);
            api.overlays.toast(t(ok ? "msg.copied" : "common.copyFailed"), { kind: ok ? "ok" : "err" });
          },
        };
        const restore = {
          label: t("queue.putBack"),
          run: () => {
            const composer = emptyComposer();
            if (composer) composer.restore(restoreText);
            else api.overlays.toast(t("companion.stream.withdrawnToast"), { action: copy });
          },
        };
        api.overlays.toast(t("companion.stream.withdrawnToast"), {
          kind: "info",
          ...(restoreText.trim() ? { action: emptyComposer() ? restore : copy, ms: 8000 } : {}),
        });
      } finally {
        withdrawing.current.delete(turnId);
      }
    },
    [api.overlays, companionId, stream.cancelTurn, t],
  );
  const handleOpenProviders = useCallback(() => {
    api.openSettings("providers");
  }, [api]);
  const handleOpenCompanionSettings = useCallback(() => {
    setView("settings");
  }, [setView]);
  const handleClearReplyQuote = useCallback(() => setReplyQuote(null), []);
  const handleQuote = useCallback((quote: CompanionReplyQuote) => {
    setReplyQuote(quote);
    if (!canAnimateStage()) return;
    const source = stageRef.current?.querySelector<HTMLElement>(
      `[data-companion-msg-id="${CSS.escape(quote.messageId)}"]`,
    );
    const bubble = source?.querySelector<HTMLElement>(".companion-msg-bubble, .companion-msg-user-bubble");
    if (!bubble) return;
    const style = getComputedStyle(bubble);
    bubble.animate([{ boxShadow: "inset 0 0 0 2px var(--brand-accent)" }, { boxShadow: style.boxShadow }], {
      duration: motionTime(style, "--motion-sheet", 300),
      easing: style.getPropertyValue("--ease-standard").trim() || "ease-out",
    });
  }, []);
  const handleUsePrompt = useCallback(
    (promptText: string) => {
      setDraft(promptText, {
        matterId: activeMatterId,
        mode: "steer",
        immediate: true,
      });
      requestAnimationFrame(() => api.focusComposer());
    },
    [activeMatterId, api, setDraft],
  );
  const pendingExec = useRef(Promise.resolve<unknown>(undefined));
  const handleConfigureExec = useCallback(
    (mainExec: NonNullable<CompanionConfigurePatch["mainExec"]>) => {
      if (!resolvedCompanionId) return Promise.resolve();
      // Keep a model pick and subsequent tier edits in order even on a slow connection.
      const save = () => configure(resolvedCompanionId, { mainExec });
      pendingExec.current = pendingExec.current.then(save, save);
      return pendingExec.current;
    },
    [configure, resolvedCompanionId],
  );
  const handleConfigurePermission = useCallback(
    (permissionMode: PermissionMode | null) => {
      if (!resolvedCompanionId) return Promise.resolve();
      return configure(resolvedCompanionId, { permissionMode });
    },
    [configure, resolvedCompanionId],
  );
  const handleClearMatter = useCallback(() => openMatter(null, companionId), [openMatter, companionId]);
  const handleSend = useCallback(
    ({
      text,
      matterId,
      mode,
      upload,
      attachments,
      refs,
    }: {
      text: string;
      matterId: string | null;
      mode: "steer";
      upload?: CompanionUpload;
      attachments: AttachmentRef[];
      refs: CompanionMessageRef[];
    }) => {
      if (missingMatter || matterId !== activeMatterId) throw new Error(t("companion.matters.unavailable"));
      // The Host can already be running a matching turn before its event reaches this pane.
      // Pin a known turn, but never downgrade a quick follow-up based on a stale view.
      // Arm following before the outbox publishes. The stream measures the committed DOM.
      followOnSendRef.current?.();
      return stream.sendMessage(
        {
          text,
          matterId: matterId ?? undefined,
          mode,
          ...(activeTurnId ? { expectedTurnId: activeTurnId } : {}),
          attachments: attachments.length > 0 ? attachments : undefined,
          refs: refs.length > 0 ? refs : undefined,
        },
        undefined,
        upload,
      );
    },
    [activeMatterId, activeTurnId, missingMatter, stream.sendMessage, t],
  );

  // The device can lose Internet access while its loopback Host is still live.
  const deviceOffline = conn.phase === "device_offline";
  const showMissingMatter = missingMatter && !resolvingMatter;
  const hasNotices = deviceOffline || isPaused || isWorkspaceUnavailable || showMissingMatter;
  const notices = useMemo(() => {
    if (!hasNotices || !resolvedCompanionId) return null;
    return (
      <>
        {deviceOffline ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}
        {showMissingMatter ? (
          <div className="companion-notice" data-tone="attention" role="status">
            <span className="companion-notice-copy">{t("companion.matters.unavailable")}</span>
            <button type="button" className="btn xs" onClick={handleClearMatter}>
              {t("companion.matters.addressBack")}
            </button>
          </div>
        ) : null}
        {isWorkspaceUnavailable ? (
          <div className="companion-notice" data-tone="error" role="alert">
            <Icon name="info" cls="xs" />
            <span className="companion-notice-copy">
              <b>{t("companion.dir.unavailableTitle")}</b>
              <span>{t("companion.dir.unavailableBody")}</span>
            </span>
            <button type="button" className="btn xs primary" onClick={() => setView("settings")}>
              {t("companion.dir.rebind")}
            </button>
          </div>
        ) : null}
        {isPaused ? (
          <div className="companion-notice" data-tone="attention" role="status">
            <Icon name="pause" cls="xs" />
            <span className="companion-notice-copy">
              <b>{t("companion.status.paused")}</b>
            </span>
            <button type="button" className="btn xs" onClick={() => void resumeCompanion(resolvedCompanionId)}>
              <Icon name="play" cls="xs" />
              {t("companion.enableNow")}
            </button>
          </div>
        ) : null}
      </>
    );
  }, [
    deviceOffline,
    conn.statusText,
    conn.tipText,
    hasNotices,
    showMissingMatter,
    handleClearMatter,
    isPaused,
    isWorkspaceUnavailable,
    resolvedCompanionId,
    resumeCompanion,
    setView,
    t,
  ]);

  if (!companion) {
    return null;
  }

  const hostState = connectionForHost(companion.hostId);
  const replyPhase =
    hostState.connection === "live" &&
    !isPaused &&
    !isWorkspaceUnavailable &&
    permissions.length === 0 &&
    effectivePhase &&
    effectivePhase.phase !== "queued" &&
    effectivePhase.phase !== "waiting"
      ? effectivePhase.phase
      : null;

  return (
    <section
      ref={stageRef}
      className={`companion-talk-stage${stageDragging ? " is-stage-drag" : ""}${backdrop !== "none" ? " has-backdrop" : ""}`}
      data-empty={isEmptyChat ? "true" : undefined}
      data-phone-talk={mobileHeader || undefined}
      data-has-banner={Boolean(liveComputerSession || activeMatter || searchOpen) || undefined}
      data-backdrop={backdrop}
      data-companion-space={companion.companionId}
      aria-hidden={hidden || undefined}
      aria-label={companion.name}
      style={
        companionPalette
          ? ({
              "--companion-tint": companionPalette.coat,
              "--companion-tint-2": companionPalette.accent,
            } as CSSProperties)
          : undefined
      }
      onDragEnter={handleStageDragEnter}
      onDragOver={handleStageDragOver}
      onDragLeave={handleStageDragLeave}
      onDrop={handleStageDrop}
    >
      <CompanionBackdropLayer companionId={companion.companionId} preset={backdrop} />
      {mobileHeader ? (
        <MobileCompanionHeader
          key={companion.companionId}
          companion={companion}
          turns={turns}
          phase={effectivePhase}
          hostState={hostState}
          pendingPermissions={permissions.length}
          quiet={summaryState.quiet}
          voice={voice}
          messages={visibleMessages}
          onBack={api.goBackMobile}
          onSearch={openSearchBar}
        />
      ) : null}
      {liveComputerSession ? (
        <section
          className={`companion-computer-live-banner${liveComputerSession.state === "handoff_waiting" ? " is-handoff" : ""}`}
          role="status"
          aria-label={t("companion.computer.liveBanner")}
        >
          <span
            className={`companion-computer-live-dot${liveComputerSession.state === "handoff_waiting" ? " is-handoff" : ""}`}
            aria-hidden="true"
          />
          <div className="companion-computer-live-copy">
            <div className="companion-computer-live-top">
              <b className="ell">{liveComputerSession.target.label}</b>
              <span className={`pill${liveComputerSession.state === "handoff_waiting" ? " att" : " brand"}`}>
                {t(`computer.state.${liveComputerSession.state}`)}
              </span>
            </div>
            {liveComputerSession.handoff?.reason ? (
              <span className="companion-computer-live-reason ell">{liveComputerSession.handoff.reason}</span>
            ) : null}
          </div>
          <div className="companion-computer-live-acts">
            <button
              type="button"
              className="btn xs primary"
              onClick={() => api.openTab(computerKey(liveComputerSession.id), { dest: "companion", beside: true })}
            >
              <Icon name="inspect" cls="xs" />
              <span>{t("companion.computer.watch")}</span>
            </button>
            <button type="button" className="btn xs" onClick={() => void handleTakeOverComputer(liveComputerSession)}>
              <Icon name="hand" cls="xs" />
              <span>{t("computer.mode.takeOver")}</span>
            </button>
            <button
              type="button"
              className="btn xs danger ghost"
              aria-label={t("computer.mode.emergencyStop")}
              data-tip={t("computer.mode.emergencyStop")}
              onClick={() => void handleEmergencyStopComputer(liveComputerSession)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </section>
      ) : null}

      {activeMatter ? (
        <section className="companion-matter-banner" aria-label={activeMatter.title}>
          <CompanionWorkAvatar companion={companion} status={activeMatter.status} />
          <span className="companion-matter-banner-copy">
            <b className="ell">{activeMatter.title}</b>
            <span className="mono companion-matter-banner-slug">@{activeMatter.slug}</span>
          </span>
          <div className="companion-matter-banner-acts">
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => setView("matters", { companionId: companion.companionId, matterSlug: activeMatter.slug })}
            >
              <Icon name="goal" cls="xs" />
              <span>{t("companion.view.matters")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={handleClearMatter}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </section>
      ) : null}

      <SidebarCollapse open={searchOpen} className="companion-search-slot">
        <search className="companion-search-bar" aria-label={t("companion.search.label")}>
          <Icon name="search" cls="xs" />
          <input
            ref={searchInputRef}
            type="search"
            className="companion-search-input"
            value={searchQuery}
            placeholder={t("companion.search.placeholder")}
            aria-label={t("companion.search.label")}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearchBar();
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepSearch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {searchQuery.trim() ? (
            <span className={`companion-search-count num${searchMatches.length === 0 ? " is-empty" : ""}`}>
              {searchMatches.length > 0
                ? `${clampedSearchIdx + 1} / ${searchMatches.length}`
                : t("companion.search.noMatches")}
            </span>
          ) : null}
          <div className="companion-search-nav">
            <button
              type="button"
              className="ibtn sm"
              disabled={searchMatches.length === 0}
              aria-label={t("companion.search.prev")}
              data-tip={t("companion.search.prev")}
              onClick={() => stepSearch(-1)}
            >
              <Icon name="arrowUp" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              disabled={searchMatches.length === 0}
              aria-label={t("companion.search.next")}
              data-tip={t("companion.search.next")}
              onClick={() => stepSearch(1)}
            >
              <Icon name="arrowDown" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={closeSearchBar}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </search>
      </SidebarCollapse>

      <div className="companion-stream-host" data-talk-in-tab={talkInTab || undefined}>
        {!phoneTalkKey && !talkInTab && !isEmptyChat ? (
          <CompanionTalkCapsule
            companion={companion}
            turns={turns}
            phase={effectivePhase}
            hostState={hostState}
            pendingPermissions={permissions.length}
            quiet={summaryState.quiet}
            onSearch={openSearchBar}
          />
        ) : null}
        <CompanionStream
          hostId={companion.hostId}
          companion={companion}
          greeting={selectedConfig.config?.persona.greeting ?? null}
          tone={selectedConfig.config?.persona.tone ?? null}
          messages={visibleMessages}
          matterTitles={matterTitles}
          turns={turns}
          permissions={permissions}
          status={stream.status}
          error={stream.error}
          hasOlder={stream.hasOlder}
          hasNewer={stream.hasNewer}
          loadingOlder={stream.loadingOlder}
          loadingNewer={stream.loadingNewer}
          loadOlder={stream.loadOlder}
          loadNewer={stream.loadNewer}
          reload={stream.reload}
          scrollAnchorSeq={stream.scrollAnchorSeq}
          setScrollAnchorSeq={stream.setScrollAnchorSeq}
          activity={replyPhase ?? (activeTurnId ? "pending" : null)}
          replyTurnId={activeTurnId}
          mobileHeader={mobileHeader}
          outbox={stream.outbox}
          disconnectNoticeVisible={!deviceOffline && !stream.error && stream.disconnectNoticeVisible}
          voice={voice}
          onAnswerChoice={stream.answerChoice}
          onAnswerPermission={answerPermission}
          onRetryTurn={handleRetryTurn}
          onCheckTurn={handleCheckTurn}
          onWithdrawQueued={handleWithdrawQueued}
          onMarkRead={stream.markRead}
          onQuoteReply={handleQuote}
          onOpenProviders={handleOpenProviders}
          onOpenSettings={handleOpenCompanionSettings}
          onReconcileOutbox={stream.reconcileOutbox}
          onRetryOutbox={stream.retryOutbox}
          onDismissOutbox={stream.dismissOutbox}
          onUsePrompt={handleUsePrompt}
          afterThread={
            !storeBuild && plugin && !plugin.readOnly && !missingMatter ? (
              <PluginActivityCard
                workspaceId={plugin.ws.id}
                agentId={companion.companionId}
                writing={!!activeTurnId}
                followUp={(prompt) => {
                  const composer = restoreRef.current;
                  if (composer?.companionId === companion.companionId && composer.matterId === activeMatterId)
                    composer.appendPluginPrompt(prompt, plugin.ws);
                }}
              />
            ) : null
          }
          searchMatchIds={searchMatches}
          activeSearchMsgId={activeSearchMsgId}
          stageHandlesBackdrop
          onRegisterFollowOnSend={registerFollowOnSend}
        />
      </div>

      <CompanionComposer
        restoreRef={restoreRef}
        pluginWorkspace={pluginWorkspace}
        companion={composerIdentity ?? companion}
        companions={mentionTargets}
        matters={matters}
        activeMatter={activeMatter}
        config={selectedConfig.config}
        hostDefaults={selectedConfig.hostDefaults}
        runningTurnId={activeTurnId}
        observed={activeTurnId ? currentTurn?.runtimeModel : undefined}
        effortDelivery={activeTurnId ? currentTurn?.effortDelivery : undefined}
        pendingApprovals={permissions.length}
        isEmpty={isEmptyChat}
        onStop={activeTurnId ? handleStop : undefined}
        onConfigureExec={handleConfigureExec}
        onConfigurePermission={handleConfigurePermission}
        historyPrompts={historyPrompts}
        draft={isolated ? localDraft : undefined}
        setDraft={setDraft}
        flushDraft={stream.flushDraft}
        clearDraft={isolated ? clearLocalDraft : stream.clearDraft}
        voice={voice}
        disabled={isPaused || missingMatter}
        notices={
          isEmptyChat && !selectedConfig.config && !notices ? (
            <CompanionConfigNotice
              key={selectedConfig.pendingRequest}
              error={selectedConfig.error}
              retry={() => void selectedConfig.refresh()}
            />
          ) : (
            notices
          )
        }
        replyQuote={replyQuote}
        onClearReplyQuote={handleClearReplyQuote}
        onClearMatter={handleClearMatter}
        stageContexts={stageContexts}
        onRegisterDropIngest={registerDropIngest}
        onSend={handleSend}
      />

      {stageDragging ? (
        <div className="companion-stage-drop-overlay" aria-hidden="true">
          <div className="companion-stage-drop-card">
            <span className="companion-stage-drop-ic">
              <Icon name="file" cls="md" />
            </span>
            <b>{t("companion.drop.title", { name: companion.name })}</b>
            <span>{t("companion.drop.subtitle")}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
