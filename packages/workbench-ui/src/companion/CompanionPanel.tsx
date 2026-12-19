// Companion right sidebar (`DestDef.right`): Companion Overview (activity), Files (reused Workbench `FilesPanel`),
// and session-first Computer Control.
import "./companion-dest-styles.ts";
import { resolveCompanionPalette } from "@ramulus/companion";
import {
  type CompanionArtifact,
  type CompanionMatter,
  type CompanionPublicMessage,
  type CompanionSummary,
  type CompanionTriggerRule,
  type CompanionTurn,
  type ComputerSession,
  companionExecutorSettings,
  companionFsWorkspaceId,
  companionPreviewText,
  defaultCompanionExecutor,
  type FileEntry,
} from "@ramulus/core";
import { Component, type CSSProperties, type ErrorInfo, memo, type ReactNode, useMemo, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { cadenceText, formatCompactPlanDate } from "../model/schedule-format.ts";
import { formatWorkspacePath } from "../model/tree.ts";
import { keyType } from "../shell/api.ts";
import { type Seats, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { InspectorLoading } from "../workbench/InspectorLoading.tsx";
import { computerKey, graphKey, wsAndRest } from "../workbench/keys.ts";
import { resolveModel } from "../workbench/model/composer.ts";
import { FilesPanel } from "../workbench/Right.tsx";
import { formatImageBytes } from "../workbench/rich/image-format.ts";
import { resolveDownloadFilename, saveMediaFile } from "../workbench/rich/media-actions.ts";
import {
  CompanionArtifactPreviewModal,
  classifyCompanionArtifactPreview,
  companionArtifactIcon,
} from "./CompanionArtifactPreviewModal.tsx";
import { CompanionAvatar, LiveCompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionDelegationCard } from "./CompanionDelegationCard.tsx";
import { CompanionStatusLabel, useCompanionStatus } from "./CompanionList.tsx";
import { CompanionPermissionCard } from "./CompanionPermissionCard.tsx";
import { openCompanionTriggerWizard } from "./CompanionTriggerWizard.tsx";
import { CompanionWorkspacesPane } from "./CompanionWorkspacesPane.tsx";
import { attachRefToCompanionComposer } from "./companion-composer-refs.ts";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { isCompanionComputerSession } from "./companion-ref.ts";
import { formatShortDuration, turnStatusKey } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import {
  toCompanionRef,
  useCompanionActions,
  useCompanionArtifacts,
  useCompanionDelegations,
  useCompanionMatters,
  useCompanionMemory,
  useCompanionPendingQuestions,
  useCompanionPermissions,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTriggers,
  useCompanionTurns,
  useCompanionWorkers,
  usePatReaction,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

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

const COMPANION_RIGHT_TAB_ORDER = ["overview", "workspaces", "memory", "files"] as const;
const COMPANION_FILES_SUBTAB_ORDER = ["files", "artifacts"] as const;
const EMPTY_COMPUTER_SESSIONS: readonly ComputerSession[] = [];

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
  // Memory links still open a detail page under Overview.
  const page = tab === "overview" && stored === "memory" ? stored : tab;
  const activeTab = page === "workspaces" || page === "memory" || page === "files" ? page : "overview";

  return (
    <div className="rb-wb companion-panel">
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

function PanelRow({
  icon,
  iconTone,
  title,
  subtitle,
  tooltip,
  meta,
  dimmed = false,
  actions,
  onClick,
  onContextMenu,
}: {
  icon: IconName;
  iconTone?: "attention" | "working" | "ok" | "error" | "brand" | "muted" | undefined;
  title: string;
  subtitle?: string | undefined;
  tooltip?: string | undefined;
  meta?: ReactNode;
  dimmed?: boolean | undefined;
  actions?: ReactNode;
  onClick?: (() => void) | undefined;
  onContextMenu?: ((e: React.MouseEvent<HTMLElement>) => void) | undefined;
}) {
  const hasActions = Boolean(actions);
  const leading = (
    <span className="companion-orow-ic" data-tone={iconTone} aria-hidden="true">
      <Icon name={icon} cls="xs" />
    </span>
  );
  const content = (
    <>
      {leading}
      <span className="companion-orow-copy">
        <span className="companion-orow-title ell">{title}</span>
        {subtitle ? <span className="companion-orow-sub ell">{subtitle}</span> : null}
      </span>
      {meta !== undefined && meta !== null ? <span className="companion-orow-meta num">{meta}</span> : null}
    </>
  );

  return (
    <div
      className="companion-orow"
      data-dimmed={dimmed ? "true" : undefined}
      data-has-actions={hasActions ? "true" : undefined}
      title={tooltip ?? title}
    >
      {onClick ? (
        <button type="button" className="companion-orow-main" onClick={onClick} onContextMenu={onContextMenu}>
          {content}
        </button>
      ) : (
        <div className="companion-orow-main">{content}</div>
      )}
      {actions ? <span className="companion-orow-acts">{actions}</span> : null}
    </div>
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

function useCompanionEffectiveRuntimeLabel(companion: CompanionSummary): string {
  const api = useShell();
  const { config, hostDefaults } = useSelectedCompanionConfig(companion.companionId);
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === companion.hostId));
  const rawExecutors = useHostTree((s) => s.executors);
  const executors = useMemo(
    () => (source && api.host.directory ? api.host.directory.executors(source.key) : rawExecutors),
    [api.host.directory, rawExecutors, source],
  );
  return useMemo(() => {
    const effective = companionExecutorSettings(hostDefaults, config, "main");
    const exec = effective.executor
      ? findExecutorByRawKey(executors, effective.executor)
      : defaultCompanionExecutor(executors);
    const model = resolveModel(exec, effective.model, effective.effort);
    const execLabel = exec?.name ?? effective.executor ?? "";
    const modelOpt = exec?.readiness.models.find((m) => m.id === model.modelId);
    const modelLabel = modelOpt?.label ?? model.modelId ?? "";
    return [execLabel, modelLabel].filter(Boolean).join(" · ");
  }, [config, executors, hostDefaults]);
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
  const { peekRun, setView, openMatter, openFile } = useCompanionActions();
  const [route, setRoute] = useState<ActivityRoute>({ kind: "overview" });
  const { questions, answerChoice } = useCompanionPendingQuestions(companion.companionId);
  const turnState = useCompanionTurns(companion.companionId, 40);
  const delegationState = useCompanionDelegations(companion.companionId);
  const { turns } = turnState;
  const { delegations, replyDelegation } = delegationState;
  const { matters, resolveMatter } = useCompanionMatters(companion.companionId);

  if (route.kind === "history") {
    return (
      <div className="companion-page">
        <PageBar title={t("companion.panel.history")} onBack={() => setRoute({ kind: "overview" })}>
          <span className="companion-page-count num">{turns.length}</span>
        </PageBar>
        <div className="companion-page-body companion-rows-list">
          {turns.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.inspector.emptyRun")}</p>
          ) : (
            turns.map((turn) => (
              <TurnRow key={turn.turnId} turn={turn} onOpen={() => peekRun(turn.turnId, companion.companionId)} />
            ))
          )}
        </div>
      </div>
    );
  }

  if (route.kind === "question") {
    const msg = questions.find((m) => m.messageId === route.messageId) ?? null;
    return (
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
  }

  if (route.kind === "delegation") {
    const del = delegations.find((d) => d.delegationId === route.delegationId) ?? null;
    return (
      <div className="companion-page">
        <PageBar title={t("companion.panel.needsYou")} onBack={() => setRoute({ kind: "overview" })} />
        <div className="companion-page-body companion-detail-pane">
          {del ? (
            <CompanionDelegationCard
              delegation={del}
              currentCompanionId={companion.companionId}
              currentHostId={companion.hostId}
              targets={delegationState.targets}
              variant="panel"
              onReply={async (delegationId, text) => {
                const res = await replyDelegation(delegationId, text);
                if (!res.error) setRoute({ kind: "overview" });
                return res;
              }}
              onCancel={delegationState.cancelDelegation}
              onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
            />
          ) : (
            <p className="companion-quiet-note">{t("companion.panel.allClear")}</p>
          )}
        </div>
      </div>
    );
  }

  if (route.kind === "matter") {
    const matter = matters.find((m) => m.matterId === route.matterId) ?? null;
    return (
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
          await resolveMatter(m.matterId);
          setRoute({ kind: "overview" });
        }}
      />
    );
  }

  return (
    <ActivityOverview
      companion={companion}
      turnState={turnState}
      delegationState={delegationState}
      questions={questions}
      onOpenHistory={() => setRoute({ kind: "history" })}
      onOpenDelegation={(delegationId) => setRoute({ kind: "delegation", delegationId })}
      onOpenQuestion={(messageId) => setRoute({ kind: "question", messageId })}
    />
  );
}

function CompanionHeroCard({
  companion,
  turns,
  hostName,
  showHost,
  runtimeLabel,
}: {
  companion: CompanionSummary;
  hostName: string;
  showHost: boolean;
  runtimeLabel: string;
  turns: readonly CompanionTurn[];
}) {
  const api = useShell();
  const t = useT();
  const status = useCompanionStatus(companion);
  const summary = useCompanionSummary(toCompanionRef(companion));
  const { setView, openStudio, pauseCompanion, resumeCompanion } = useCompanionActions();
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(
    summary.species.id,
    summary.locale,
    companion.appearance.customAvatar?.patLines,
  );
  const heroPose = useLiveCompanionPose(companion.companionId, status.pose, turns);
  const palette = resolveCompanionPalette(companion.appearance);
  const isPaused = companion.status === "paused";
  const metaParts = [runtimeLabel, showHost ? hostName : ""].filter(Boolean);

  return (
    <section
      className="companion-hero-card is-compact"
      style={{ "--companion-tint": palette.coat, "--companion-tint-2": palette.accent } as CSSProperties}
      aria-label={companion.name}
    >
      <div className="companion-hero-top">
        <button
          type="button"
          className="companion-hero-face is-compact"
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
            size={46}
            patted={patted}
            patTier={patTier}
            squished={squished}
            motion="hero"
          />
        </button>

        <div className="companion-hero-id">
          <div className="companion-hero-name-row">
            <b className="ell">{companion.name}</b>
          </div>
          <div className="companion-hero-meta-row">
            <CompanionStatusLabel status={status} className="companion-hero-status" />
            {metaParts.length > 0 ? (
              <span className="companion-hero-sub ell" title={metaParts.join(" · ")}>
                {metaParts.join(" · ")}
              </span>
            ) : (
              <span className="companion-hero-sub ell">{hostName || t("companion.panel.idle")}</span>
            )}
          </div>
        </div>

        <div className="companion-hero-compact-acts">
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("companion.studio.title")}
            data-tip={t("companion.studio.title")}
            onClick={() => openStudio(companion.companionId)}
          >
            <Icon name="palette" cls="xs" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("companion.settings")}
            data-tip={t("companion.settings")}
            onClick={() => setView("settings", { companionId: companion.companionId })}
          >
            <Icon name="sliders" cls="xs" />
          </button>
          {isPaused ? (
            <button
              type="button"
              className="ibtn sm is-accent"
              aria-label={t("companion.enableNow")}
              data-tip={t("companion.enableNow")}
              onClick={() => void resumeCompanion(companion.companionId)}
            >
              <Icon name="play" cls="xs" />
            </button>
          ) : companion.status !== "archived" ? (
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("companion.cfg.pauseAction")}
              data-tip={t("companion.cfg.pauseAction")}
              onClick={() => void pauseCompanion(companion.companionId)}
            >
              <Icon name="pause" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>

      {bubble ? (
        <div className="companion-pat-bubble is-hero" role="status" aria-live="polite">
          {bubble}
        </div>
      ) : null}
    </section>
  );
}

function ActivityOverview({
  companion,
  turnState,
  delegationState,
  questions,
  onOpenDelegation,
  onOpenHistory,
  onOpenQuestion,
}: {
  companion: CompanionSummary;
  turnState: ReturnType<typeof useCompanionTurns>;
  delegationState: ReturnType<typeof useCompanionDelegations>;
  questions: readonly CompanionPublicMessage[];
  onOpenDelegation: (delegationId: string) => void;
  onOpenHistory: () => void;
  onOpenQuestion: (messageId: string) => void;
}) {
  const api = useShell();
  const t = useT();
  const { setView, openPanel, peekRun, openFile } = useCompanionActions();
  const { hostGroups } = useCompanionsDirectory();
  const { turns, activeTurn, cancelTurn } = turnState;
  const { workers, stopWorker, archiveWorker } = useCompanionWorkers(companion.companionId);
  const { activeMatters, resolveMatter } = useCompanionMatters(companion.companionId);
  const { delegations, targets, replyDelegation, cancelDelegation } = delegationState;
  const { runs: memoryRuns, resolveMemoryConflict } = useCompanionMemory(companion.companionId);
  const { permissions, answerPermission } = useCompanionPermissions(companion.companionId);
  const runtimeLabel = useCompanionEffectiveRuntimeLabel(companion);

  const hostName = hostGroups.find((g) => g.hostId === companion.hostId)?.hostName ?? "";
  const showHost = hostGroups.length > 1;

  const waiting = delegations.filter((d) => d.status === "needs_input");
  const liveDelegations = delegations.filter(
    (d) => d.status === "pending_delivery" || d.status === "accepted" || d.status === "running",
  );
  const liveWorkers = workers.filter((w) => w.status === "running" || w.status === "queued");
  const pendingMemConflicts = useMemo(
    () =>
      memoryRuns
        .filter((r) => r.status === "needs_confirmation")
        .flatMap((r) =>
          r.conflicts.filter((c) => c.status === "pending").map((c) => ({ runId: r.runId, conflict: c })),
        ),
    [memoryRuns],
  );
  const recentTurns = turns.filter((turn) => turn.turnId !== activeTurn?.turnId).slice(0, 5);
  const locale = useLocale();
  const nextSchedule = useHostTree((s) => {
    let next: (typeof s.schedules)[number] | undefined;
    for (const schedule of s.schedules) {
      if (
        schedule.target.kind !== "companion_trigger" ||
        schedule.target.companionId !== companion.companionId ||
        !schedule.enabled ||
        !schedule.executionAuthorized ||
        schedule.deletedAt !== null ||
        schedule.nextAt === null
      )
        continue;
      if (schedule.nextAt < (next?.nextAt ?? Infinity)) next = schedule;
    }
    return next;
  });

  const needsCount = permissions.length + questions.length + waiting.length + pendingMemConflicts.length;
  const progressCount = (activeTurn ? 1 : 0) + liveWorkers.length + liveDelegations.length;
  const openMatters = activeMatters.filter((matter) => matter.status === "active" || matter.status === "blocked");
  const computerSessions = useHostTree((s) => s.computerSessions ?? EMPTY_COMPUTER_SESSIONS);
  const activeComputerSessions = useMemo(
    () =>
      computerSessions.filter(
        (session) => session.state !== "closed" && isCompanionComputerSession(session, companion.companionId),
      ),
    [computerSessions, companion.companionId],
  );

  const openGraph = (coordinationId: string | null) => {
    if (coordinationId) api.openTab(graphKey(coordinationId), { dest: "companion", beside: true });
  };

  return (
    <div className="companion-activity">
      <div className="companion-activity-body" data-companion-space={companion.companionId}>
        <CompanionHeroCard
          turns={turns}
          companion={companion}
          hostName={hostName}
          showHost={showHost}
          runtimeLabel={runtimeLabel}
        />

        {needsCount > 0 ? (
          <section className="companion-panel-card is-attention" aria-label={t("companion.panel.needsYou")}>
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <span className="companion-panel-dot is-attention" aria-hidden="true" />
                <span>{t("companion.panel.needsYou")}</span>
              </span>
              <span className="companion-sec-count num">{needsCount}</span>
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
                    meta={<Icon name="chev" cls="xs" />}
                  />
                );
              })}
              {waiting.map((del) => (
                <PanelRow
                  key={del.delegationId}
                  icon="reply"
                  iconTone="attention"
                  title={del.title}
                  subtitle={del.needsInputPrompt ?? undefined}
                  tooltip={del.needsInputPrompt ?? del.title}
                  meta={<Icon name="chev" cls="xs" />}
                  onClick={() => onOpenDelegation(del.delegationId)}
                />
              ))}
              {pendingMemConflicts.map(({ runId, conflict }) => (
                <div key={conflict.conflictId} className="companion-mem-conflict-mini">
                  <div className="companion-mem-conflict-mini-copy">
                    <span className="companion-mem-conflict-tag">{t("companion.panel.memoryConflictTitle")}</span>
                    <b className="ell">{conflict.title}</b>
                    <span className="dim">{conflict.summary}</span>
                  </div>
                  <div className="companion-mem-conflict-mini-acts">
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "keep_existing")}
                    >
                      {t("companion.memory.compact.keepExisting")}
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "accept_proposed")}
                    >
                      {t("companion.memory.compact.acceptIncoming")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        {progressCount > 0 ? (
          <section className="companion-panel-card is-working" aria-label={t("companion.panel.inProgress")}>
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <span className="companion-panel-dot is-working" aria-hidden="true" />
                <span>{t("companion.panel.inProgress")}</span>
              </span>
              <span className="companion-sec-count num">{progressCount}</span>
            </div>
            <div className="companion-sec-body">
              {activeTurn ? (
                <PanelRow
                  icon="bolt"
                  iconTone="working"
                  title={activeTurn.inputPreview || activeTurn.turnId}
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
              {liveWorkers.map((w) => (
                <PanelRow
                  key={w.workerId}
                  icon="agent"
                  iconTone={w.status === "running" ? "working" : "muted"}
                  title={w.title}
                  subtitle={
                    w.workspaceRef
                      ? `${t("companion.worker.readonlyWorkspace")} · ${w.workspaceRef.branch ?? w.workspaceRef.path ?? w.workspaceRef.workspaceId}`
                      : (w.latestProgress ?? undefined)
                  }
                  tooltip={w.latestProgress ?? w.title}
                  meta={t(`companion.worker.status.${w.status}`)}
                  onClick={w.coordinationId ? () => openGraph(w.coordinationId) : undefined}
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
                      {w.status === "running" || w.status === "queued" ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("companion.worker.stop")}
                          data-tip={t("companion.worker.stop")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void stopWorker(w.workerId);
                          }}
                        >
                          <Icon name="stop" cls="xs" />
                        </button>
                      ) : w.status === "idle" ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("companion.worker.archive")}
                          data-tip={t("companion.worker.archive")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void archiveWorker(w.workerId);
                          }}
                        >
                          <Icon name="archive" cls="xs" />
                        </button>
                      ) : null}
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

        <section className="companion-panel-card companion-overview-matters" aria-label={t("companion.panel.matters")}>
          <div className="companion-panel-card-head">
            <span className="companion-panel-card-title">
              <Icon name="goal" cls="xs" />
              <span>{t("companion.panel.matters")}</span>
            </span>
            <button
              type="button"
              className="companion-panel-card-link"
              aria-label={t("companion.view.matters")}
              onClick={() => setView("matters", { companionId: companion.companionId })}
            >
              <span className="num">{openMatters.length}</span>
              <Icon name="chev" cls="xs" />
            </button>
          </div>
          <div className="companion-sec-body">
            {openMatters.length === 0 ? (
              <p className="companion-quiet-note">{t("companion.panel.bentoEmpty")}</p>
            ) : (
              openMatters.slice(0, 4).map((matter) => (
                <PanelRow
                  key={matter.matterId}
                  icon="goal"
                  iconTone={matter.status === "blocked" ? "attention" : "brand"}
                  title={matter.title}
                  subtitle={matter.fileRelPath ?? undefined}
                  meta={matter.status === "blocked" ? t("companion.matter.status.blocked") : undefined}
                  onClick={() => setView("matters", { companionId: companion.companionId, matterSlug: matter.slug })}
                  actions={
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.matter.resolve")}
                      data-tip={t("companion.matter.resolve")}
                      onClick={(event) => {
                        event.stopPropagation();
                        void resolveMatter(matter.matterId);
                      }}
                    >
                      <Icon name="check" cls="xs" />
                    </button>
                  }
                />
              ))
            )}
          </div>
          {openMatters.length > 4 ? (
            <button
              type="button"
              className="companion-sec-more"
              onClick={() => setView("matters", { companionId: companion.companionId })}
            >
              <span>{t("companion.panel.allMatters", { n: activeMatters.length })}</span>
              <Icon name="chev" cls="xs" />
            </button>
          ) : null}
        </section>

        {activeComputerSessions.length > 0 ? (
          <section
            className="companion-panel-card companion-overview-computer"
            aria-label={t("companion.panel.computer")}
          >
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <Icon name="monitor" cls="xs" />
                <span>{t("companion.panel.computer")}</span>
              </span>
              <span className="companion-sec-count num">{activeComputerSessions.length}</span>
            </div>
            <div className="companion-sec-body">
              {activeComputerSessions.slice(0, 3).map((session) => (
                <PanelRow
                  key={session.id}
                  icon="monitor"
                  iconTone={session.state === "agent_acting" ? "working" : "attention"}
                  title={session.target.label}
                  subtitle={session.target.detail ?? undefined}
                  meta={t(`computer.state.${session.state}`)}
                  onClick={() => api.openTab(computerKey(session.id), { dest: "companion", beside: true })}
                />
              ))}
            </div>
          </section>
        ) : null}

        <div className="companion-overview-links">
          <div className="companion-schedule-link">
            <PanelRow
              icon="calendarClock"
              title={t("companion.panel.schedules")}
              subtitle={
                nextSchedule?.nextAt
                  ? [
                      formatCompactPlanDate(locale, nextSchedule.timeZone, nextSchedule.nextAt),
                      nextSchedule.title.replace(/ \([a-z0-9-]{1,64}\)$/, ""),
                    ].join(" · ")
                  : undefined
              }
              onClick={() => setView("triggers", { companionId: companion.companionId })}
            />
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("companion.panel.newSchedule")}
              data-tip={t("companion.panel.newSchedule")}
              onClick={() =>
                openCompanionTriggerWizard(api, {
                  companionId: companion.companionId,
                  initialSource: "schedule",
                  onSaved: () => setView("triggers", { companionId: companion.companionId }),
                })
              }
            >
              <Icon name="plus" cls="sm" />
            </button>
          </div>
          <PanelRow
            icon="read"
            title={t("companion.memory")}
            meta={pendingMemConflicts.length || <Icon name="chev" cls="xs" />}
            onClick={() => openPanel("memory")}
          />
          <PanelRow
            icon="monitor"
            title={t("companion.panel.computer")}
            subtitle={t("companion.computer.openHub")}
            onClick={() => api.go("computer")}
          />
        </div>

        {recentTurns.length > 0 ? (
          <section className="companion-panel-card companion-turns-card" aria-label={t("companion.panel.history")}>
            <div className="companion-panel-card-head">
              <span className="companion-panel-card-title">
                <Icon name="history" cls="xs" />
                <span>{t("companion.panel.history")}</span>
              </span>
              <button
                type="button"
                className="companion-panel-card-link"
                aria-label={t("companion.panel.history")}
                onClick={onOpenHistory}
              >
                <span className="num">{turns.length}</span>
                <Icon name="chev" cls="xs" />
              </button>
            </div>
            <div className="companion-sec-body">
              {recentTurns.map((turn) => (
                <TurnRow key={turn.turnId} turn={turn} onOpen={() => peekRun(turn.turnId, companion.companionId)} />
              ))}
            </div>
          </section>
        ) : null}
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
  onResolve: (m: CompanionMatter) => Promise<void>;
}) {
  const t = useT();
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
              <span className="pill">{t(`companion.matter.status.${matter.status}`)}</span>
              <span className="mono">@{matter.slug}</span>
            </div>
            <div className="companion-detail-actions">
              <button type="button" className="btn sm primary" onClick={() => onFocusInTalk(matter)}>
                <Icon name="comment" cls="xs" />
                <span>{t("companion.panel.focusInTalk")}</span>
              </button>
              {matter.fileRelPath ? (
                <button type="button" className="btn sm" onClick={() => onOpenDoc(matter)}>
                  <Icon name="file" cls="xs" />
                  <span>MATTER.md</span>
                </button>
              ) : null}
              {matter.status !== "resolved" ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void onResolve(matter).finally(() => setBusy(false));
                  }}
                >
                  <Icon name="check" cls="xs" />
                  <span>{t("companion.matter.resolve")}</span>
                </button>
              ) : null}
            </div>
            <button type="button" className="link-btn companion-detail-link" onClick={() => onOpenFull(matter)}>
              {t("companion.view.matters")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function TurnRow({ turn, onOpen }: { turn: CompanionTurn; onOpen: () => void }) {
  const t = useT();
  const locale = useLocale();
  const title =
    turn.sourceKind === "internal_wake"
      ? t("companion.trigger.channel.internal_wake")
      : turn.inputPreview || turn.turnId;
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
    turn.toolCount > 0 ? t("companion.exec.tools", { n: turn.toolCount }) : "",
    dur ?? t(turnStatusKey(turn.status)),
  ].filter(Boolean);
  return (
    <PanelRow
      icon={turn.status === "failed" ? "info" : turn.status === "completed" ? "check" : "clock"}
      iconTone={tone}
      title={title}
      subtitle={subParts.join(" · ")}
      tooltip={[title, t(turnStatusKey(turn.status)), dur].filter(Boolean).join(" · ")}
      meta={formatShortWhen(turn.endedAt ?? turn.startedAt ?? turn.queuedAt, locale)}
      onClick={onOpen}
    />
  );
}

