// Companion right sidebar (`DestDef.right`): Companion Overview (activity), Files (reused Workbench `FilesPanel`),
// and session-first Computer Control.
import "./companion-dest-styles.ts";
import {
  type ComputerIsolationMode,
  ComputerScope,
  type ComputerSession,
  defaultCompanionExecutor,
  type FileEntry,
  type CompanionArtifact,
  type CompanionDelegation,
  type CompanionMatter,
  type CompanionPublicMessage,
  type CompanionSummary,
  type CompanionTriggerRule,
  type CompanionTurn,
  companionExecutorSettings,
  companionFsWorkspaceId,
  companionPreviewText,
} from "@ramulus/core";
import { resolveCompanionPalette } from "@ramulus/companion";
import { Component, type CSSProperties, type ErrorInfo, memo, type ReactNode, useMemo, useRef, useState } from "react";
import { ComputerPermissionsCard, useComputerReadiness } from "../computer/ComputerPermissionsCard.tsx";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { saveClientFile } from "../platform-io.ts";
import { keyType } from "../shell/api.ts";
import { type Seats, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { InspectorLoading } from "../workbench/InspectorLoading.tsx";
import { computerKey, graphKey, wsAndRest } from "../workbench/keys.ts";
import { resolveModel } from "../workbench/model/composer.ts";
import { FilesPanel } from "../workbench/Right.tsx";
import { formatImageBytes } from "../workbench/rich/image-format.ts";
import { formatShortDuration, turnStatusKey } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import { classifyCompanionArtifactPreview, CompanionArtifactPreviewModal, companionArtifactIcon } from "./CompanionArtifactPreviewModal.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionStatusLabel, useCompanionStatus } from "./CompanionList.tsx";
import { CompanionPermissionCard } from "./CompanionPermissionCard.tsx";
import { CompanionWorkspacesPane } from "./CompanionWorkspacesPane.tsx";
import { attachRefToCompanionComposer } from "./companion-composer-refs.ts";
import { useCompanionComposerListening, useCompanionGaze, useTurnCelebrate } from "./companion-motion.ts";
import {
  toCompanionRef,
  usePatReaction,
  useCompanionActions,
  useCompanionArtifacts,
  useCompanionDelegations,
  useCompanionMatters,
  useCompanionPendingQuestions,
  useCompanionPermissions,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTriggers,
  useCompanionTurns,
  useCompanionWorkers,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

const EMPTY_COMPUTER_SESSIONS: readonly ComputerSession[] = [];
const COMPUTER_ISOLATION_MODES: readonly ComputerIsolationMode[] = [
  "smart",
  "virtual_display",
  "background_only",
  "allow_foreground",
];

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

const COMPANION_RIGHT_TAB_ORDER = ["activity", "workspaces", "files", "computer"] as const;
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
  const activeTab = (
    tab === "workspaces" || tab === "files" || tab === "computer" ? tab : "activity"
  ) as (typeof COMPANION_RIGHT_TAB_ORDER)[number];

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
            key: "activity",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:activity`}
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
          {
            key: "computer",
            render: () => (
              <PanelErrorBoundary
                key={`${companion.companionId}:computer`}
                title={t("companion.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <CompanionComputerPane key={companion.companionId} companion={companion} />
              </PanelErrorBoundary>
            ),
          },
        ]}
      />
    </div>
  );
});

// ── Shared right-sidebar primitives ───────────────────────────────────────────

function PanelSection({
  title,
  count,
  tone,
  defaultOpen = true,
  actions,
  children,
}: {
  title: string;
  count?: number;
  tone?: "attention" | "working";
  defaultOpen?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="companion-sec" data-tone={tone}>
      <div className="companion-sec-head">
        <button type="button" className="companion-sec-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="companion-sec-title">{title}</span>
          {count !== undefined ? <span className="companion-sec-count num">{count}</span> : null}
          <span className="companion-sec-chev" data-open={open ? "true" : undefined} aria-hidden="true">
            <Icon name="chev" cls="xs" />
          </span>
        </button>
        {actions ? <span className="companion-sec-acts">{actions}</span> : null}
      </div>
      <SidebarCollapse open={open}>
        <div className="companion-sec-body">{children}</div>
      </SidebarCollapse>
    </section>
  );
}

function PanelRow({
  icon,
  iconTone,
  spinning = false,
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
  spinning?: boolean | undefined;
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
      {spinning ? <span className="companion-orow-spin" /> : <Icon name={icon} cls="xs" />}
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

function formatClock(ts: number, locale: string): string {
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.toLocaleDateString(locale, { month: "short", day: "numeric" })} ${time}`;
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
  const { turns } = useCompanionTurns(companion.companionId, 40);
  const { delegations, replyDelegation } = useCompanionDelegations(companion.companionId);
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
      <DelegationDetailPane
        del={del}
        onBack={() => setRoute({ kind: "overview" })}
        onReply={async (delegationId, text) => {
          const res = await replyDelegation(delegationId, text);
          if (!res.error) setRoute({ kind: "overview" });
          return res;
        }}
      />
    );
  }

  if (route.kind === "matter") {
    const matter = matters.find((m) => m.matterId === route.matterId) ?? null;
    return (
      <MatterDetailPane
        matter={matter}
        onBack={() => setRoute({ kind: "overview" })}
        onFocusInTalk={(m) => {
          openMatter(m.slug);
          setView("talk", { companionId: companion.companionId });
        }}
        onOpenFull={(m) => {
          openMatter(m.slug);
          setView("matters", { companionId: companion.companionId });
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
      turns={turns}
      questions={questions}
      onOpenHistory={() => setRoute({ kind: "history" })}
      onOpenQuestion={(messageId) => setRoute({ kind: "question", messageId })}
      onOpenDelegation={(delegationId) => setRoute({ kind: "delegation", delegationId })}
      onOpenMatter={(matterId) => setRoute({ kind: "matter", matterId })}
    />
  );
}

function CompanionHeroCard({
  companion,
  hostName,
  showHost,
  runtimeLabel,
}: {
  companion: CompanionSummary;
  hostName: string;
  showHost: boolean;
  runtimeLabel: string;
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
  const heroCardRef = useRef<HTMLElement>(null);
  useCompanionGaze(heroCardRef, true);
  const isListening = useCompanionComposerListening(companion.companionId);
  const isCelebrating = useTurnCelebrate(status.tone === "working", status.tone === "ready");
  const heroPose =
    status.tone === "ready"
      ? isCelebrating
        ? "celebrate"
        : isListening && status.pose === "idle"
          ? "listening"
          : status.pose
      : status.pose;
  const palette = resolveCompanionPalette(companion.appearance);
  const isPaused = companion.status === "paused";
  const metaParts = [runtimeLabel, showHost ? hostName : ""].filter(Boolean);

  return (
    <section
      ref={heroCardRef}
      className="companion-hero-card"
      style={{ "--companion-tint": palette.coat, "--companion-tint-2": palette.accent } as CSSProperties}
      aria-label={companion.name}
    >
      <div className="companion-hero-top">
        <button
          type="button"
          className={`companion-hero-face${status.live ? " is-live" : ""}`}
          data-tone={status.tone}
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
            state={heroPose}
            size={50}
            patted={patted}
            patTier={patTier}
            squished={squished}
            motion="hero"
          />
        </button>

        <div className="companion-hero-id">
          <div className="companion-hero-name-row">
            <b className="ell">{companion.name}</b>
            <CompanionStatusLabel status={status} className="companion-hero-status" />
          </div>
          {metaParts.length > 0 ? (
            <span className="companion-hero-sub ell" title={metaParts.join(" · ")}>
              {metaParts.join(" · ")}
            </span>
          ) : (
            <span className="companion-hero-sub ell">{hostName || t("companion.panel.idle")}</span>
          )}
        </div>
      </div>

      {bubble ? (
        <div className="companion-pat-bubble is-hero" role="status" aria-live="polite">
          {bubble}
        </div>
      ) : null}

      <div className="companion-hero-actions">
        <button type="button" className="companion-hero-btn" onClick={() => openStudio(companion.companionId)}>
          <Icon name="palette" cls="xs" />
          <span className="ell">{t("companion.studio.title")}</span>
        </button>
        <button type="button" className="companion-hero-btn" onClick={() => setView("settings", { companionId: companion.companionId })}>
          <Icon name="sliders" cls="xs" />
          <span className="ell">{t("companion.settings")}</span>
        </button>
        {isPaused ? (
          <button
            type="button"
            className="companion-hero-btn is-accent"
            aria-label={t("companion.enableNow")}
            data-tip={t("companion.enableNow")}
            onClick={() => void resumeCompanion(companion.companionId)}
          >
            <Icon name="play" cls="xs" />
          </button>
        ) : companion.status !== "archived" ? (
          <button
            type="button"
            className="companion-hero-btn is-icon"
            aria-label={t("companion.status.paused")}
            data-tip={t("companion.status.paused")}
            onClick={() => void pauseCompanion(companion.companionId)}
          >
            <Icon name="pause" cls="xs" />
          </button>
        ) : null}
      </div>
    </section>
  );
}

function BentoTile({
  icon,
  tone,
  title,
  subtitle,
  count,
  onClick,
}: {
  icon: IconName;
  tone?: "brand" | "attention" | "working" | "ok" | undefined;
  title: string;
  subtitle: string;
  count?: number | undefined;
  onClick: () => void;
}) {
  return (
    <button type="button" className="companion-bento-tile" data-tone={tone} onClick={onClick}>
      <div className="companion-bento-top">
        <span className="companion-bento-ic" aria-hidden="true">
          <Icon name={icon} cls="xs" />
        </span>
        {count !== undefined && count > 0 ? <span className="companion-bento-count num">{count}</span> : null}
      </div>
      <div className="companion-bento-copy">
        <b className="ell">{title}</b>
        <span className="ell">{subtitle}</span>
      </div>
    </button>
  );
}

function ActivityOverview({
  companion,
  turns,
  questions,
  onOpenHistory,
  onOpenQuestion,
  onOpenDelegation,
  onOpenMatter,
}: {
  companion: CompanionSummary;
  turns: readonly CompanionTurn[];
  questions: readonly CompanionPublicMessage[];
  onOpenHistory: () => void;
  onOpenQuestion: (messageId: string) => void;
  onOpenDelegation: (delegationId: string) => void;
  onOpenMatter: (matterId: string) => void;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { setView, openMatter, peekRun } = useCompanionActions();
  const { hostGroups } = useCompanionsDirectory();
  const { activeTurn, cancelTurn } = useCompanionTurns(companion.companionId, 40);
  const { workers, stopWorker, archiveWorker } = useCompanionWorkers(companion.companionId);
  const { delegations, cancelDelegation } = useCompanionDelegations(companion.companionId);
  const { activeMatters, matters, resolveMatter } = useCompanionMatters(companion.companionId);
  const { triggers, enableTrigger, testTrigger } = useCompanionTriggers(companion.companionId);
  const { permissions, answerPermission } = useCompanionPermissions(companion.companionId);
  const runtimeLabel = useCompanionEffectiveRuntimeLabel(companion);

  const hostName = hostGroups.find((g) => g.hostId === companion.hostId)?.hostName ?? "";
  const showHost = hostGroups.length > 1;
  const hostCompanionDefaults = useHostTree((s) => s.companionDefaults);
  const companionConfigBindings = useHostTree((s) => s.companionConfigs?.[companion.companionId]?.libraryBindings);
  const enabledCapsCount = useMemo(() => {
    const merged = new Map<string, "enable" | "disable">();
    for (const b of hostCompanionDefaults?.libraryBindings ?? []) merged.set(b.entryId, b.mode);
    for (const b of companionConfigBindings ?? []) merged.set(b.entryId, b.mode);
    let n = 0;
    for (const mode of merged.values()) {
      if (mode === "enable") n += 1;
    }
    return n;
  }, [hostCompanionDefaults?.libraryBindings, companionConfigBindings]);

  const waiting = delegations.filter((d) => d.status === "needs_input");
  const liveDelegations = delegations.filter(
    (d) => d.status === "pending_delivery" || d.status === "accepted" || d.status === "running",
  );
  const liveWorkers = workers.filter((w) => w.status === "running" || w.status === "queued" || w.status === "idle");
  const openMatters = activeMatters.filter((m) => m.status === "active" || m.status === "blocked");

  const sortedTriggers = useMemo(
    () =>
      [...triggers].sort((a, b) => {
        const aBad = a.health !== "ready" ? 0 : a.enabled ? 1 : 2;
        const bBad = b.health !== "ready" ? 0 : b.enabled ? 1 : 2;
        if (aBad !== bBad) return aBad - bBad;
        return (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER);
      }),
    [triggers],
  );
  const enabledTriggers = triggers.filter((tr) => tr.enabled);
  const shownTriggers = sortedTriggers.slice(0, 4);
  const recentTurns = turns.slice(0, 4);

  const needsCount = permissions.length + questions.length + waiting.length;
  const progressCount = (activeTurn ? 1 : 0) + liveWorkers.length + liveDelegations.length;

  const openGraph = (coordinationId: string | null) => {
    if (coordinationId) api.openTab(graphKey(coordinationId), { dest: "companion", beside: true });
  };

  const openMatterMenu = (m: CompanionMatter, anchor: HTMLElement, point?: { x: number; y: number }) => {
    api.overlays.menu(
      anchor,
      [
        {
          label: t("companion.panel.focusInTalk"),
          icon: "comment",
          run: () => {
            openMatter(m.slug);
            setView("talk", { companionId: companion.companionId });
          },
        },
        {
          label: t("companion.matter.resolve"),
          icon: "check",
          run: () => void resolveMatter(m.matterId),
        },
        ...(m.coordinationId
          ? [{ label: t("companion.matter.openGraph"), icon: "diagram" as const, run: () => openGraph(m.coordinationId) }]
          : []),
        { sep: true },
        {
          label: t("companion.view.matters"),
          icon: "goal",
          run: () => {
            openMatter(m.slug);
            setView("matters", { companionId: companion.companionId });
          },
        },
      ],
      point ? { point } : { align: "end" },
    );
  };

  const openTriggerMenu = (tr: CompanionTriggerRule, anchor: HTMLElement, point?: { x: number; y: number }) => {
    api.overlays.menu(
      anchor,
      [
        { label: t("companion.panel.runNow"), icon: "play", run: () => void testTrigger(tr.triggerId) },
        {
          label: tr.enabled ? t("companion.status.paused") : t("companion.enableNow"),
          icon: tr.enabled ? "pause" : "play",
          run: () => void enableTrigger(tr.triggerId, !tr.enabled),
        },
        { sep: true },
        { label: t("companion.view.triggers"), icon: "bolt", run: () => setView("triggers", { companionId: companion.companionId }) },
      ],
      point ? { point } : { align: "end" },
    );
  };

  return (
    <div className="companion-activity">
      <div className="companion-activity-body">
        <CompanionHeroCard companion={companion} hostName={hostName} showHost={showHost} runtimeLabel={runtimeLabel} />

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
              {waiting.map((del) => (
                <PanelRow
                  key={del.delegationId}
                  icon="comment"
                  iconTone="attention"
                  title={del.title}
                  tooltip={del.needsInputPrompt ?? del.title}
                  onClick={() => onOpenDelegation(del.delegationId)}
                  actions={
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenDelegation(del.delegationId);
                      }}
                    >
                      {t("companion.panel.handle")}
                    </button>
                  }
                />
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
                  spinning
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
                  spinning={w.status === "running"}
                  title={w.title}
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
                <PanelRow
                  key={d.delegationId}
                  icon="reply"
                  iconTone="working"
                  spinning={d.status === "running"}
                  title={d.title}
                  meta={t(`companion.delegate.status.${d.status}`)}
                  onClick={d.coordinationId ? () => openGraph(d.coordinationId) : undefined}
                  actions={
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.delegate.cancel")}
                      data-tip={t("companion.delegate.cancel")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void cancelDelegation(d.delegationId);
                      }}
                    >
                      <Icon name="stop" cls="xs" />
                    </button>
                  }
                />
              ))}
            </div>
          </section>
        ) : null}

        <nav className="companion-bento" aria-label={t("companion.space")}>
          <BentoTile
            icon="goal"
            tone={openMatters.some((m) => m.status === "blocked") ? "attention" : "brand"}
            title={t("companion.view.matters")}
            subtitle={
              openMatters.length > 0 ? t("companion.panel.bentoActive", { n: openMatters.length }) : t("companion.panel.bentoEmpty")
            }
            count={openMatters.length}
            onClick={() => setView("matters", { companionId: companion.companionId })}
          />
          <BentoTile
            icon="bolt"
            tone={enabledTriggers.length > 0 ? "working" : undefined}
            title={t("companion.view.triggers")}
            subtitle={
              enabledTriggers.length > 0
                ? t("companion.panel.bentoEnabled", { n: enabledTriggers.length })
                : t("companion.panel.bentoEmpty")
            }
            count={enabledTriggers.length}
            onClick={() => setView("triggers", { companionId: companion.companionId })}
          />
          <BentoTile
            icon="read"
            tone="ok"
            title={t("companion.memory")}
            subtitle={t("companion.panel.bentoMemorySub")}
            onClick={() => setView("workspace", { companionId: companion.companionId })}
          />
          <BentoTile
            icon="context"
            tone="brand"
            title={t("rail.library")}
            subtitle={
              enabledCapsCount > 0
                ? t("companion.panel.bentoMarketConnected", { n: enabledCapsCount })
                : t("companion.panel.bentoMarketSub")
            }
            count={enabledCapsCount}
            onClick={() => api.go("library")}
          />
        </nav>

        {openMatters.length > 0 ? (
          <PanelSection
            title={t("companion.panel.matters")}
            count={openMatters.length}
            actions={
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("companion.panel.newMatter")}
                data-tip={t("companion.panel.newMatter")}
                onClick={() => setView("matters", { companionId: companion.companionId })}
              >
                <Icon name="plus" cls="xs" />
              </button>
            }
          >
            {openMatters.slice(0, 4).map((m) => (
              <PanelRow
                key={m.matterId}
                icon="goal"
                iconTone={m.status === "blocked" ? "attention" : "brand"}
                title={m.title}
                meta={m.status === "blocked" ? t("companion.matter.status.blocked") : undefined}
                onClick={() => onOpenMatter(m.matterId)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMatterMenu(m, e.currentTarget, { x: e.clientX, y: e.clientY });
                }}
                actions={
                  <>
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("companion.matter.resolve")}
                      data-tip={t("companion.matter.resolve")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void resolveMatter(m.matterId);
                      }}
                    >
                      <Icon name="check" cls="xs" />
                    </button>
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("common.more")}
                      onClick={(e) => {
                        e.stopPropagation();
                        openMatterMenu(m, e.currentTarget);
                      }}
                    >
                      <Icon name="more" cls="xs" />
                    </button>
                  </>
                }
              />
            ))}
            {matters.length > 4 ? (
              <button type="button" className="companion-sec-more" onClick={() => setView("matters", { companionId: companion.companionId })}>
                <span>{t("companion.panel.allMatters", { n: matters.length })}</span>
                <Icon name="chev" cls="xs" />
              </button>
            ) : null}
          </PanelSection>
        ) : null}

        {shownTriggers.length > 0 ? (
          <PanelSection
            title={t("companion.panel.upcoming")}
            count={sortedTriggers.length}
            defaultOpen={openMatters.length === 0}
            actions={
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("companion.panel.newTrigger")}
                data-tip={t("companion.panel.newTrigger")}
                onClick={() => setView("triggers", { companionId: companion.companionId })}
              >
                <Icon name="plus" cls="xs" />
              </button>
            }
          >
            {shownTriggers.map((tr) => {
              const unhealthy = tr.health !== "ready";
              const dimmed = !tr.enabled && !unhealthy;
              const meta = unhealthy
                ? t(`companion.trigger.health.${tr.health}`)
                : tr.nextRunAt
                  ? formatShortWhen(tr.nextRunAt, locale)
                  : dimmed
                    ? t("companion.status.paused")
                    : undefined;
              return (
                <PanelRow
                  key={tr.triggerId}
                  icon={unhealthy ? "info" : dimmed ? "pause" : tr.source.type === "schedule" ? "clock" : "bolt"}
                  iconTone={unhealthy ? "error" : dimmed ? "muted" : undefined}
                  dimmed={dimmed}
                  title={tr.title}
                  tooltip={
                    tr.healthReason ?? (tr.nextRunAt ? `${tr.title} · ${formatClock(tr.nextRunAt, locale)}` : tr.title)
                  }
                  meta={meta}
                  onClick={() => setView("triggers", { companionId: companion.companionId })}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openTriggerMenu(tr, e.currentTarget, { x: e.clientX, y: e.clientY });
                  }}
                  actions={
                    <>
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("companion.panel.runNow")}
                        data-tip={t("companion.panel.runNow")}
                        onClick={(e) => {
                          e.stopPropagation();
                          void testTrigger(tr.triggerId);
                        }}
                      >
                        <Icon name="play" cls="xs" />
                      </button>
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("common.more")}
                        onClick={(e) => {
                          e.stopPropagation();
                          openTriggerMenu(tr, e.currentTarget);
                        }}
                      >
                        <Icon name="more" cls="xs" />
                      </button>
                    </>
                  }
                />
              );
            })}
            {triggers.length > 4 ? (
              <button type="button" className="companion-sec-more" onClick={() => setView("triggers", { companionId: companion.companionId })}>
                <span>{t("companion.panel.allTriggers", { n: triggers.length })}</span>
                <Icon name="chev" cls="xs" />
              </button>
            ) : null}
          </PanelSection>
        ) : null}

        <section className="companion-panel-card companion-turns-card" aria-label={t("companion.panel.history")}>
          <div className="companion-panel-card-head">
            <span className="companion-panel-card-title">
              <Icon name="history" cls="xs" />
              <span>{t("companion.panel.history")}</span>
            </span>
            {turns.length > 0 ? (
              <button type="button" className="companion-panel-card-link" onClick={onOpenHistory}>
                <span className="num">{turns.length}</span>
                <Icon name="chev" cls="xs" />
              </button>
            ) : null}
          </div>
          {recentTurns.length === 0 ? (
            <p className="companion-quiet-note">{t("companion.panel.noTurnsYet")}</p>
          ) : (
            <div className="companion-sec-body">
              {recentTurns.map((turn) => (
                <TurnRow key={turn.turnId} turn={turn} onOpen={() => peekRun(turn.turnId, companion.companionId)} />
              ))}
            </div>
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

function DelegationDetailPane({
  del,
  onBack,
  onReply,
}: {
  del: CompanionDelegation | null;
  onBack: () => void;
  onReply: (delegationId: string, text: string) => Promise<{ error: string | null }>;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = () => {
    if (!del) return;
    const text = draft.trim();
    if (!text) return;
    setBusy(true);
    void onReply(del.delegationId, text)
      .then((res) => {
        if (!res.error) setDraft("");
      })
      .finally(() => setBusy(false));
  };
  return (
    <div className="companion-page">
      <PageBar title={del?.title ?? t("companion.panel.needsYou")} onBack={onBack} />
      <div className="companion-page-body companion-detail-pane">
        {!del ? (
          <p className="companion-quiet-note">{t("companion.panel.allClear")}</p>
        ) : (
          <>
            <div className="companion-detail-meta">
              <span>{t(`companion.delegate.mode.${del.transportMode}`)}</span>
            </div>
            {del.needsInputPrompt ? <p className="companion-detail-prose">{del.needsInputPrompt}</p> : null}
            <form
              className="companion-reply"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <input
                className="input"
                placeholder={t("companion.delegate.reply")}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <button
                type="submit"
                className="companion-reply-send"
                aria-label={t("companion.delegate.reply")}
                disabled={!draft.trim() || busy}
              >
                {busy ? <span className="spin" /> : <Icon name="arrowUp" cls="sm" />}
              </button>
            </form>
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
      spinning={turn.status === "running"}
      title={turn.inputPreview || turn.turnId}
      subtitle={subParts.join(" · ")}
      tooltip={[turn.inputPreview || turn.turnId, t(turnStatusKey(turn.status)), dur].filter(Boolean).join(" · ")}
      meta={formatShortWhen(turn.endedAt ?? turn.startedAt ?? turn.queuedAt, locale)}
      onClick={onOpen}
    />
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
  const { artifacts, loading: artifactsLoading, refresh: refreshArtifacts } = useCompanionArtifacts(companion.companionId);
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
    try {
      if (!api.host.client.companion) return;
      const blob = await api.host.client.companion.artifact(companion.companionId, art.artifactId, { variant: "full" });
      await saveClientFile({ blob, filename: art.name, mimeType: art.mime }, api.platform);
      api.overlays.toast(t("companion.artifact.saved", { name: art.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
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
          <CompanionAvatar appearance={companion.appearance} state={status.pose} size={30} />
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

// ── Computer Control Pane (Session-First Live Thumbnails, Single Toggle & Quiet Setup) ──

/** Theme-aware mini desktop screen vignette for active Computer sessions. */
function ComputerSessionThumb({ state }: { state: ComputerSession["state"] }) {
  const tone =
    state === "handoff_waiting" || state === "human_control"
      ? "attention"
      : state === "agent_acting"
        ? "working"
        : state === "stopped"
          ? "error"
          : "ready";
  return (
    <span className="companion-comp-thumb" data-tone={tone} aria-hidden="true">
      <span className="companion-comp-thumb-dots">
        <span />
        <span />
        <span />
      </span>
      <span className="companion-comp-thumb-canvas">
        <span className="companion-comp-thumb-line is-accent" />
        <span className="companion-comp-thumb-line is-wide" />
        <span className="companion-comp-thumb-line is-short" />
      </span>
      <span className={`companion-comp-thumb-led${state === "agent_acting" ? " is-live" : ""}`} />
    </span>
  );
}

function CompanionComputerPane({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const { config, refresh } = useSelectedCompanionConfig(companion.companionId);
  const { configure } = useCompanionActions();
  const readiness = useComputerReadiness();
  const computerSessions = useHostTree((s) => s.computerSessions ?? EMPTY_COMPUTER_SESSIONS);
  const [busy, setBusy] = useState(false);
  const [sessionBusyId, setSessionBusyId] = useState<string | null>(null);

  const scope = config?.computerScope ?? null;
  const activeSessions = useMemo(() => computerSessions.filter((s) => s.state !== "closed"), [computerSessions]);

  const updateScope = async (next: ComputerScope | null) => {
    setBusy(true);
    try {
      const res = await configure(companion.companionId, { computerScope: next });
      if (!res.error) {
        triggerHaptic(api.platform, api.ui, "selection");
        api.overlays.toast(t(next ? "companion.computer.scopeEnabled" : "companion.computer.scopeDisabled"), { kind: "ok" });
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const openSession = (sess: ComputerSession) => {
    api.openTab(computerKey(sess.id), { dest: "companion", beside: true });
  };

  const takeOver = async (sess: ComputerSession) => {
    if (sessionBusyId) return;
    setSessionBusyId(sess.id);
    try {
      await api.host.client.computer?.takeControl(sess.id);
      openSession(sess);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSessionBusyId(null);
    }
  };

  const handBack = async (sess: ComputerSession) => {
    if (sessionBusyId) return;
    setSessionBusyId(sess.id);
    try {
      if (sess.handoff) {
        await api.host.client.computer?.resumeHandoff(sess.id, { handoffId: sess.handoff.handoffId });
        api.overlays.toast(t("computer.card.handoffResolved"), { kind: "ok" });
      } else if (sess.controller.leaseId) {
        await api.host.client.computer?.releaseControl(sess.id, sess.controller.leaseId);
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSessionBusyId(null);
    }
  };

  const emergencyStop = async (sess: ComputerSession) => {
    if (sessionBusyId) return;
    setSessionBusyId(sess.id);
    try {
      await api.host.client.computer?.emergencyStop(sess.id, "companion_panel_emergency_stop");
      api.overlays.toast(t("computer.emergencyStopped"), { kind: "err" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSessionBusyId(null);
    }
  };

  const heroTone = !scope ? "off" : readiness.needsAttention ? "attention" : "ready";
  const heroSubtitle = !scope
    ? t("companion.cfg.toggleOff")
    : readiness.needsAttention
      ? t(readiness.restartRequired ? "companion.computer.perm.refreshRuntime" : "companion.computer.perm.needsSetup")
      : `${t("companion.computer.perm.readyBadge")} · ${t(`companion.computer.mode.${scope.isolationMode}`)}`;

  return (
    <div className="companion-activity companion-computer-pane">
      <div className="companion-activity-body">
        {activeSessions.length > 0 ? (
          <section className="companion-comp-section" aria-label={t("companion.computer.sessionsTitle")}>
            <div className="companion-comp-sec-head">
              <span>{t("companion.computer.sessionsTitle")}</span>
              <span className="companion-sec-count num">{activeSessions.length}</span>
            </div>
            <div className="companion-computer-sessions">
              {activeSessions.map((sess) => {
                const isHandoff = sess.state === "handoff_waiting";
                const isHuman = sess.state === "human_control";
                const isActing = sess.state === "agent_acting";
                const sessBusy = sessionBusyId === sess.id;
                return (
                  <article
                    key={sess.id}
                    className={`companion-comp-sess${isHandoff ? " is-handoff" : isActing ? " is-acting" : ""}`}
                  >
                    <button
                      type="button"
                      className="companion-comp-sess-hit"
                      onClick={() => openSession(sess)}
                      aria-label={`${sess.target.label} · ${t("companion.computer.watch")}`}
                    >
                      <ComputerSessionThumb state={sess.state} />
                      <span className="companion-comp-sess-copy">
                        <span className="companion-comp-sess-title ell">{sess.target.label}</span>
                        {sess.target.detail ? (
                          <span className="companion-comp-sess-sub ell">{sess.target.detail}</span>
                        ) : null}
                        <span className="companion-comp-sess-status">
                          <span className={`pill${isHandoff ? " att" : isActing ? " brand" : isHuman ? " ok" : ""}`}>
                            {t(`computer.state.${sess.state}`)}
                          </span>
                        </span>
                      </span>
                      <Icon name="chev" cls="xs companion-comp-sess-chev" />
                    </button>

                    {sess.handoff?.reason ? <p className="companion-comp-handoff-callout">{sess.handoff.reason}</p> : null}

                    <div className="companion-comp-sess-bar">
                      {isHandoff ? (
                        <button
                          type="button"
                          className="btn xs primary"
                          disabled={sessBusy}
                          onClick={() => void takeOver(sess)}
                        >
                          <Icon name="hand" cls="xs" />
                          <span>{t("computer.mode.takeOver")}</span>
                        </button>
                      ) : (
                        <button type="button" className="btn xs primary" onClick={() => openSession(sess)}>
                          <Icon name="inspect" cls="xs" />
                          <span>{t("companion.computer.watch")}</span>
                        </button>
                      )}
                      {isHuman && (sess.handoff || sess.controller.leaseId) ? (
                        <button
                          type="button"
                          className="btn xs"
                          disabled={sessBusy}
                          onClick={() => void handBack(sess)}
                        >
                          <Icon name="play" cls="xs" />
                          <span>{t("computer.card.handBack")}</span>
                        </button>
                      ) : !isHandoff ? (
                        <button
                          type="button"
                          className="btn xs"
                          disabled={sessBusy}
                          onClick={() => void takeOver(sess)}
                        >
                          <Icon name="hand" cls="xs" />
                          <span>{t("computer.mode.takeOver")}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ibtn sm danger companion-comp-stop-btn"
                        disabled={sessBusy}
                        aria-label={t("computer.mode.emergencyStop")}
                        data-tip={t("computer.mode.emergencyStop")}
                        onClick={() => void emergencyStop(sess)}
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        ) : null}

        {!config ? (
          <InspectorLoading label={t("conv.loading")} />
        ) : (
          <section className="companion-panel-card companion-comp-hero" data-tone={heroTone} aria-label={t("companion.panel.computer")}>
            <div className="companion-comp-hero-head">
              <span className="companion-comp-hero-ic" data-tone={heroTone} aria-hidden="true">
                <Icon name="monitor" cls="sm" />
              </span>
              <div className="companion-comp-hero-copy">
                <b>{t("companion.computer.scopeTitle")}</b>
                <span className="companion-comp-hero-sub" data-tone={heroTone}>
                  {heroSubtitle}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                className="switch companion-comp-switch"
                aria-checked={Boolean(scope)}
                aria-label={t("companion.computer.scopeTitle")}
                disabled={busy || !config}
                onClick={() =>
                  void updateScope(
                    scope ? null : ComputerScope.parse({ isolationMode: "smart", blockPasswordFields: true }),
                  )
                }
              />
            </div>

            {!scope ? <p className="companion-quiet-note">{t("companion.computer.scopeDesc")}</p> : null}

            {scope ? (
              <>
                <div className="companion-comp-hero-acts">
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={readiness.driverUnavailable}
                    onClick={() => void import("../computer/ComputerWizard.tsx").then((m) => m.openComputerWizard(api))}
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("companion.computer.newSession")}</span>
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => api.go("computer")}>
                    <Icon name="monitor" cls="xs" />
                    <span>{t("companion.computer.openHub")}</span>
                  </button>
                </div>

                <Disclosure
                  variant="card"
                  className="companion-comp-mode-disc"
                  summary={
                    <span className="companion-comp-mode-summary">
                      <span>{t("companion.computer.isolationMode")}</span>
                      <span className="pill">{t(`companion.computer.mode.${scope.isolationMode}`)}</span>
                    </span>
                  }
                >
                  <div className="companion-comp-mode-body">
                    <fieldset className="seg companion-computer-seg" aria-label={t("companion.computer.isolationMode")}>
                      {COMPUTER_ISOLATION_MODES.map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          disabled={busy}
                          aria-pressed={scope.isolationMode === mode}
                          onClick={() => void updateScope({ ...scope, isolationMode: mode })}
                        >
                          {t(`companion.computer.mode.${mode}`)}
                        </button>
                      ))}
                    </fieldset>
                    <p className="companion-comp-mode-hint">{t(`companion.computer.modeDesc.${scope.isolationMode}`)}</p>
                  </div>
                </Disclosure>
              </>
            ) : (
              <div className="companion-computer-footer">
                <button type="button" className="btn xs ghost" onClick={() => api.go("computer")}>
                  <Icon name="monitor" cls="xs" />
                  <span>{t("companion.computer.openHub")}</span>
                </button>
              </div>
            )}
          </section>
        )}

        {scope || readiness.needsAttention ? <ComputerPermissionsCard compact hideWhenReady /> : null}
      </div>
    </div>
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
      <fieldset ref={thumb.trackRef} className="seg companion-panel-subtabs-seg" aria-label={t("companion.panel.files")}>
        <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        <button ref={thumb.setItemRef("files")} type="button" aria-pressed={subTab === "files"} onClick={onSelectFiles}>
          <Icon name="folder" cls="xs" />
          <span>{t("companion.panel.workspaceFiles")}</span>
        </button>
        <button
          ref={thumb.setItemRef("artifacts")}
          type="button"
          aria-pressed={subTab === "artifacts"}
          onClick={onSelectArtifacts}
        >
          <Icon name="file" cls="xs" />
          <span>{t("companion.panel.artifacts")}</span>
          {artifactsCount > 0 ? <span className="companion-seg-count num">{artifactsCount}</span> : null}
        </button>
      </fieldset>
    </div>
  );
}
