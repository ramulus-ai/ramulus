// Companion right sidebar (`DestDef.right`): Companion Overview, Workbench-style Projects / Worktrees,
// capability summary, and Files (reused Workbench `FilesPanel`).

import { companionCopyItems } from "../model/entity-copy.ts";
import { resolveLocalWorkspaceFilePath } from "../model/file-reveal.ts";
import { useCompanionModelPreferences } from "../model/host-composer-memory.ts";
import { RevealFileButton } from "../workbench/rich/FileActions.tsx";
import "./companion-dest-styles.ts";
import { resolveCompanionPalette } from "@ramulus/companion";
import {
  type CompanionArtifact,
  type CompanionMatter,
  type CompanionPublicMessage,
  type CompanionSummary,
  type CompanionTurn,
  type CompanionWorkerSession,
  companionExecutorSettings,
  companionFsWorkspaceId,
  companionPreviewText,
  defaultCompanionExecutor,
  type FileEntry,
} from "@ramulus/core";
import {
  Component,
  type CSSProperties,
  type ErrorInfo,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { scheduleKey } from "../destinations/plan-time.ts";
import { useEnsureDeferredSnapshot, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, InlineFileIcon } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { keyType } from "../shell/api.ts";
import { type Seats, useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels, usePanelVisible, useSelectionReveal } from "../ui/KeepAlivePanels.tsx";
import { LoadMoreButton } from "../ui/LoadMoreButton.tsx";
import { ServiceBrandSvg } from "../ui/ServiceBrandIcon.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { InspectorLoading } from "../workbench/InspectorLoading.tsx";
import { fileKey, graphKey, wsAndRest } from "../workbench/keys.ts";
import { resolveModel } from "../workbench/model/composer.ts";
import { effortSummary } from "../workbench/model/picker-labels.ts";
import { FilesPanel } from "../workbench/Right.tsx";
import { formatImageBytes } from "../workbench/rich/image-format.ts";
import { resolveDownloadFilename, saveMediaFile } from "../workbench/rich/media-actions.ts";
import {
  CompanionArtifactPreviewModal,
  classifyCompanionArtifactPreview,
  companionArtifactIcon,
} from "./CompanionArtifactPreviewModal.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionDelegationCard, delegationTone } from "./CompanionDelegationCard.tsx";
import { openCompanionDelegationWizard } from "./CompanionDelegationWizard.tsx";
import { CompanionStatusLabel, useCompanionStatus } from "./CompanionList.tsx";
import { newMatterFromPanel } from "./CompanionMatterDialog.tsx";
import { PanelRow, WorkSubtitle } from "./CompanionPanelRow.tsx";
import { CompanionPermissionCard } from "./CompanionPermissionCard.tsx";
import { CompanionSkillList } from "./CompanionSkillList.tsx";
import { CompanionTabButton } from "./CompanionTabButton.tsx";
import { openCompanionTriggerWizard } from "./CompanionTriggerWizard.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { WorkerActionsButton } from "./CompanionWorkerCard.tsx";
import { useWorkerWorkspaces, WorkerWorkspaceLink, workerDestination } from "./CompanionWorkerWorkspace.tsx";
import { CompanionWorkspacesPane } from "./CompanionWorkspacesPane.tsx";
import { attachRefToCompanionComposer } from "./companion-composer-refs.ts";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { companionTurnTimestamp, companionWorkItems, recentCompanionTurns } from "./companion-panel-model.ts";
import { sameCompanionRef } from "./companion-ref.ts";
import { formatShortDuration, isBackgroundTurnActive, turnStatusKey, workerDisplayStatus } from "./display-status.ts";
import {
  companionMatterDropKey,
  companionStudioKey,
  companionTabKeyForView,
  companionTurnKey,
  openCompanionSkillMarket,
  openCompanionViewTab,
} from "./keys.ts";
import { useMatterStatus } from "./matter-status.ts";
import { reminderSourceLabel, reminderState } from "./reminder-status.ts";
import {
  companionWorkError,
  toCompanionRef,
  useCompanionActions,
  useCompanionArtifacts,
  useCompanionDelegations,
  useCompanionMatters,
  useCompanionMemory,
  useCompanionPendingQuestions,
  useCompanionPermissions,
  useCompanionSlice,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTriggers,
  useCompanionTurns,
  useCompanionWorkers,
  useCompanionWorkFeedback,
  usePatReaction,
  useSelectedCompanionConfig,
} from "./use-companion.ts";
import { useCompanionComposio } from "./use-companion-composio.ts";
import { useCompanionSkills } from "./use-companion-skills.ts";

function useActiveCompanion(): CompanionSummary | null {
  const { selectedCompanion, primaryCompanion } = useCompanionsDirectory();
  return selectedCompanion ?? primaryCompanion;
}

/** Per-tab error boundary: switching tabs or retrying recovers cleanly inside the right sidebar. */
class PanelErrorBoundary extends Component<
  { title: string; retryLabel: string; children: ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Contained within the right sidebar; user can retry or switch tabs.
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="companion-activity">
          <div className="companion-activity-body">
            <div className="notice err" role="alert">
              <span>{this.props.title}</span>
              <button type="button" className="btn xs ghost" onClick={() => this.setState({ error: null })}>
                {this.props.retryLabel}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const COMPANION_RIGHT_TAB_ORDER = ["overview", "memory", "workspaces", "work", "files", "capabilities"] as const;
const COMPANION_FILES_SUBTAB_ORDER = ["files", "artifacts"] as const;

export const CompanionPanel = memo(function CompanionPanel({
  tab,
  activeKey,
  seat = "dock",
  visible = true,
}: {
  tab: string;
  activeKey?: string | null;
  seat?: Seats["right"];
  visible?: boolean;
}) {
  const t = useT();
  const companion = useActiveCompanion();
  const api = useShell();
  const stored = useUi((s) => s.rtab.companion);
  const backToOverview = () => api.setRtab("overview");
  const panelRef = useRef<HTMLDivElement>(null);
  useSelectionReveal(panelRef, visible ? companion?.companionId : null);

  if (!companion) {
    return (
      <EmptyState
        surface="rail"
        scene="companion"
        title={t("companion.empty.rightTitle")}
        body={t("companion.empty.rightBody")}
      />
    );
  }

  const wsId = companionFsWorkspaceId(companion.companionId);
  const activeFilePath =
    activeKey && keyType(activeKey) === "file" && wsAndRest(activeKey).ws === wsId ? wsAndRest(activeKey).rest : null;
  // Memory is a drill-in under Overview. Preserve the legacy Computer shortcut.
  const page = tab === "overview" && stored === "memory" ? "memory" : tab;
  const activeTab =
    page === "overview" && stored === "computer"
      ? "capabilities"
      : (COMPANION_RIGHT_TAB_ORDER.find((key) => key === page) ?? "overview");

  return (
    <div ref={panelRef} className="rb-wb companion-panel">
      <KeepAlivePanels
        activeKey={activeTab}
        order={COMPANION_RIGHT_TAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        panelClassName="rb-pane"
        entries={[
          {
            key: "overview",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:overview`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionActivity key={companion.companionId} companion={companion} />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "workspaces",
            className: "companion-files-pane",
            render: (panelVisible) => (
              <PanelErrorBoundary
                key={`${companion.companionId}:workspaces`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionWorkspacesPane
                  key={companion.companionId}
                  companion={companion}
                  activeKey={activeKey}
                  overlay={seat !== "dock"}
                  visible={panelVisible}
                />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "work",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:work`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionWorkPane key={companion.companionId} companion={companion} />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "capabilities",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:capabilities`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionCapabilityPane
                  key={JSON.stringify([companion.hostId, companion.dataEpoch, companion.companionId])}
                  companion={companion}
                />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "memory",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:memory`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <PageBar title={t("companion.panel.memoryTriggers")} onBack={backToOverview} />
                <CompanionMemoryTriggersPane key={companion.companionId} companion={companion} />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "files",
            className: "companion-files-pane",
            render: (panelVisible) => (
              <PanelErrorBoundary
                key={`${companion.companionId}:files`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionFilesView
                  key={companion.companionId}
                  companion={companion}
                  wsId={wsId}
                  activeFilePath={activeFilePath}
                  overlay={seat !== "dock"}
                  visible={panelVisible}
                />
              </PanelErrorBoundary>
            ),
          },
        ]}
      />
    </div>
  );
});

// ── Shared right-sidebar primitives ───────────────────────────────────────────

function WorkerPanelRow({
  companion,
  worker,
  workspaces,
  actions,
  rowRef,
  variant = "work",
}: {
  companion: CompanionSummary;
  worker: CompanionWorkerSession;
  workspaces: ReturnType<typeof useWorkerWorkspaces>;
  actions?: ReactNode;
  rowRef?: React.Ref<HTMLDivElement>;
  variant?: "work" | "active" | "recent";
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const tier = useFormTier();
  const overlay = tier === "mobile" || tier === "medium-sheet";
  const status = workerDisplayStatus(worker);
  const recent = variant === "recent";
  const label = t(
    recent && status === "idle" ? "companion.turn.status.completed" : `companion.worker.status.${status}`,
  );
  const { tabKey, open } = workerDestination(api, worker, overlay);
  return (
    <PanelRow
      rowRef={rowRef}
      icon={<CompanionWorkAvatar companion={companion} status={status} showMark={recent} />}
      title={worker.title}
      subtitle={
        recent ? (
          [formatShortWhen(worker.updatedAt, locale), label].join(" · ")
        ) : variant === "active" ? (
          worker.workspaceRef ? undefined : (
            worker.latestProgress
          )
        ) : (
          <WorkSubtitle icon="clock" label={t("companion.worker.title")}>
            {label}
            {!worker.workspaceRef && worker.latestProgress ? ` · ${worker.latestProgress}` : null}
          </WorkSubtitle>
        )
      }
      related={
        worker.workspaceRef ? (
          <WorkerWorkspaceLink
            companionId={companion.companionId}
            reference={worker.workspaceRef}
            workspaces={workspaces}
          />
        ) : null
      }
      tooltip={(recent && worker.reportSummary) || worker.latestProgress || worker.title}
      meta={variant === "active" ? label : undefined}
      tabKey={tabKey}
      onClick={tabKey || variant !== "work" ? open : undefined}
      actions={actions}
    />
  );
}

function PageBar({ title, onBack, children }: { title: string; onBack: () => void; children?: ReactNode }) {
  const t = useT();
  return (
    <div className="companion-page-bar">
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("companion.panel.back")}
        data-tip={t("companion.panel.back")}
        onClick={onBack}
      >
        <Icon name="left" cls="sm" />
      </button>
      <b className="ell">{title}</b>
      {children}
    </div>
  );
}

function formatShortWhen(ts: number, locale: string): string {
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return d.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

function useCompanionEffectiveRuntimeLabel(companion: CompanionSummary, turn: CompanionTurn | null): string {
  const t = useT();
  const api = useShell();
  const { config, hostDefaults } = useSelectedCompanionConfig(companion.companionId);
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === companion.hostId));
  const rawExecutors = useHostTree((s) => s.executors);
  const executors = useMemo(
    () => (source && api.host.directory ? api.host.directory.executors(source.key) : rawExecutors),
    [api.host.directory, rawExecutors, source],
  );
  const { preferences } = useCompanionModelPreferences(companion.hostId);
  return useMemo(() => {
    const effective = companionExecutorSettings(hostDefaults, config, "main", { executors, preferences });
    const exec = effective.executor
      ? findExecutorByRawKey(executors, effective.executor)
      : defaultCompanionExecutor(executors);
    const model = resolveModel(exec, effective.model, effective.effort);
    const execLabel = exec?.name ?? effective.executor ?? "";
    const modelOpt = exec?.readiness.models.find((m) => m.id === model.modelId);
    const modelLabel =
      turn?.runtimeModel || turn?.effortDelivery
        ? [
            turn.runtimeModel?.model ?? turn.model ?? t("model.defaultBadge"),
            effortSummary(t, null, turn.effortDelivery, turn.runtimeModel).text,
          ]
            .filter(Boolean)
            .join(" · ")
        : effective.model
          ? t("model.nextTurn", { name: modelOpt?.label ?? effective.model })
          : t("model.defaultBadge");
    return [execLabel, modelLabel].filter(Boolean).join(" · ");
  }, [config, executors, hostDefaults, preferences, t, turn?.runtimeModel, turn?.model, turn?.effortDelivery]);
}

// ── Activity (Companion Overview) ─────────────────────────────────────────────

type ActivityRoute =
  | { kind: "overview" }
  | { kind: "history" }
  | { kind: "question"; messageId: string }
  | { kind: "delegation"; delegationId: string }
  | { kind: "matter"; matterId: string };

function CompanionActivity({ companion }: { companion: CompanionSummary }) {
  const t = useT();
  const { overlays } = useShell();
  const { peekRun, setView, openMatter, openFile } = useCompanionActions();
  const [route, setRoute] = useState<ActivityRoute>({ kind: "overview" });
  const { questions, answerChoice } = useCompanionPendingQuestions(companion.companionId);
  const turnState = useCompanionTurns(companion.companionId, 40);
  const delegationState = useCompanionDelegations(companion.companionId);
  const { turns } = turnState;
  const self = toCompanionRef(companion);
  const delegations = delegationState.delegations.filter(
    (d) => sameCompanionRef(d.fromCompanion, self) || sameCompanionRef(d.toCompanion, self),
  );
  const matterState = useCompanionMatters(companion.companionId, { visible: true });
  const { matters, resolveMatter } = matterState;
  const recentTurns = useMemo(() => recentCompanionTurns(turns), [turns]);

  let detail: ReactNode = null;
  if (route.kind === "history") {
    detail = (
      <div className="companion-page">
        <PageBar title={t("companion.panel.history")} onBack={() => setRoute({ kind: "overview" })}>
          <span className="companion-page-window">{t("companion.panel.recent7Days")}</span>
          <span className="companion-page-count num">{recentTurns.length}</span>
        </PageBar>
        <div className="companion-page-body companion-rows-list companion-turn-list">
          {recentTurns.length === 0 ? (
            <p className="companion-quiet-note">
              {turns.length === 0 ? t("companion.panel.noTurnsYet") : t("companion.panel.noRecentTurns")}
            </p>
          ) : (
            recentTurns.map((turn) => (
              <TurnRow
                key={turn.turnId}
                companionId={companion.companionId}
                turn={turn}
                onOpen={() => peekRun(turn.turnId, companion.companionId)}
              />
            ))
          )}
        </div>
      </div>
    );
  } else if (route.kind === "question") {
    const msg = questions.find((m) => m.messageId === route.messageId) ?? null;
    detail = (
      <QuestionDetailPane
        companionId={companion.companionId}
        companionWorkspacePath={companion.workspacePath}
        msg={msg}
        onBack={() => setRoute({ kind: "overview" })}
        onAnswer={async (messageId, choiceId) => {
          await answerChoice(messageId, choiceId);
          setRoute({ kind: "overview" });
        }}
        onOpenFile={(path, line, opts) =>
          openFile(path, {
            companionId: companion.companionId,
            ...(line !== undefined ? { line } : {}),
            ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
            ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
          })
        }
        onOpenInTalk={() => {
          setView("talk", { companionId: companion.companionId });
          setRoute({ kind: "overview" });
        }}
      />
    );
  } else if (route.kind === "delegation") {
    const del = delegations.find((d) => d.delegationId === route.delegationId) ?? null;
    detail = (
      <div className="companion-page">
        <PageBar title={t("companion.inspector.delegations")} onBack={() => setRoute({ kind: "overview" })} />
        <div className="companion-page-body companion-detail-pane">
          {del ? (
            <CompanionDelegationCard
              delegation={del}
              currentCompanionId={companion.companionId}
              currentHostId={companion.hostId}
              targets={delegationState.targets}
              variant="panel"
              onReply={delegationState.replyDelegation}
              onCancel={delegationState.cancelDelegation}
              onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
            />
          ) : (
            <p className="companion-quiet-note">{t("companion.delegate.unavailable")}</p>
          )}
        </div>
      </div>
    );
  } else if (route.kind === "matter") {
    const matter = matters.find((m) => m.matterId === route.matterId) ?? null;
    detail = (
      <MatterDetailPane
        matter={matter}
        onBack={() => setRoute({ kind: "overview" })}
        onFocusInTalk={(m) => {
          openMatter(m.slug, companion.companionId);
          setView("talk", { companionId: companion.companionId });
        }}
        onOpenFull={(m) => {
          setView("matters", { companionId: companion.companionId, matterSlug: m.slug });
        }}
        onOpenDoc={(m) => {
          if (m.fileRelPath) openFile(m.fileRelPath, { companionId: companion.companionId });
        }}
        onResolve={async (m) => {
          const error = companionWorkError(t, await resolveMatter(m.matterId));
          if (!error) {
            setRoute({ kind: "overview" });
            overlays.toast(t("companion.matter.status.resolved"), { kind: "ok" });
          }
          return error;
        }}
      />
    );
  }

  // Keep the reader's place in Overview, but release the detail (including
  // any reply editor) as soon as they navigate back.
  return (
    <KeepAlivePanels
      activeKey={route.kind === "overview" ? "summary" : "detail"}
      order={["summary", "detail"]}
      className="rb-pane-stack"
      panelClassName="rb-pane"
      entries={[
        {
          key: "summary",
          render: () => (
            <ActivityOverview
              companion={companion}
              turnState={turnState}
              delegationState={{ ...delegationState, delegations }}
              onOpenDelegation={(delegationId) => setRoute({ kind: "delegation", delegationId })}
              matterState={matterState}
              onOpenMatter={(matterId) => setRoute({ kind: "matter", matterId })}
              questions={questions}
              onOpenHistory={() => setRoute({ kind: "history" })}
              onOpenQuestion={(messageId) => setRoute({ kind: "question", messageId })}
            />
          ),
        },
        { key: "detail", render: () => detail },
      ]}
    />
  );
}

function CompanionHeroCard({
  companion,
  turns,
  needsAttention,
  hostName,
  showHost,
  runtimeLabel,
}: {
  companion: CompanionSummary;
  hostName: string;
  showHost: boolean;
  runtimeLabel: string;
  turns: readonly CompanionTurn[];
  needsAttention: boolean;
}) {
  const api = useShell();
  const t = useT();
  const status = useCompanionStatus(companion);
  const summary = useCompanionSummary(toCompanionRef(companion));
  const { setView, openStudio, deleteCompanion } = useCompanionActions();
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(
    summary.species.id,
    summary.locale,
    companion.appearance.customAvatar?.patLines,
  );
  const heroPose = useLiveCompanionPose(
    companion.companionId,
    needsAttention && status.pose !== "sleeping" && status.pose !== "failed" ? "waiting" : status.pose,
    turns,
  );
  const meta =
    [runtimeLabel, showHost ? hostName : ""].filter(Boolean).join(" · ") || hostName || t("companion.panel.idle");
  const palette = resolveCompanionPalette(companion.appearance);
  const hidden = useTabHidden();
  const shortcuts = useRef<HTMLSpanElement>(null);
  const tools = [
    {
      tabKey: companionStudioKey(companion.companionId),
      label: t("companion.studio.title"),
      icon: "palette",
      run: () => openStudio(companion.companionId),
    },
    {
      tabKey: companionTabKeyForView(companion.companionId, "settings"),
      label: t("companion.settings"),
      icon: "sliders",
      run: () => setView("settings", { companionId: companion.companionId }),
    },
  ] as const;
  const closeMenu = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (hidden) return;
    // The inspector stays mounted when a resize closes the dock.
    return () => closeMenu.current?.();
  }, [hidden]);

  const openMenu = (anchor: HTMLElement) => {
    // The inspector container query owns the breakpoint, including in split views.
    const collapsed = shortcuts.current && getComputedStyle(shortcuts.current).display === "none";
    closeMenu.current = api.overlays.menu(
      anchor,
      [
        ...(collapsed ? [...tools, { sep: true }] : []),
        ...companionCopyItems(api, companion),
        { sep: true },
        {
          label: t("common.delete"),
          icon: "trash",
          danger: true,
          run: () => void deleteCompanion(companion.companionId),
        },
      ],
      { align: "end", toggle: true, dismissOnAnchorScroll: true },
    );
  };

  return (
    <section className="companion-hero-card is-compact" aria-label={companion.name}>
      <div className="companion-hero-top">
        <button
          type="button"
          className="companion-hero-face is-compact"
          style={{ "--companion-tint": palette.coat } as CSSProperties}
          aria-label={`${companion.name} · ${t("companion.pat")}`}
          data-tip={t("companion.pat")}
          {...pressHandlers}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            pat();
          }}
        >
          <CompanionAvatar
            companionId={companion.companionId}
            appearance={companion.appearance}
            followWork
            state={heroPose}
            size={44}
            patted={patted}
            patTier={patTier}
            squished={squished}
            motion="hero"
          />
        </button>

        <div className="companion-hero-name-row">
          <b className="ell" title={companion.name}>
            {companion.name}
          </b>
          <CompanionStatusLabel status={status} className="companion-hero-status" />
        </div>

        <div className="companion-hero-compact-acts">
          <span className="companion-hero-shortcuts" ref={shortcuts}>
            {tools.map(({ tabKey, label, icon, run }) => (
              <CompanionTabButton
                key={tabKey}
                tabKey={tabKey}
                dragTitle={label}
                className="ibtn sm"
                aria-label={label}
                data-tip={label}
                onClick={run}
              >
                <Icon name={icon} cls="xs" />
              </CompanionTabButton>
            ))}
          </span>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            data-tip={t("common.more")}
            onClick={(event) => openMenu(event.currentTarget)}
          >
            <Icon name="more" cls="xs" />
          </button>
        </div>
        <span className="companion-hero-sub" title={meta}>
          {meta}
        </span>
      </div>

      <SidebarCollapse open={!!bubble} className="companion-hero-reaction">
        <div className="companion-pat-bubble is-hero" role="status" aria-live="polite">
          {bubble}
        </div>
      </SidebarCollapse>
    </section>
  );
}