// ── Flat Tab 4: Private Memory & Friendly Watches ─────────────────────────────

function formatHumanPanelTrigger(tr: CompanionTriggerRule, t: ReturnType<typeof useT>, locale: string): string {
  let when = "";
  if (tr.source.type === "schedule") {
    when = `${cadenceText(tr.source, t, locale)} · ${tr.source.timeZone}`;
  } else if (tr.source.type === "ramulus_event") {
    when = tr.source.eventTypes.join(", ");
  } else if (tr.source.type === "filesystem") {
    when = tr.source.basePath?.trim() || tr.source.globs?.join(", ") || "";
  } else if (tr.source.type === "webhook") {
    when = `Webhook`;
  } else {
    when = `MCP · ${tr.source.serverName}`;
  }
  const quiet =
    tr.quietHoursPolicy === "silence"
      ? t("companion.triggers.humanQuietDrop")
      : tr.quietHoursPolicy === "urgent_breakthrough"
        ? t("companion.triggers.humanQuietBreak")
        : t("companion.triggers.humanQuietDefer");
  return [when.trim(), quiet.trim()].filter(Boolean).join(" · ");
}

function CompanionMemoryTriggersPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { setView, openFile } = useCompanionActions();
  const { overview, files, runs, organizeMemory, rollbackMemoryRun, resolveMemoryConflict } = useCompanionMemory(
    companion.companionId,
  );
  const {
    triggers,
    enableTrigger,
    testTrigger,
    refresh: refreshTriggers,
  } = useCompanionTriggers(companion.companionId);
  const [organizing, setOrganizing] = useState(false);

  const hotUsed = overview?.hotBytes ?? 0;
  const hotLimit = overview?.hotLimitBytes ?? 4096;
  const hotPct = Math.min(100, Math.round((hotUsed / Math.max(1, hotLimit)) * 100));
  const latestAppliedRun = runs.find((r) => r.status === "applied" && Boolean(r.snapshotId)) ?? null;
  const pendingConflicts = runs
    .filter((r) => r.status === "needs_confirmation")
    .flatMap((r) => r.conflicts.filter((c) => c.status === "pending").map((c) => ({ runId: r.runId, conflict: c })));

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

          <div className="companion-mem-budget">
            <div className="companion-mem-budget-row">
              <span className="mono">MEMORY.md</span>
              <span className="num dim">
                {hotUsed} / {hotLimit} B ({hotPct}%)
              </span>
            </div>
            <div className="companion-mem-bar">
              <div
                className="companion-mem-bar-fill"
                data-warn={hotPct >= 85 ? "true" : undefined}
                style={{ width: `${hotPct}%` }}
              />
            </div>
          </div>

          {pendingConflicts.length > 0 ? (
            <div className="companion-sec-body">
              {pendingConflicts.map(({ runId, conflict }) => (
                <div key={conflict.conflictId} className="companion-mem-conflict-mini">
                  <div className="companion-mem-conflict-mini-copy">
                    <span className="companion-mem-conflict-tag">{t("companion.panel.memoryConflictTitle")}</span>
                    <b className="ell">{conflict.title}</b>
                    <span className="dim">{conflict.summary}</span>
                  </div>
                  <div className="companion-mem-conflict-mini-acts">
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "keep_existing")}
                    >
                      {t("companion.memory.compact.keepExisting")}
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => void resolveMemoryConflict(runId, conflict.conflictId, "accept_proposed")}
                    >
                      {t("companion.memory.compact.acceptIncoming")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {latestAppliedRun ? (
            <div className="companion-mem-lastrun">
              <div className="companion-mem-lastrun-copy">
                <span className="dim">{t("companion.panel.memoryLatestRun")}</span>
                <span className="ell">{latestAppliedRun.summary}</span>
              </div>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => void rollbackMemoryRun(latestAppliedRun.runId)}
              >
                <Icon name="undo" cls="xs" />
                <span>{t("companion.panel.undoRun")}</span>
              </button>
            </div>
          ) : null}

          <div className="companion-sec-body">
            {files.length === 0 ? (
              <p className="companion-quiet-note">{t("companion.memory.emptyTitle")}</p>
            ) : (
              files
                .slice(0, 8)
                .map((f) => (
                  <PanelRow
                    key={f.relPath}
                    icon={f.tier === "hot" ? "spark" : f.pinned ? "pin" : "read"}
                    iconTone={f.secretWarning ? "error" : f.tier === "hot" ? "brand" : "muted"}
                    title={f.title || f.topic}
                    subtitle={f.summary || f.relPath}
                    meta={f.accessCount > 0 ? `${f.accessCount}×` : undefined}
                    onClick={() => openFile(f.relPath, { companionId: companion.companionId })}
                  />
                ))
            )}
          </div>

          <div className="companion-pane-toolbar is-inline">
            <button
              type="button"
              className="btn xs ghost"
              disabled={organizing}
              onClick={() => {
                setOrganizing(true);
                void organizeMemory("sweep").finally(() => setOrganizing(false));
              }}
            >
              <Icon name="spark" cls="xs" />
              <span>{t("companion.memory.compact.run")}</span>
            </button>
            <button
              type="button"
              className="btn xs"
              onClick={() => setView("workspace", { companionId: companion.companionId })}
            >
              <span>{t("companion.view.workspace")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          </div>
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

          <div className="companion-sec-body">
            {triggers.length === 0 ? (
              <p className="companion-quiet-note">{t("companion.trigger.empty")}</p>
            ) : (
              triggers.map((tr) => (
                <div key={tr.triggerId} className="companion-watch-row" data-enabled={tr.enabled ? "true" : "false"}>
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
                    <span className="ell dim">{formatHumanPanelTrigger(tr, t, locale)}</span>
                    {tr.nextRunAt ? (
                      <span className="companion-watch-next num">{formatShortWhen(tr.nextRunAt, locale)}</span>
                    ) : null}
                  </button>
                  <div className="companion-watch-row-acts">
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.panel.runNow")}
                      data-tip={t("companion.panel.runNow")}
                      onClick={() => void testTrigger(tr.triggerId)}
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
                      onClick={() => void enableTrigger(tr.triggerId, !tr.enabled)}
                    >
                      <span className="companion-pill-switch-knob" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
          <button
            type="button"
            className="companion-sec-more"
            onClick={() => setView("triggers", { companionId: companion.companionId })}
          >
            <span>{t("companion.panel.allTriggers", { n: triggers.length })}</span>
            <Icon name="chev" cls="xs" />
          </button>
        </section>
      </div>
    </div>
  );
}

// ── Files, Published Artifacts & Computer Control ─────────────────────────────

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
    loading: artifactsLoading,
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
        <button
          type="button"
          className="rctx-mark companion-rctx-av"
          data-tip={t("companion.studio.title")}
          aria-label={`${companion.name} · ${t("companion.studio.title")}`}
          onClick={() => openStudio(companion.companionId)}
        >
          <LiveCompanionAvatar
            companionId={companion.companionId}
            appearance={companion.appearance}
            state={status.pose}
            size={30}
          />
        </button>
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
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("companion.view.workspace")}
          data-tip={t("companion.view.workspace")}
          onClick={() => setView("workspace", { companionId: companion.companionId })}
        >
          <Icon name="read" cls="sm" />
        </button>
      </div>

      <CompanionFilesSubtabs
        subTab={subTab}
        visible={visible}
        artifactsCount={artifacts.length}
        onSelectFiles={() => setSubTab("files")}
        onSelectArtifacts={() => {
          setSubTab("artifacts");
          void refreshArtifacts();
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
                  <span className="muted num">{t("companion.panel.artifactsCount", { n: artifacts.length })}</span>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("companion.action.refresh")}
                    data-tip={t("companion.action.refresh")}
                    disabled={artifactsLoading}
                    onClick={() => void refreshArtifacts()}
                  >
                    <Icon name="reload" cls="xs" />
                  </button>
                </div>
                {artifactsLoading && artifacts.length === 0 ? (
                  <InspectorLoading label={t("conv.loading")} />
                ) : artifacts.length === 0 ? (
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
                        icon={companionArtifactIcon(classifyCompanionArtifactPreview(art))}
                        iconTone="brand"
                        title={art.name}
                        subtitle={[formatImageBytes(art.sizeBytes), formatShortWhen(art.createdAt, locale)]
                          .filter(Boolean)
                          .join(" · ")}
                        tooltip={`${art.name} (${art.mime})`}
                        onClick={() => setPreviewArtifact(art)}
                        actions={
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