function ReadFailure({ message, retry }: { message: string; retry: () => void }) {
  const t = useT();
  return (
    <div className="notice err" role="alert">
      <span>{message}</span>
      <button type="button" className="btn xs" onClick={retry}>
        {t("common.retry")}
      </button>
    </div>
  );
}

function WorkReadFailures({
  matters,
  workers,
  delegations,
}: {
  matters: ReturnType<typeof useCompanionMatters>;
  workers: ReturnType<typeof useCompanionWorkers>;
  delegations: ReturnType<typeof useCompanionDelegations>;
}) {
  const t = useT();
  return (
    <>
      {matters.error ? <ReadFailure message={t("companion.matters.loadFailed")} retry={matters.refresh} /> : null}
      {delegations.error ? (
        <ReadFailure
          message={`${t("companion.inspector.delegations")} · ${delegations.error}`}
          retry={delegations.refresh}
        />
      ) : null}
      {workers.error ? (
        <ReadFailure message={`${t("companion.worker.title")} · ${workers.error}`} retry={workers.refresh} />
      ) : null}
    </>
  );
}

function OverviewWorkSection({
  title,
  count,
  onOpen,
  children,
}: {
  title: string;
  count: number;
  onOpen: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  if (!count) return null;
  return (
    <section className="companion-panel-card companion-work-preview" aria-label={title}>
      <button type="button" className="companion-panel-card-head companion-panel-card-link" onClick={onOpen}>
        <span className="companion-panel-card-title">
          {title}
          <span className="companion-sec-count num">{count.toLocaleString(locale)}</span>
        </span>
        <span className="companion-panel-card-head-side">
          {t("companion.panel.work")}
          <Icon name="chev" cls="xs" />
        </span>
      </button>
      <div className="companion-sec-body">{children}</div>
    </section>
  );
}

// Private executions already have a named worker row. Keep their traces in full history.
function showTurnInOverview(turn: CompanionTurn) {
  return turn.silenceReason !== "worker_private_execution";
}

function ActivityOverview({
  companion,
  turnState,
  delegationState,
  matterState,
  onOpenMatter,
  onOpenDelegation,
  questions,
  onOpenHistory,
  onOpenQuestion,
}: {
  companion: CompanionSummary;
  turnState: ReturnType<typeof useCompanionTurns>;
  delegationState: ReturnType<typeof useCompanionDelegations>;
  matterState: ReturnType<typeof useCompanionMatters>;
  onOpenMatter: (matterId: string) => void;
  onOpenDelegation: (delegationId: string) => void;
  questions: readonly CompanionPublicMessage[];
  onOpenHistory: () => void;
  onOpenQuestion: (messageId: string) => void;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { openPanel, peekRun, openFile } = useCompanionActions();
  const { hostGroups } = useCompanionsDirectory();
  const { turns, activeTurn, cancelTurn } = turnState;
  const workerState = useCompanionWorkers(companion.companionId);
  const { workers, activeWorkers: liveWorkers, stopWorker } = workerState;
  const workerWorkspaces = useWorkerWorkspaces(companion);
  const reportFailure = useCompanionWorkFeedback();
  const { delegations, targets, replyDelegation, cancelDelegation } = delegationState;
  const { permissions, answerPermission } = useCompanionPermissions(companion.companionId);
  const runtimeLabel = useCompanionEffectiveRuntimeLabel(companion, activeTurn ?? null);

  const hostName = hostGroups.find((g) => g.hostId === companion.hostId)?.hostName ?? "";
  const showHost = hostGroups.length > 1;

  const pastWorkers = useMemo(
    () => workers.filter((w) => w.status === "idle" || w.status === "failed").sort((a, b) => b.updatedAt - a.updatedAt),
    [workers],
  );
  const waiting = delegations.filter((d) => d.status === "needs_input");
  const liveDelegations = delegations.filter((d) => delegationTone(d.status) === "working");
  const pastDelegations = delegations
    .filter((d) => d.status !== "needs_input" && delegationTone(d.status) !== "working")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const background = turns.filter((turn) => showTurnInOverview(turn) && isBackgroundTurnActive(turn));
  const recentTurns = useMemo(() => recentCompanionTurns(turns), [turns]);
  const historyPreview = recentTurns.filter(
    (turn) => showTurnInOverview(turn) && turn !== activeTurn && !isBackgroundTurnActive(turn),
  );

  const blocked = matterState.matters.filter((m) => m.status === "blocked");
  const needsCount = permissions.length + questions.length + waiting.length + blocked.length;
  const progressCount = (activeTurn ? 1 : 0) + background.length + liveWorkers.length + liveDelegations.length;
  const hasWork = needsCount + progressCount + pastWorkers.length + pastDelegations.length > 0;
  const waitingForWork =
    !hasWork && [matterState, workerState, delegationState].some((state) => !state.hasData && !state.error);

  const openGraph = (coordinationId: string | null) => {
    if (coordinationId) api.openTab(graphKey(coordinationId), { dest: "companion", beside: true });
  };

  return (
    <div className="companion-activity">
      <div className="companion-activity-body" data-companion-space={companion.companionId}>
        <CompanionHeroCard
          turns={turns}
          needsAttention={needsCount > 0}
          companion={companion}
          hostName={hostName}
          showHost={showHost}
          runtimeLabel={runtimeLabel}
        />

        <div className="companion-overview-links">
          <PanelRow
            icon="sparkles"
            title={t("companion.panel.memoryTriggers")}
            tabKey={companionTabKeyForView(companion.companionId, "workspace")}
            meta={<Icon name="chev" cls="xs" />}
            onClick={() => openPanel("memory")}
          />
          <PanelRow
            icon="link"
            title={t("companion.panel.capabilities")}
            tabKey={companionTabKeyForView(companion.companionId, "capabilities")}
            meta={<Icon name="chev" cls="xs" />}
            onClick={() => openPanel("capabilities")}
          />
        </div>
        {needsCount > 0 ? (
          <section className="companion-panel-card is-attention" aria-label={t("companion.panel.needsYou")}>
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <span>{t("companion.panel.needsYouSummary", { n: needsCount })}</span>
              </span>
            </div>
            <div className="companion-sec-body">
              {permissions.map((perm) => (
                <CompanionPermissionCard
                  key={`${perm.turnId}:${perm.requestId}`}
                  permission={perm}
                  compact
                  onAnswer={answerPermission}
                />
              ))}
              {questions.map((msg) => {
                const title = companionPreviewText(msg.text);
                return (
                  <PanelRow
                    key={msg.messageId}
                    icon="shield"
                    iconTone="attention"
                    title={title}
                    onClick={() => onOpenQuestion(msg.messageId)}
                    actions={
                      <button
                        type="button"
                        className="btn xs primary"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenQuestion(msg.messageId);
                        }}
                      >
                        {t("companion.panel.handle")}
                      </button>
                    }
                  />
                );
              })}
              {blocked.map((matter) => (
                <PanelRow
                  key={matter.matterId}
                  tabKey={companionMatterDropKey(companion.companionId, matter.slug)}
                  icon={<CompanionWorkAvatar companion={companion} status="blocked" />}
                  title={matter.title}
                  meta={t("companion.matter.status.blocked")}
                  onClick={() => onOpenMatter(matter.matterId)}
                />
              ))}
              {waiting.map((del) => (
                <CompanionDelegationCard
                  key={del.delegationId}
                  delegation={del}
                  currentCompanionId={companion.companionId}
                  currentHostId={companion.hostId}
                  targets={targets}
                  variant="panel"
                  onReply={replyDelegation}
                  onCancel={cancelDelegation}
                  onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                />
              ))}
            </div>
          </section>
        ) : null}

        {progressCount > 0 ? (
          <section className="companion-panel-card is-working" aria-label={t("companion.panel.inProgress")}>
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <span>{t("companion.panel.inProgress")}</span>
              </span>
              <span className="companion-sec-count num">{progressCount}</span>
            </div>
            <div className="companion-sec-body">
              {activeTurn ? (
                <PanelRow
                  icon="bolt"
                  iconTone="working"
                  spinning
                  tabKey={companionTurnKey(companion.companionId, activeTurn.turnId)}
                  title={activeTurn.inputPreview || t(`companion.trigger.channel.${activeTurn.sourceKind}`)}
                  meta={t(turnStatusKey(activeTurn.status))}
                  onClick={() => peekRun(activeTurn.turnId, companion.companionId)}
                  actions={
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.turn.cancel")}
                      data-tip={t("companion.turn.cancel")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void cancelTurn(activeTurn.turnId);
                      }}
                    >
                      <Icon name="stop" cls="xs" />
                    </button>
                  }
                />
              ) : null}
              {background.map((turn) => (
                <TurnRow
                  key={turn.turnId}
                  companionId={companion.companionId}
                  turn={turn}
                  onOpen={() => peekRun(turn.turnId, companion.companionId)}
                />
              ))}
              {liveWorkers.map((w) => (
                <WorkerPanelRow
                  key={w.workerId}
                  companion={companion}
                  worker={w}
                  workspaces={workerWorkspaces}
                  variant="active"
                  actions={
                    <>
                      {w.coordinationId ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("companion.matter.openGraph")}
                          data-tip={t("companion.matter.openGraph")}
                          onClick={(e) => {
                            e.stopPropagation();
                            openGraph(w.coordinationId);
                          }}
                        >
                          <Icon name="diagram" cls="xs" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("companion.worker.stop")}
                        data-tip={t("companion.worker.stop")}
                        onClick={(e) => {
                          e.stopPropagation();
                          void stopWorker(w.workerId).then(reportFailure);
                        }}
                      >
                        <Icon name="stop" cls="xs" />
                      </button>
                    </>
                  }
                />
              ))}
              {liveDelegations.map((d) => (
                <CompanionDelegationCard
                  key={d.delegationId}
                  delegation={d}
                  currentCompanionId={companion.companionId}
                  currentHostId={companion.hostId}
                  targets={targets}
                  variant="panel"
                  onReply={replyDelegation}
                  onCancel={cancelDelegation}
                  onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                />
              ))}
            </div>
          </section>
        ) : null}

        <WorkReadFailures matters={matterState} workers={workerState} delegations={delegationState} />
        <OverviewWorkSection
          title={t("companion.inspector.recentWorkers")}
          count={pastWorkers.length}
          onOpen={() => openPanel("work")}
        >
          {pastWorkers.slice(0, 3).map((worker) => (
            <WorkerPanelRow
              key={worker.workerId}
              companion={companion}
              worker={worker}
              workspaces={workerWorkspaces}
              variant="recent"
            />
          ))}
        </OverviewWorkSection>
        <OverviewWorkSection
          title={t("companion.inspector.delegations")}
          count={pastDelegations.length}
          onOpen={() => openPanel("work")}
        >
          {pastDelegations.slice(0, 3).map((del) => {
            const tone = delegationTone(del.status);
            const direction = sameCompanionRef(del.fromCompanion, toCompanionRef(companion))
              ? t("companion.panel.outboundDelegations")
              : t("companion.panel.inboundDelegations");
            return (
              <PanelRow
                key={del.delegationId}
                icon={tone === "ok" ? "check" : tone === "error" ? "info" : "x"}
                iconTone={tone}
                title={del.title}
                subtitle={[direction, t(`companion.delegate.status.${del.status}`)].join(" · ")}
                meta={formatShortWhen(del.updatedAt, locale)}
                onClick={() => onOpenDelegation(del.delegationId)}
              />
            );
          })}
        </OverviewWorkSection>

        <section className="companion-panel-card companion-turns-card" aria-label={t("companion.panel.history")}>
          {turnState.error ? <ReadFailure message={turnState.error} retry={() => void turnState.refresh()} /> : null}
          {recentTurns.length === 0 ? (
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">{t("companion.panel.history")}</span>
              {turnState.loading || (waitingForWork && !turnState.error) ? (
                <SurfacePending variant="inline" />
              ) : !turnState.error ? (
                <span>{turns.length === 0 ? t("companion.panel.noTurnsYet") : t("companion.panel.noRecentTurns")}</span>
              ) : null}
            </div>
          ) : (
            <>
              <button
                type="button"
                className="companion-panel-card-head companion-panel-card-link"
                onClick={onOpenHistory}
              >
                <span className="companion-panel-card-title">
                  {t("companion.panel.history")}
                  <span className="companion-sec-count num">{recentTurns.length.toLocaleString(locale)}</span>
                </span>
                <span className="companion-panel-card-head-side">
                  {t("companion.panel.recent7Days")}
                  <Icon name="chev" cls="xs" />
                </span>
              </button>
              <div className="companion-sec-body companion-turn-list">
                {historyPreview.slice(0, 3).map((turn) => (
                  <TurnRow
                    key={turn.turnId}
                    companionId={companion.companionId}
                    turn={turn}
                    onOpen={() => peekRun(turn.turnId, companion.companionId)}
                  />
                ))}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

// ── In-panel Detail Panes ─────────────────────────────────────────────────────

function QuestionDetailPane({
  companionId,
  companionWorkspacePath,
  msg,
  onBack,
  onAnswer,
  onOpenFile,
  onOpenInTalk,
}: {
  companionId: string;
  companionWorkspacePath?: string | null | undefined;
  msg: CompanionPublicMessage | null;
  onBack: () => void;
  onAnswer: (messageId: string, choiceId: string) => Promise<unknown>;
  onOpenFile?: (
    path: string,
    line?: number,
    opts?: { endLine?: number | undefined; workspaceId?: string | undefined },
  ) => void;
  onOpenInTalk: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <div className="companion-page">
      <PageBar title={t("companion.panel.needsYou")} onBack={onBack} />
      <div className="companion-page-body companion-detail-pane">
        {!msg ? (
          <p className="companion-quiet-note">{t("companion.panel.allClear")}</p>
        ) : (
          <>
            <div className="companion-detail-prose prose-a">
              <Markdown
                text={msg.text}
                companionId={companionId}
                workspaceId={companionFsWorkspaceId(companionId)}
                workspacePath={companionWorkspacePath}
                onOpenFile={onOpenFile}
              />
            </div>
            <div className="companion-detail-actions">
              {msg.choices.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  className="btn sm"
                  disabled={busy !== null || choice.chosen}
                  aria-busy={busy === choice.id || undefined}
                  onClick={() => {
                    setBusy(choice.id);
                    void onAnswer(msg.messageId, choice.id).finally(() => setBusy(null));
                  }}
                >
                  {busy === choice.id ? <span className="spin" /> : null}
                  <span>{choice.label}</span>
                </button>
              ))}
            </div>
            <button type="button" className="link-btn companion-detail-link" onClick={onOpenInTalk}>
              {t("companion.panel.openInTalk")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function MatterDetailPane({
  matter,
  onBack,
  onFocusInTalk,
  onOpenFull,
  onOpenDoc,
  onResolve,
}: {
  matter: CompanionMatter | null;
  onBack: () => void;
  onFocusInTalk: (m: CompanionMatter) => void;
  onOpenFull: (m: CompanionMatter) => void;
  onOpenDoc: (m: CompanionMatter) => void;
  onResolve: (m: CompanionMatter) => Promise<string | null>;
}) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="companion-page">
      <PageBar title={matter?.title ?? t("companion.panel.matters")} onBack={onBack} />
      <div className="companion-page-body companion-detail-pane">
        {!matter ? (
          <p className="companion-quiet-note">{t("companion.panel.allClear")}</p>
        ) : (
          <>
            <div className="companion-detail-meta">
              <span className="pill" title={`@${matter.slug}`}>
                {t(`companion.matter.status.${matter.status}`)}
              </span>
            </div>
            <div className="companion-detail-actions">
              <button type="button" className="btn sm primary" onClick={() => onFocusInTalk(matter)}>
                <Icon name="comment" cls="xs" />
                <span>{t("companion.panel.focusInTalk")}</span>
              </button>
              {matter.fileRelPath ? (
                <button type="button" className="btn sm" title={matter.fileRelPath} onClick={() => onOpenDoc(matter)}>
                  <Icon name="file" cls="xs" />
                  <span>{t("genui.kit.open")}</span>
                </button>
              ) : null}
              {matter.status === "active" || matter.status === "blocked" ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    void onResolve(matter)
                      .then(setError)
                      .finally(() => setBusy(false));
                  }}
                >
                  <Icon name="check" cls="xs" />
                  <span>{t("companion.matter.resolve")}</span>
                </button>
              ) : null}
            </div>
            {error ? (
              <div role="alert" className="notice err">
                {error}
              </div>
            ) : null}
            <button type="button" className="link-btn companion-detail-link" onClick={() => onOpenFull(matter)}>
              {t("graph.companion.openMatter")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function TurnRow({ companionId, turn, onOpen }: { companionId: string; turn: CompanionTurn; onOpen: () => void }) {
  const t = useT();
  const locale = useLocale();
  // Background previews contain dispatch instructions. Use the local reminder
  // projection when available without fetching rules or runs for history.
  const triggerTitle = useCompanionSlice(turn.triggerId ? companionId : null, (state) =>
    turn.triggerId
      ? state.companionTriggers?.[companionId]?.find((rule) => rule.triggerId === turn.triggerId)?.title
      : null,
  );
  const source = t(`companion.trigger.channel.${turn.sourceKind}`);
  const title =
    turn.sourceKind === "chat" || turn.sourceKind === "cli" ? turn.inputPreview || source : triggerTitle || source;
  const dur = turn.startedAt && turn.endedAt ? formatShortDuration(Math.max(0, turn.endedAt - turn.startedAt)) : null;
  const tone =
    turn.status === "failed"
      ? "error"
      : turn.status === "running" || turn.status === "queued"
        ? "working"
        : turn.status === "completed"
          ? "ok"
          : "muted";
  const subParts = [
    formatShortWhen(companionTurnTimestamp(turn), locale),
    turn.status === "completed" && dur ? "" : t(turnStatusKey(turn.status)),
    turn.toolCount > 0 ? t("companion.exec.tools", { n: turn.toolCount }) : "",
    dur,
  ].filter(Boolean);
  return (
    <PanelRow
      tabKey={companionTurnKey(companionId, turn.turnId)}
      icon={turn.status === "failed" ? "info" : turn.status === "completed" ? "check" : "clock"}
      iconTone={tone}
      spinning={turn.status === "running"}
      title={title}
      subtitle={subParts.join(" · ")}
      tooltip={[title, t(turnStatusKey(turn.status)), dur].filter(Boolean).join(" · ")}
      onClick={onOpen}
    />
  );
}

const WORK_PAGE_SIZE = 20;

function CompanionWorkPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const { setView, openFile } = useCompanionActions();
  const matterState = useCompanionMatters(companion.companionId, { visible: true });
  const { matters, resolveMatter } = matterState;
  const reportFailure = useCompanionWorkFeedback();
  const workerState = useCompanionWorkers(companion.companionId);
  const { workers, startWorker, sendWorker, stopWorker, archiveWorker } = workerState;
  const workerWorkspaces = useWorkerWorkspaces(companion);
  const delegationState = useCompanionDelegations(companion.companionId);
  const { delegations, targets, replyDelegation, cancelDelegation } = delegationState;

  const matterStatus = useMatterStatus(companion.companionId, workers, delegations);
  const items = useMemo(
    () => companionWorkItems(companion, matters, workers, delegations),
    [companion, matters, workers, delegations],
  );
  const visible = usePanelVisible();
  const [limit, setLimit] = useState(WORK_PAGE_SIZE);
  const scroller = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const hasMore = limit < items.length;
  useEffect(() => {
    const node = more.current;
    if (!visible || !node || !hasMore || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting))
          setLimit((current) => Math.max(current, limit + WORK_PAGE_SIZE));
      },
      { root: scroller.current, rootMargin: "0px 0px 128px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible, hasMore, limit]);

  const target = useUi((s) => s.companionWorkerTarget);
  const targetId = target?.companionId === companion.companionId && !target.matterId ? target.workerId : null;
  const targetIndex = targetId ? items.findIndex((row) => row.kind === "worker" && row.item.workerId === targetId) : -1;
  const targetRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!visible || targetIndex < 0) return;
    // A jump from Talk or Projects can target a later page, even before the first read finishes.
    if (targetIndex >= limit) {
      setLimit(targetIndex + 1);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const row = targetRow.current;
      if (!row || api.ui.getState().companionWorkerTarget !== target) return;
      row.scrollIntoView({ block: "nearest" });
      row.focus({ preventScroll: true });
      api.ui.getState().set(() => ({ companionWorkerTarget: null }));
    });
    return () => cancelAnimationFrame(frame);
  }, [api.ui, target, targetIndex, limit, visible]);

  const reads = [matterState, workerState, delegationState];
  const pending = reads.some((state) => !state.hasData && !state.error);
  const empty = !items.length && !pending && !reads.some((state) => state.error);
  return (
    <div ref={scroller} className="companion-activity">
      <div className="companion-activity-body">
        <div className="companion-work-tools companion-action-grid">
          <button
            type="button"
            className="btn sm"
            onClick={() => newMatterFromPanel(api, companion, matterState, startWorker)}
          >
            <Icon name="plus" cls="sm" />
            <span>{t("companion.panel.newMatter")}</span>
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => openCompanionDelegationWizard(api, { companionId: companion.companionId })}
          >
            <Icon name="reply" cls="sm" />
            <span>{t("companion.panel.newDelegation")}</span>
          </button>
          <CompanionTabButton
            tabKey={companionTabKeyForView(companion.companionId, "matters")}
            dragTitle={t("companion.view.matters")}
            className="ibtn sm"
            aria-label={t("companion.view.matters")}
            data-tip={t("companion.view.matters")}
            onClick={() => setView("matters", { companionId: companion.companionId })}
          >
            <Icon name="list" cls="sm" />
          </CompanionTabButton>
        </div>
        <WorkReadFailures matters={matterState} workers={workerState} delegations={delegationState} />
        {pending && !items.length ? <SurfacePending variant="lines" labelKey="common.loading" /> : null}
        {empty ? <p className="companion-quiet-note">{t("companion.panel.bentoEmpty")}</p> : null}
        <ul className="companion-work-list" aria-label={t("companion.panel.work")}>
          {items.slice(0, limit).map((row) => {
            if (row.kind === "matter") {
              const m = row.item;
              return (
                <li key={`matter:${m.matterId}`}>
                  <PanelRow
                    dimmed={m.status === "resolved"}
                    tabKey={companionMatterDropKey(companion.companionId, m.slug)}
                    icon={<CompanionWorkAvatar companion={companion} status={m.status} />}
                    title={m.title}
                    tooltip={[m.title, m.fileRelPath].filter(Boolean).join(" · ")}
                    subtitle={
                      <WorkSubtitle icon="goal" label={t("companion.panel.matters")}>
                        {t(matterStatus(m))}
                      </WorkSubtitle>
                    }
                    onClick={() => {
                      setView("matters", { companionId: companion.companionId, matterSlug: m.slug });
                    }}
                    actions={
                      <>
                        {m.fileRelPath ? (
                          <CompanionTabButton
                            tabKey={fileKey(companionFsWorkspaceId(companion.companionId), m.fileRelPath)}
                            dragTitle={m.fileRelPath}
                            className="ibtn sm"
                            aria-label={t("genui.kit.open")}
                            data-tip={t("genui.kit.open")}
                            onClick={(e) => {
                              e.stopPropagation();
                              openFile(m.fileRelPath, { companionId: companion.companionId });
                            }}
                          >
                            <Icon name="file" cls="xs" />
                          </CompanionTabButton>
                        ) : null}
                        {m.status !== "resolved" ? (
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("companion.matter.resolve")}
                            data-tip={t("companion.matter.resolve")}
                            onClick={(e) => {
                              e.stopPropagation();
                              void resolveMatter(m.matterId).then(reportFailure);
                            }}
                          >
                            <Icon name="check" cls="xs" />
                          </button>
                        ) : null}
                      </>
                    }
                  />
                </li>
              );
            }
            if (row.kind === "worker") {
              const w = row.item;
              return (
                <li key={`worker:${w.workerId}`}>
                  <WorkerPanelRow
                    rowRef={w.workerId === targetId ? targetRow : null}
                    companion={companion}
                    worker={w}
                    workspaces={workerWorkspaces}
                    actions={
                      <>
                        <WorkerActionsButton
                          variant="panel"
                          companion={companion}
                          worker={w}
                          onSend={sendWorker}
                          onStop={stopWorker}
                        />
                        {w.status === "running" || w.status === "queued" ? (
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("companion.worker.stop")}
                            onClick={() => void stopWorker(w.workerId).then(reportFailure)}
                          >
                            <Icon name="stop" cls="xs" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("companion.worker.archive")}
                            onClick={() => void archiveWorker(w.workerId).then(reportFailure)}
                          >
                            <Icon name="archive" cls="xs" />
                          </button>
                        )}
                      </>
                    }
                  />
                </li>
              );
            }
            const d = row.item;
            return (
              <li key={`delegation:${d.delegationId}`}>
                <CompanionDelegationCard
                  delegation={d}
                  currentCompanionId={companion.companionId}
                  currentHostId={companion.hostId}
                  targets={targets}
                  variant="work"
                  onReply={replyDelegation}
                  onCancel={cancelDelegation}
                  onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                />
              </li>
            );
          })}
        </ul>
        {hasMore ? (
          <div ref={more} className="companion-work-more">
            <LoadMoreButton
              className="sm"
              label={t("tree.showMore")}
              pending={false}
              onClick={() => setLimit(limit + WORK_PAGE_SIZE)}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ── Flat Tab 4: Private Memory & Friendly Watches ─────────────────────────────

function CompanionMemoryTriggersPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { setView, openFile } = useCompanionActions();
  const { overview, files, loading, error, refresh } = useCompanionMemory(companion);
  const current = files.filter((file) => file.tier !== "archive");
  const {
    triggers,
    loading: triggersLoading,
    readError,
    enableTrigger,
    testTrigger,
    refresh: refreshTriggers,
  } = useCompanionTriggers(companion.companionId, "rules");
  useEnsureDeferredSnapshot(
    triggers.some((rule) => rule.source.type === "schedule"),
    "activity",
  );
  const schedules = useHostTree((s) => s.schedules);

  return (
    <div className="companion-activity">
      <div className="companion-activity-body">
        <section className="companion-panel-card" aria-label={t("companion.memory")}>
          <div className="companion-panel-card-head">
            <span className="companion-panel-card-title">
              <Icon name="read" cls="xs" />
              <span>{t("companion.memory")}</span>
            </span>
            <span className="companion-private-pill">{t("companion.panel.memoryPrivateBadge")}</span>
          </div>

          <div className="companion-sec-body">
            {error ? (
              <div className="notice err" role="alert">
                <span>{error}</span>
                <button type="button" className="btn xs ghost" disabled={loading} onClick={() => void refresh()}>
                  {t("common.retry")}
                </button>
              </div>
            ) : null}
            {!overview && loading ? (
              <SurfacePending variant="lines" labelKey="file.loading" />
            ) : current.length === 0 && !error ? (
              <p className="companion-quiet-note">{t("companion.memory.emptyTitle")}</p>
            ) : (
              current
                .slice(0, 8)
                .map((file) => (
                  <PanelRow
                    key={file.relPath}
                    tabKey={fileKey(companionFsWorkspaceId(companion.companionId), file.relPath)}
                    icon={file.tier === "hot" ? "spark" : file.pinned ? "pin" : "read"}
                    iconTone={file.secretWarning ? "error" : file.tier === "hot" ? "brand" : "muted"}
                    title={file.title}
                    subtitle={file.summary}
                    onClick={() => openFile(file.relPath, { companionId: companion.companionId })}
                  />
                ))
            )}
          </div>
          <CompanionTabButton
            tabKey={companionTabKeyForView(companion.companionId, "workspace")}
            dragTitle={t("companion.view.workspace")}
            className="companion-sec-more"
            onClick={() => setView("workspace", { companionId: companion.companionId })}
          >
            <span>{t("companion.memory.manage")}</span>
            <Icon name="chev" cls="xs" />
          </CompanionTabButton>
        </section>

        <section className="companion-panel-card" aria-label={t("companion.view.triggers")}>
          <div className="companion-panel-card-head">
            <span className="companion-panel-card-title">
              <Icon name="bolt" cls="xs" />
              <span>{t("companion.view.triggers")}</span>
            </span>
            <button
              type="button"
              className="btn xs primary"
              onClick={() =>
                openCompanionTriggerWizard(api, {
                  companionId: companion.companionId,
                  onSaved: () => void refreshTriggers(),
                })
              }
            >
              <Icon name="plus" cls="xs" />
              <span>{t("companion.panel.newTrigger")}</span>
            </button>
          </div>
          <p className="companion-plans-boundary-note">{t("companion.triggers.plansBoundary")}</p>

          <div className="companion-sec-body">
            {readError ? <ReadFailure message={readError} retry={refreshTriggers} /> : null}
            {triggersLoading ? (
              <SurfacePending variant="inline" />
            ) : !triggers.length && !readError ? (
              <p className="companion-quiet-note">{t("companion.trigger.empty")}</p>
            ) : (
              triggers.map((tr) => {
                const { label, next, plan, blocked, source } = reminderState(
                  tr,
                  schedules,
                  companion.status,
                  t,
                  locale,
                );
                return (
                  <div
                    key={tr.triggerId}
                    className="companion-watch-row"
                    data-enabled={tr.enabled && !blocked ? "true" : "false"}
                  >
                    <button
                      type="button"
                      className="companion-watch-row-main"
                      onClick={() =>
                        openCompanionTriggerWizard(api, {
                          companionId: companion.companionId,
                          initialTrigger: tr,
                          onSaved: () => void refreshTriggers(),
                        })
                      }
                    >
                      <b className="ell">{tr.title}</b>
                      <span className="ell dim">
                        {blocked || !tr.enabled || companion.status !== "active"
                          ? label
                          : reminderSourceLabel(source, t, locale)}
                      </span>
                      {next ? <span className="companion-watch-next num">{next}</span> : null}
                    </button>
                    <div className="companion-watch-row-acts">
                      {blocked && plan ? (
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => api.openTab(scheduleKey(plan.id), { dest: "plans" })}
                        >
                          {t("companion.trigger.viewPlan")}
                        </button>
                      ) : null}
                      {!blocked ? (
                        <>
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("companion.trigger.test")}
                            data-tip={t("companion.trigger.test")}
                            disabled={!tr.enabled || companion.status !== "active"}
                            onClick={() =>
                              void testTrigger(tr.triggerId).then(({ error }) => {
                                if (error) api.overlays.toast(error, { kind: "err" });
                              })
                            }
                          >
                            <Icon name="play" cls="xs" />
                          </button>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={tr.enabled}
                            aria-label={tr.title}
                            className="companion-pill-switch"
                            data-checked={tr.enabled ? "true" : "false"}
                            onClick={() =>
                              void enableTrigger(tr.triggerId, !tr.enabled).then(({ error }) => {
                                if (error) api.overlays.toast(error, { kind: "err" });
                              })
                            }
                          >
                            <span className="companion-pill-switch-knob" />
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <CompanionTabButton
            tabKey={companionTabKeyForView(companion.companionId, "triggers")}
            dragTitle={t("companion.view.triggers")}
            className="companion-sec-more"
            onClick={() => setView("triggers", { companionId: companion.companionId })}
          >
            <span>
              {triggersLoading || (readError && !triggers.length)
                ? t("companion.view.triggers")
                : t("companion.panel.allTriggers", { n: triggers.length })}
            </span>
            <Icon name="chev" cls="xs" />
          </CompanionTabButton>
        </section>
      </div>
    </div>
  );
}

// ── Capabilities ─────────────────────────────────────────────────────────────

function CompanionCapabilityPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const selected = useUi((s) => s.selectedCompanionRef);
  const { config, hostDefaults, error, refresh } = useSelectedCompanionConfig(companion.companionId);
  const current = (!selected || sameCompanionRef(selected, companion)) && sameCompanionRef(config, companion);
  const model = useCompanionSkills(current ? config : null, hostDefaults);
  const { status: composio, reason } = useCompanionComposio(companion, selected);
  const title = t("companion.view.capabilities");
  const enabled = current ? t("companion.panel.bentoEnabled", { n: model.enabledCount }) : undefined;
  const connectorStatus = composio?.connected
    ? t("companion.cfg.composioConnectedApps", {
        count: composio.toolkits.filter((toolkit) => toolkit.status === "connected").length,
      })
    : t("companion.cfg.composioDisconnected");
  const tabKey = companionTabKeyForView(companion.companionId, "capabilities");
  const open = () => openCompanionViewTab(api, "capabilities", { companionId: companion.companionId });
  const connector = (
    <>
      <ServiceBrandSvg slug="composio" className="companion-composio-mark" />
      <span className="companion-composio-copy">
        <strong>
          {t("library.connectors.composioTitle")}
          {reason && reason !== "common.loading" ? <span>{t(reason)}</span> : null}
        </strong>
        <span>{reason === "common.loading" ? <SurfacePending variant="value" /> : connectorStatus}</span>
      </span>
    </>
  );

  return (
    <div className="companion-activity">
      <div className="companion-activity-body companion-capability-summary">
        <div className="companion-capability-actions">
          <CompanionTabButton
            tabKey={tabKey}
            dragTitle={title}
            aria-label={title}
            aria-description={enabled}
            className="companion-capability-open"
            onClick={open}
          >
            <strong>{t("companion.cfg.skillsAndTools")}</strong>
            <span>{enabled}</span>
            <Icon name="chev" cls="xs" />
          </CompanionTabButton>
          {model.canAddSkills ? (
            <button
              type="button"
              className="ibtn"
              aria-label={t("library.add.skill")}
              data-tip={t("library.add.skill")}
              onClick={() => openCompanionSkillMarket(api, companion.companionId)}
            >
              <Icon name="plus" cls="sm" />
            </button>
          ) : null}
        </div>
        {current ? (
          <>
            {!model.online ? <span role="status">{t("companion.hostOfflineBanner")}</span> : null}
            <CompanionSkillList model={model} disabled={!model.online} />
            {model.empty && model.online ? <span>{t("companion.cfg.noCompanionCaps")}</span> : null}
          </>
        ) : error ? (
          <div className="notice err" role="alert">
            {error}
            <button type="button" className="btn xs ghost" onClick={() => void refresh()}>
              {t("common.retry")}
            </button>
          </div>
        ) : config ? (
          <span role="status">{t("ws.unavailableTag")}</span>
        ) : (
          <SurfacePending variant="lines" />
        )}
        {composio ? (
          <CompanionTabButton
            tabKey={tabKey}
            dragTitle={title}
            aria-label={t("library.connectors.openConnectors")}
            aria-description={connectorStatus}
            className="companion-capability-row"
            onClick={open}
          >
            {connector}
            <Icon name="chev" cls="xs" />
          </CompanionTabButton>
        ) : (
          <div className="companion-capability-row">{connector}</div>
        )}
      </div>
    </div>
  );
}

// ── Files & Published Artifacts ───────────────────────────────────────────────

function CompanionFilesView({
  companion,
  wsId,
  activeFilePath,
  overlay,
  visible,
}: {
  companion: CompanionSummary;
  wsId: string;
  activeFilePath: string | null;
  overlay: boolean;
  visible: boolean;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const status = useCompanionStatus(companion);
  const { setView, openStudio } = useCompanionActions();
  const {
    artifacts,
    hasData,
    error: artifactsError,
    loading: artifactsLoading,
    refreshing,
    refresh: refreshArtifacts,
  } = useCompanionArtifacts(companion.companionId);
  const [subTab, setSubTab] = useState<"files" | "artifacts">("files");
  const [previewArtifact, setPreviewArtifact] = useState<CompanionArtifact | null>(null);
  const compactPath = formatWorkspacePath(companion.workspacePath) || companion.workspacePath;

  const sendEntryToCompanionTalk = (entry: FileEntry) => {
    const name = entry.path.split("/").pop() || entry.path;
    attachRefToCompanionComposer(api, companion.companionId, {
      ref: { kind: "file", workspaceId: null, path: entry.path },
      label: name,
      sub: entry.path !== name ? entry.path : undefined,
      icon: entry.kind === "dir" ? "folder" : "file",
    });
    if (overlay) api.setRight(false);
  };

  const downloadArtifact = async (art: CompanionArtifact) => {
    const companionClient = api.host.client.companion;
    if (!companionClient) return;
    await saveMediaFile({
      filename: resolveDownloadFilename({
        fileName: art.name,
        sourcePath: art.sourceRelPath,
        mime: art.mime,
        fallbackBase: "artifact",
      }),
      mimeType: art.mime,
      loadBlob: () => companionClient.artifact(companion.companionId, art.artifactId, { variant: "full" }),
      platform: api.platform,
      overlays: api.overlays,
      t,
    });
  };

  return (
    <>
      <div className="rctx companion-rctx">
        <CompanionTabButton
          tabKey={companionStudioKey(companion.companionId)}
          dragTitle={t("companion.studio.title")}
          className="rctx-mark companion-rctx-av"
          data-tip={t("companion.studio.title")}
          aria-label={`${companion.name} · ${t("companion.studio.title")}`}
          onClick={() => openStudio(companion.companionId)}
        >
          <CompanionAvatar appearance={companion.appearance} state={status.pose} size={30} />
        </CompanionTabButton>
        <div className="rctx-id">
          <div className="rctx-top">
            <b title={companion.name}>{companion.name}</b>
            <span className="companion-rctx-tag">{t("companion.panel.companionDir")}</span>
          </div>
          <button
            type="button"
            className="rctx-path"
            title={companion.workspacePath}
            data-tip={`${companion.workspacePath} · ${t("file.copyFullPath")}`}
            aria-label={`${companion.workspacePath} · ${t("file.copyFullPath")}`}
            onClick={() =>
              void writeClipboardText(companion.workspacePath).then((ok) => {
                if (ok) triggerHaptic(api.platform, api.ui, "light");
                api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
              })
            }
          >
            <span className="rctx-path-text">{compactPath}</span>
          </button>
        </div>
        <CompanionTabButton
          tabKey={companionTabKeyForView(companion.companionId, "workspace")}
          dragTitle={t("companion.view.workspace")}
          className="ibtn sm"
          aria-label={t("companion.view.workspace")}
          data-tip={t("companion.view.workspace")}
          onClick={() => setView("workspace", { companionId: companion.companionId })}
        >
          <Icon name="read" cls="sm" />
        </CompanionTabButton>
      </div>

      <CompanionFilesSubtabs
        subTab={subTab}
        visible={visible}
        artifactsCount={artifacts.length}
        onSelectFiles={() => setSubTab("files")}
        onSelectArtifacts={() => {
          setSubTab("artifacts");
          if (!artifactsLoading && !refreshing) void refreshArtifacts();
        }}
      />

      <KeepAlivePanels
        activeKey={subTab}
        order={COMPANION_FILES_SUBTAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        entries={[
          {
            key: "files",
            className: "companion-files-subpane",
            render: (panelVisible) => (
              <FilesPanel
                wsId={wsId}
                wsPath={companion.workspacePath}
                archived={companion.status === "archived"}
                unavailable={
                  companion.status === "workspace_unavailable"
                    ? companion.workspaceUnavailableReason || t("companion.dir.unavailableTitle")
                    : null
                }
                activeFilePath={activeFilePath}
                overlay={overlay}
                visible={panelVisible}
                openDest="companion"
                onSendToChat={sendEntryToCompanionTalk}
              />
            ),
          },
          {
            key: "artifacts",
            className: "companion-activity companion-artifacts-pane",
            render: () => (
              <div className="companion-activity-body">
                <div className="companion-artifacts-toolbar">
                  <span className="muted num">
                    {hasData ? t("companion.panel.artifactsCount", { n: artifacts.length }) : null}
                  </span>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("companion.action.refresh")}
                    data-tip={t("companion.action.refresh")}
                    disabled={artifactsLoading || refreshing}
                    aria-busy={refreshing || undefined}
                    onClick={() => void refreshArtifacts()}
                  >
                    <Icon name="reload" cls="xs" />
                  </button>
                </div>
                {artifactsError ? <ReadFailure message={artifactsError} retry={() => void refreshArtifacts()} /> : null}
                {artifactsLoading ? (
                  <InspectorLoading label={t("conv.loading")} />
                ) : !hasData ? null : artifacts.length === 0 ? (
                  <EmptyState
                    surface="rail"
                    scene="companion"
                    title={t("companion.panel.artifactsEmptyTitle")}
                    body={t("companion.panel.artifactsEmptyBody")}
                  />
                ) : (
                  <div className="companion-artifacts-list">
                    {artifacts.map((art) => (
                      <PanelRow
                        key={art.artifactId}
                        tabKey={art.sourceRelPath ? fileKey(wsId, art.sourceRelPath) : undefined}
                        icon={
                          <span className="companion-orow-ic" data-tone="brand" aria-hidden="true">
                            <InlineFileIcon
                              path={art.name}
                              fallback={companionArtifactIcon(classifyCompanionArtifactPreview(art))}
                            />
                          </span>
                        }
                        title={art.name}
                        subtitle={[formatImageBytes(art.sizeBytes), formatShortWhen(art.createdAt, locale)]
                          .filter(Boolean)
                          .join(" · ")}
                        tooltip={`${art.name} (${art.mime})`}
                        onClick={() => setPreviewArtifact(art)}
                        actions={
                          <>
                            <RevealFileButton
                              t={t}
                              platform={api.platform}
                              path={resolveLocalWorkspaceFilePath(api.host, wsId, art.sourceRelPath)}
                            />
                            <button
                              type="button"
                              className="ibtn sm"
                              aria-label={t("common.download")}
                              data-tip={t("common.download")}
                              onClick={(e) => {
                                e.stopPropagation();
                                void downloadArtifact(art);
                              }}
                            >
                              <Icon name="download" cls="xs" />
                            </button>
                          </>
                        }
                      />
                    ))}
                  </div>
                )}
              </div>
            ),
          },
        ]}
      />

      <CompanionArtifactPreviewModal
        companionId={companion.companionId}
        artifact={previewArtifact}
        onClose={() => setPreviewArtifact(null)}
        onJumpToMessage={() => {
          setPreviewArtifact(null);
          openCompanionViewTab(api, "talk", { companionId: companion.companionId });
        }}
      />
    </>
  );
}

function CompanionFilesSubtabs({
  subTab,
  visible,
  artifactsCount,
  onSelectFiles,
  onSelectArtifacts,
}: {
  subTab: "files" | "artifacts";
  visible: boolean;
  artifactsCount: number;
  onSelectFiles: () => void;
  onSelectArtifacts: () => void;
}) {
  const t = useT();
  const thumb = useSlidingThumb<HTMLFieldSetElement>(subTab, { active: visible, measureDeps: artifactsCount });
  return (
    <div className="companion-panel-subtabs">
      <fieldset
        ref={thumb.trackRef}
        className="seg companion-panel-subtabs-seg"
        aria-label={t("companion.panel.files")}
      >
        <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        <button ref={thumb.setItemRef("files")} type="button" aria-pressed={subTab === "files"} onClick={onSelectFiles}>
          <Icon name="folder" cls="xs" />
          <span className="ell">{t("companion.panel.workspaceFiles")}</span>
        </button>
        <button
          ref={thumb.setItemRef("artifacts")}
          type="button"
          aria-pressed={subTab === "artifacts"}
          onClick={onSelectArtifacts}
        >
          <Icon name="file" cls="xs" />
          <span className="ell">{t("companion.panel.artifacts")}</span>
          {artifactsCount > 0 ? <span className="companion-seg-count num">{artifactsCount}</span> : null}
        </button>
      </fieldset>
    </div>
  );
}
