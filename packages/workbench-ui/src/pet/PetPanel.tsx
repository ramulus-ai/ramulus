// Pet right sidebar (`DestDef.right`): Companion Overview (activity), Files (reused Workbench `FilesPanel`),
// and session-first Computer Control.
import "./pet-dest-styles.ts";
import {
  type ComputerIsolationMode,
  ComputerScope,
  type ComputerSession,
  defaultPetExecutor,
  type FileEntry,
  type PetArtifact,
  type PetDelegation,
  type PetMatter,
  type PetPublicMessage,
  type PetSummary,
  type PetTriggerRule,
  type PetTurn,
  petExecutorSettings,
  petFsWorkspaceId,
  petPreviewText,
} from "@ramulus/core";
import { resolvePetPalette } from "@ramulus/pet";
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
import { openPetViewTab } from "./keys.ts";
import { classifyPetArtifactPreview, PetArtifactPreviewModal, petArtifactIcon } from "./PetArtifactPreviewModal.tsx";
import { PetAvatar } from "./PetAvatar.tsx";
import { PetStatusLabel, usePetStatus } from "./PetList.tsx";
import { PetPermissionCard } from "./PetPermissionCard.tsx";
import { PetWorkspacesPane } from "./PetWorkspacesPane.tsx";
import { attachRefToPetComposer } from "./pet-composer-refs.ts";
import { usePetComposerListening, usePetGaze, useTurnCelebrate } from "./pet-motion.ts";
import {
  toPetRef,
  usePatReaction,
  usePetActions,
  usePetArtifacts,
  usePetDelegations,
  usePetMatters,
  usePetPendingQuestions,
  usePetPermissions,
  usePetSummary,
  usePetsDirectory,
  usePetTriggers,
  usePetTurns,
  usePetWorkers,
  useSelectedPetConfig,
} from "./use-pet.ts";

const EMPTY_COMPUTER_SESSIONS: readonly ComputerSession[] = [];
const COMPUTER_ISOLATION_MODES: readonly ComputerIsolationMode[] = [
  "smart",
  "virtual_display",
  "background_only",
  "allow_foreground",
];

function useActivePet(): PetSummary | null {
  const { selectedPet, primaryPet } = usePetsDirectory();
  return selectedPet ?? primaryPet;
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
        <div className="pet-activity">
          <div className="pet-activity-body">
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

const PET_RIGHT_TAB_ORDER = ["activity", "workspaces", "files", "computer"] as const;
const PET_FILES_SUBTAB_ORDER = ["files", "artifacts"] as const;

export const PetPanel = memo(function PetPanel({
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
  const pet = useActivePet();

  if (!pet) {
    return (
      <EmptyState
        surface="rail"
        scene="pet-companion"
        title={t("pet.empty.rightTitle")}
        body={t("pet.empty.rightBody")}
      />
    );
  }

  const wsId = petFsWorkspaceId(pet.petId);
  const activeFilePath =
    activeKey && keyType(activeKey) === "file" && wsAndRest(activeKey).ws === wsId ? wsAndRest(activeKey).rest : null;
  const activeTab = (
    tab === "workspaces" || tab === "files" || tab === "computer" ? tab : "activity"
  ) as (typeof PET_RIGHT_TAB_ORDER)[number];

  return (
    <div className="rb-wb pet-panel">
      <KeepAlivePanels
        activeKey={activeTab}
        order={PET_RIGHT_TAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        panelClassName="rb-pane"
        entries={[
          {
            key: "activity",
            render: () => (
              <PanelErrorBoundary
                key={`${pet.petId}:activity`}
                title={t("pet.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <PetActivity key={pet.petId} pet={pet} />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "workspaces",
            className: "pet-files-pane",
            render: (panelVisible) => (
              <PanelErrorBoundary
                key={`${pet.petId}:workspaces`}
                title={t("pet.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <PetWorkspacesPane
                  key={pet.petId}
                  pet={pet}
                  activeKey={activeKey}
                  overlay={seat !== "dock"}
                  visible={panelVisible}
                />
              </PanelErrorBoundary>
            ),
          },
          {
            key: "files",
            className: "pet-files-pane",
            render: (panelVisible) => (
              <PanelErrorBoundary
                key={`${pet.petId}:files`}
                title={t("pet.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <PetFilesView
                  key={pet.petId}
                  pet={pet}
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
                key={`${pet.petId}:computer`}
                title={t("pet.panel.errorTitle")}
                retryLabel={t("common.retry")}
              >
                <PetComputerPane key={pet.petId} pet={pet} />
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
    <section className="pet-sec" data-tone={tone}>
      <div className="pet-sec-head">
        <button type="button" className="pet-sec-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="pet-sec-title">{title}</span>
          {count !== undefined ? <span className="pet-sec-count num">{count}</span> : null}
          <span className="pet-sec-chev" data-open={open ? "true" : undefined} aria-hidden="true">
            <Icon name="chev" cls="xs" />
          </span>
        </button>
        {actions ? <span className="pet-sec-acts">{actions}</span> : null}
      </div>
      <SidebarCollapse open={open}>
        <div className="pet-sec-body">{children}</div>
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
    <span className="pet-orow-ic" data-tone={iconTone} aria-hidden="true">
      {spinning ? <span className="pet-orow-spin" /> : <Icon name={icon} cls="xs" />}
    </span>
  );
  const content = (
    <>
      {leading}
      <span className="pet-orow-copy">
        <span className="pet-orow-title ell">{title}</span>
        {subtitle ? <span className="pet-orow-sub ell">{subtitle}</span> : null}
      </span>
      {meta !== undefined && meta !== null ? <span className="pet-orow-meta num">{meta}</span> : null}
    </>
  );

  return (
    <div
      className="pet-orow"
      data-dimmed={dimmed ? "true" : undefined}
      data-has-actions={hasActions ? "true" : undefined}
      title={tooltip ?? title}
    >
      {onClick ? (
        <button type="button" className="pet-orow-main" onClick={onClick} onContextMenu={onContextMenu}>
          {content}
        </button>
      ) : (
        <div className="pet-orow-main">{content}</div>
      )}
      {actions ? <span className="pet-orow-acts">{actions}</span> : null}
    </div>
  );
}

function PageBar({ title, onBack, children }: { title: string; onBack: () => void; children?: ReactNode }) {
  const t = useT();
  return (
    <div className="pet-page-bar">
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("pet.panel.back")}
        data-tip={t("pet.panel.back")}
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

function usePetEffectiveRuntimeLabel(pet: PetSummary): string {
  const api = useShell();
  const { config, hostDefaults } = useSelectedPetConfig(pet.petId);
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === pet.hostId));
  const rawExecutors = useHostTree((s) => s.executors);
  const executors = useMemo(
    () => (source && api.host.directory ? api.host.directory.executors(source.key) : rawExecutors),
    [api.host.directory, rawExecutors, source],
  );
  return useMemo(() => {
    const effective = petExecutorSettings(hostDefaults, config, "main");
    const exec = effective.executor
      ? findExecutorByRawKey(executors, effective.executor)
      : defaultPetExecutor(executors);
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

function PetActivity({ pet }: { pet: PetSummary }) {
  const t = useT();
  const { peekRun, setView, openMatter, openFile } = usePetActions();
  const [route, setRoute] = useState<ActivityRoute>({ kind: "overview" });
  const { questions, answerChoice } = usePetPendingQuestions(pet.petId);
  const { turns } = usePetTurns(pet.petId, 40);
  const { delegations, replyDelegation } = usePetDelegations(pet.petId);
  const { matters, resolveMatter } = usePetMatters(pet.petId);

  if (route.kind === "history") {
    return (
      <div className="pet-page">
        <PageBar title={t("pet.panel.history")} onBack={() => setRoute({ kind: "overview" })}>
          <span className="pet-page-count num">{turns.length}</span>
        </PageBar>
        <div className="pet-page-body pet-rows-list">
          {turns.length === 0 ? (
            <p className="pet-quiet-note">{t("pet.inspector.emptyRun")}</p>
          ) : (
            turns.map((turn) => (
              <TurnRow key={turn.turnId} turn={turn} onOpen={() => peekRun(turn.turnId, pet.petId)} />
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
        petId={pet.petId}
        petWorkspacePath={pet.workspacePath}
        msg={msg}
        onBack={() => setRoute({ kind: "overview" })}
        onAnswer={async (messageId, choiceId) => {
          await answerChoice(messageId, choiceId);
          setRoute({ kind: "overview" });
        }}
        onOpenFile={(path, line, opts) =>
          openFile(path, {
            petId: pet.petId,
            ...(line !== undefined ? { line } : {}),
            ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
            ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
          })
        }
        onOpenInTalk={() => {
          setView("talk", { petId: pet.petId });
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
          setView("talk", { petId: pet.petId });
        }}
        onOpenFull={(m) => {
          openMatter(m.slug);
          setView("matters", { petId: pet.petId });
        }}
        onOpenDoc={(m) => {
          if (m.fileRelPath) openFile(m.fileRelPath, { petId: pet.petId });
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
      pet={pet}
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
  pet,
  hostName,
  showHost,
  runtimeLabel,
}: {
  pet: PetSummary;
  hostName: string;
  showHost: boolean;
  runtimeLabel: string;
}) {
  const api = useShell();
  const t = useT();
  const status = usePetStatus(pet);
  const summary = usePetSummary(toPetRef(pet));
  const { setView, openStudio, pausePet, resumePet } = usePetActions();
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(
    summary.species.id,
    summary.locale,
    pet.appearance.customAvatar?.patLines,
  );
  const heroCardRef = useRef<HTMLElement>(null);
  usePetGaze(heroCardRef, true);
  const isListening = usePetComposerListening(pet.petId);
  const isCelebrating = useTurnCelebrate(status.tone === "working", status.tone === "ready");
  const heroPose =
    status.tone === "ready"
      ? isCelebrating
        ? "celebrate"
        : isListening && status.pose === "idle"
          ? "listening"
          : status.pose
      : status.pose;
  const palette = resolvePetPalette(pet.appearance);
  const isPaused = pet.status === "paused";
  const metaParts = [runtimeLabel, showHost ? hostName : ""].filter(Boolean);

  return (
    <section
      ref={heroCardRef}
      className="pet-hero-card"
      style={{ "--pet-tint": palette.coat, "--pet-tint-2": palette.accent } as CSSProperties}
      aria-label={pet.name}
    >
      <div className="pet-hero-top">
        <button
          type="button"
          className={`pet-hero-face${status.live ? " is-live" : ""}`}
          data-tone={status.tone}
          aria-label={`${pet.name} · ${t("pet.pat")}`}
          data-tip={t("pet.pat")}
          {...pressHandlers}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            pat();
          }}
        >
          <PetAvatar
            petId={pet.petId}
            appearance={pet.appearance}
            state={heroPose}
            size={50}
            patted={patted}
            patTier={patTier}
            squished={squished}
            motion="hero"
          />
        </button>

        <div className="pet-hero-id">
          <div className="pet-hero-name-row">
            <b className="ell">{pet.name}</b>
            <PetStatusLabel status={status} className="pet-hero-status" />
          </div>
          {metaParts.length > 0 ? (
            <span className="pet-hero-sub ell" title={metaParts.join(" · ")}>
              {metaParts.join(" · ")}
            </span>
          ) : (
            <span className="pet-hero-sub ell">{hostName || t("pet.panel.idle")}</span>
          )}
        </div>
      </div>

      {bubble ? (
        <div className="pet-pat-bubble is-hero" role="status" aria-live="polite">
          {bubble}
        </div>
      ) : null}

      <div className="pet-hero-actions">
        <button type="button" className="pet-hero-btn" onClick={() => openStudio(pet.petId)}>
          <Icon name="palette" cls="xs" />
          <span className="ell">{t("pet.studio.title")}</span>
        </button>
        <button type="button" className="pet-hero-btn" onClick={() => setView("settings", { petId: pet.petId })}>
          <Icon name="sliders" cls="xs" />
          <span className="ell">{t("pet.settings")}</span>
        </button>
        {isPaused ? (
          <button
            type="button"
            className="pet-hero-btn is-accent"
            aria-label={t("pet.enableNow")}
            data-tip={t("pet.enableNow")}
            onClick={() => void resumePet(pet.petId)}
          >
            <Icon name="play" cls="xs" />
          </button>
        ) : pet.status !== "archived" ? (
          <button
            type="button"
            className="pet-hero-btn is-icon"
            aria-label={t("pet.status.paused")}
            data-tip={t("pet.status.paused")}
            onClick={() => void pausePet(pet.petId)}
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
    <button type="button" className="pet-bento-tile" data-tone={tone} onClick={onClick}>
      <div className="pet-bento-top">
        <span className="pet-bento-ic" aria-hidden="true">
          <Icon name={icon} cls="xs" />
        </span>
        {count !== undefined && count > 0 ? <span className="pet-bento-count num">{count}</span> : null}
      </div>
      <div className="pet-bento-copy">
        <b className="ell">{title}</b>
        <span className="ell">{subtitle}</span>
      </div>
    </button>
  );
}

function ActivityOverview({
  pet,
  turns,
  questions,
  onOpenHistory,
  onOpenQuestion,
  onOpenDelegation,
  onOpenMatter,
}: {
  pet: PetSummary;
  turns: readonly PetTurn[];
  questions: readonly PetPublicMessage[];
  onOpenHistory: () => void;
  onOpenQuestion: (messageId: string) => void;
  onOpenDelegation: (delegationId: string) => void;
  onOpenMatter: (matterId: string) => void;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { setView, openMatter, peekRun } = usePetActions();
  const { hostGroups } = usePetsDirectory();
  const { activeTurn, cancelTurn } = usePetTurns(pet.petId, 40);
  const { workers, stopWorker, archiveWorker } = usePetWorkers(pet.petId);
  const { delegations, cancelDelegation } = usePetDelegations(pet.petId);
  const { activeMatters, matters, resolveMatter } = usePetMatters(pet.petId);
  const { triggers, enableTrigger, testTrigger } = usePetTriggers(pet.petId);
  const { permissions, answerPermission } = usePetPermissions(pet.petId);
  const runtimeLabel = usePetEffectiveRuntimeLabel(pet);

  const hostName = hostGroups.find((g) => g.hostId === pet.hostId)?.hostName ?? "";
  const showHost = hostGroups.length > 1;
  const hostPetDefaults = useHostTree((s) => s.petDefaults);
  const petConfigBindings = useHostTree((s) => s.petConfigs?.[pet.petId]?.libraryBindings);
  const enabledCapsCount = useMemo(() => {
    const merged = new Map<string, "enable" | "disable">();
    for (const b of hostPetDefaults?.libraryBindings ?? []) merged.set(b.entryId, b.mode);
    for (const b of petConfigBindings ?? []) merged.set(b.entryId, b.mode);
    let n = 0;
    for (const mode of merged.values()) {
      if (mode === "enable") n += 1;
    }
    return n;
  }, [hostPetDefaults?.libraryBindings, petConfigBindings]);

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
    if (coordinationId) api.openTab(graphKey(coordinationId), { dest: "pet", beside: true });
  };

  const openMatterMenu = (m: PetMatter, anchor: HTMLElement, point?: { x: number; y: number }) => {
    api.overlays.menu(
      anchor,
      [
        {
          label: t("pet.panel.focusInTalk"),
          icon: "comment",
          run: () => {
            openMatter(m.slug);
            setView("talk", { petId: pet.petId });
          },
        },
        {
          label: t("pet.matter.resolve"),
          icon: "check",
          run: () => void resolveMatter(m.matterId),
        },
        ...(m.coordinationId
          ? [{ label: t("pet.matter.openGraph"), icon: "diagram" as const, run: () => openGraph(m.coordinationId) }]
          : []),
        { sep: true },
        {
          label: t("pet.view.matters"),
          icon: "goal",
          run: () => {
            openMatter(m.slug);
            setView("matters", { petId: pet.petId });
          },
        },
      ],
      point ? { point } : { align: "end" },
    );
  };

  const openTriggerMenu = (tr: PetTriggerRule, anchor: HTMLElement, point?: { x: number; y: number }) => {
    api.overlays.menu(
      anchor,
      [
        { label: t("pet.panel.runNow"), icon: "play", run: () => void testTrigger(tr.triggerId) },
        {
          label: tr.enabled ? t("pet.status.paused") : t("pet.enableNow"),
          icon: tr.enabled ? "pause" : "play",
          run: () => void enableTrigger(tr.triggerId, !tr.enabled),
        },
        { sep: true },
        { label: t("pet.view.triggers"), icon: "bolt", run: () => setView("triggers", { petId: pet.petId }) },
      ],
      point ? { point } : { align: "end" },
    );
  };

  return (
    <div className="pet-activity">
      <div className="pet-activity-body">
        <CompanionHeroCard pet={pet} hostName={hostName} showHost={showHost} runtimeLabel={runtimeLabel} />

        {needsCount > 0 ? (
          <section className="pet-panel-card is-attention" aria-label={t("pet.panel.needsYou")}>
            <div className="pet-panel-card-head">
              <span className="pet-panel-card-title">
                <span className="pet-panel-dot is-attention" aria-hidden="true" />
                <span>{t("pet.panel.needsYou")}</span>
              </span>
              <span className="pet-sec-count num">{needsCount}</span>
            </div>
            <div className="pet-sec-body">
              {permissions.map((perm) => (
                <PetPermissionCard
                  key={`${perm.turnId}:${perm.requestId}`}
                  permission={perm}
                  compact
                  onAnswer={answerPermission}
                />
              ))}
              {questions.map((msg) => {
                const title = petPreviewText(msg.text);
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
                        {t("pet.panel.handle")}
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
                      {t("pet.panel.handle")}
                    </button>
                  }
                />
              ))}
            </div>
          </section>
        ) : null}

        {progressCount > 0 ? (
          <section className="pet-panel-card is-working" aria-label={t("pet.panel.inProgress")}>
            <div className="pet-panel-card-head">
              <span className="pet-panel-card-title">
                <span className="pet-panel-dot is-working" aria-hidden="true" />
                <span>{t("pet.panel.inProgress")}</span>
              </span>
              <span className="pet-sec-count num">{progressCount}</span>
            </div>
            <div className="pet-sec-body">
              {activeTurn ? (
                <PanelRow
                  icon="bolt"
                  iconTone="working"
                  spinning
                  title={activeTurn.inputPreview || activeTurn.turnId}
                  meta={t(turnStatusKey(activeTurn.status))}
                  onClick={() => peekRun(activeTurn.turnId, pet.petId)}
                  actions={
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("pet.turn.cancel")}
                      data-tip={t("pet.turn.cancel")}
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
                  meta={t(`pet.worker.status.${w.status}`)}
                  onClick={w.coordinationId ? () => openGraph(w.coordinationId) : undefined}
                  actions={
                    <>
                      {w.coordinationId ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("pet.matter.openGraph")}
                          data-tip={t("pet.matter.openGraph")}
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
                          aria-label={t("pet.worker.stop")}
                          data-tip={t("pet.worker.stop")}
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
                          aria-label={t("pet.worker.archive")}
                          data-tip={t("pet.worker.archive")}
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
                  meta={t(`pet.delegate.status.${d.status}`)}
                  onClick={d.coordinationId ? () => openGraph(d.coordinationId) : undefined}
                  actions={
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("pet.delegate.cancel")}
                      data-tip={t("pet.delegate.cancel")}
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

        <nav className="pet-bento" aria-label={t("pet.space")}>
          <BentoTile
            icon="goal"
            tone={openMatters.some((m) => m.status === "blocked") ? "attention" : "brand"}
            title={t("pet.view.matters")}
            subtitle={
              openMatters.length > 0 ? t("pet.panel.bentoActive", { n: openMatters.length }) : t("pet.panel.bentoEmpty")
            }
            count={openMatters.length}
            onClick={() => setView("matters", { petId: pet.petId })}
          />
          <BentoTile
            icon="bolt"
            tone={enabledTriggers.length > 0 ? "working" : undefined}
            title={t("pet.view.triggers")}
            subtitle={
              enabledTriggers.length > 0
                ? t("pet.panel.bentoEnabled", { n: enabledTriggers.length })
                : t("pet.panel.bentoEmpty")
            }
            count={enabledTriggers.length}
            onClick={() => setView("triggers", { petId: pet.petId })}
          />
          <BentoTile
            icon="read"
            tone="ok"
            title={t("pet.memory")}
            subtitle={t("pet.panel.bentoMemorySub")}
            onClick={() => setView("workspace", { petId: pet.petId })}
          />
          <BentoTile
            icon="spark"
            tone="brand"
            title={t("pet.view.market")}
            subtitle={
              enabledCapsCount > 0
                ? t("pet.panel.bentoMarketConnected", { n: enabledCapsCount })
                : t("pet.panel.bentoMarketSub")
            }
            count={enabledCapsCount}
            onClick={() => setView("market", { petId: pet.petId })}
          />
        </nav>

        {openMatters.length > 0 ? (
          <PanelSection
            title={t("pet.panel.matters")}
            count={openMatters.length}
            actions={
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("pet.panel.newMatter")}
                data-tip={t("pet.panel.newMatter")}
                onClick={() => setView("matters", { petId: pet.petId })}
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
                meta={m.status === "blocked" ? t("pet.matter.status.blocked") : undefined}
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
                      aria-label={t("pet.matter.resolve")}
                      data-tip={t("pet.matter.resolve")}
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
              <button type="button" className="pet-sec-more" onClick={() => setView("matters", { petId: pet.petId })}>
                <span>{t("pet.panel.allMatters", { n: matters.length })}</span>
                <Icon name="chev" cls="xs" />
              </button>
            ) : null}
          </PanelSection>
        ) : null}

        {shownTriggers.length > 0 ? (
          <PanelSection
            title={t("pet.panel.upcoming")}
            count={sortedTriggers.length}
            defaultOpen={openMatters.length === 0}
            actions={
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("pet.panel.newTrigger")}
                data-tip={t("pet.panel.newTrigger")}
                onClick={() => setView("triggers", { petId: pet.petId })}
              >
                <Icon name="plus" cls="xs" />
              </button>
            }
          >
            {shownTriggers.map((tr) => {
              const unhealthy = tr.health !== "ready";
              const dimmed = !tr.enabled && !unhealthy;
              const meta = unhealthy
                ? t(`pet.trigger.health.${tr.health}`)
                : tr.nextRunAt
                  ? formatShortWhen(tr.nextRunAt, locale)
                  : dimmed
                    ? t("pet.status.paused")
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
                  onClick={() => setView("triggers", { petId: pet.petId })}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openTriggerMenu(tr, e.currentTarget, { x: e.clientX, y: e.clientY });
                  }}
                  actions={
                    <>
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("pet.panel.runNow")}
                        data-tip={t("pet.panel.runNow")}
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
              <button type="button" className="pet-sec-more" onClick={() => setView("triggers", { petId: pet.petId })}>
                <span>{t("pet.panel.allTriggers", { n: triggers.length })}</span>
                <Icon name="chev" cls="xs" />
              </button>
            ) : null}
          </PanelSection>
        ) : null}

        <section className="pet-panel-card pet-turns-card" aria-label={t("pet.panel.history")}>
          <div className="pet-panel-card-head">
            <span className="pet-panel-card-title">
              <Icon name="history" cls="xs" />
              <span>{t("pet.panel.history")}</span>
            </span>
            {turns.length > 0 ? (
              <button type="button" className="pet-panel-card-link" onClick={onOpenHistory}>
                <span className="num">{turns.length}</span>
                <Icon name="chev" cls="xs" />
              </button>
            ) : null}
          </div>
          {recentTurns.length === 0 ? (
            <p className="pet-quiet-note">{t("pet.panel.noTurnsYet")}</p>
          ) : (
            <div className="pet-sec-body">
              {recentTurns.map((turn) => (
                <TurnRow key={turn.turnId} turn={turn} onOpen={() => peekRun(turn.turnId, pet.petId)} />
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
  petId,
  petWorkspacePath,
  msg,
  onBack,
  onAnswer,
  onOpenFile,
  onOpenInTalk,
}: {
  petId: string;
  petWorkspacePath?: string | null | undefined;
  msg: PetPublicMessage | null;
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
    <div className="pet-page">
      <PageBar title={t("pet.panel.needsYou")} onBack={onBack} />
      <div className="pet-page-body pet-detail-pane">
        {!msg ? (
          <p className="pet-quiet-note">{t("pet.panel.allClear")}</p>
        ) : (
          <>
            <div className="pet-detail-prose prose-a">
              <Markdown
                text={msg.text}
                petId={petId}
                workspaceId={petFsWorkspaceId(petId)}
                workspacePath={petWorkspacePath}
                onOpenFile={onOpenFile}
              />
            </div>
            <div className="pet-detail-actions">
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
            <button type="button" className="link-btn pet-detail-link" onClick={onOpenInTalk}>
              {t("pet.panel.openInTalk")}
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
  del: PetDelegation | null;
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
    <div className="pet-page">
      <PageBar title={del?.title ?? t("pet.panel.needsYou")} onBack={onBack} />
      <div className="pet-page-body pet-detail-pane">
        {!del ? (
          <p className="pet-quiet-note">{t("pet.panel.allClear")}</p>
        ) : (
          <>
            <div className="pet-detail-meta">
              <span>{t(`pet.delegate.mode.${del.transportMode}`)}</span>
            </div>
            {del.needsInputPrompt ? <p className="pet-detail-prose">{del.needsInputPrompt}</p> : null}
            <form
              className="pet-reply"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <input
                className="input"
                placeholder={t("pet.delegate.reply")}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <button
                type="submit"
                className="pet-reply-send"
                aria-label={t("pet.delegate.reply")}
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
  matter: PetMatter | null;
  onBack: () => void;
  onFocusInTalk: (m: PetMatter) => void;
  onOpenFull: (m: PetMatter) => void;
  onOpenDoc: (m: PetMatter) => void;
  onResolve: (m: PetMatter) => Promise<void>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  return (
    <div className="pet-page">
      <PageBar title={matter?.title ?? t("pet.panel.matters")} onBack={onBack} />
      <div className="pet-page-body pet-detail-pane">
        {!matter ? (
          <p className="pet-quiet-note">{t("pet.panel.allClear")}</p>
        ) : (
          <>
            <div className="pet-detail-meta">
              <span className="pill">{t(`pet.matter.status.${matter.status}`)}</span>
              <span className="mono">@{matter.slug}</span>
            </div>
            <div className="pet-detail-actions">
              <button type="button" className="btn sm primary" onClick={() => onFocusInTalk(matter)}>
                <Icon name="comment" cls="xs" />
                <span>{t("pet.panel.focusInTalk")}</span>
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
                  <span>{t("pet.matter.resolve")}</span>
                </button>
              ) : null}
            </div>
            <button type="button" className="link-btn pet-detail-link" onClick={() => onOpenFull(matter)}>
              {t("pet.view.matters")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function TurnRow({ turn, onOpen }: { turn: PetTurn; onOpen: () => void }) {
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
    turn.toolCount > 0 ? t("pet.exec.tools", { n: turn.toolCount }) : "",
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

function PetFilesView({
  pet,
  wsId,
  activeFilePath,
  overlay,
  visible,
}: {
  pet: PetSummary;
  wsId: string;
  activeFilePath: string | null;
  overlay: boolean;
  visible: boolean;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const status = usePetStatus(pet);
  const { setView, openStudio } = usePetActions();
  const { artifacts, loading: artifactsLoading, refresh: refreshArtifacts } = usePetArtifacts(pet.petId);
  const [subTab, setSubTab] = useState<"files" | "artifacts">("files");
  const [previewArtifact, setPreviewArtifact] = useState<PetArtifact | null>(null);
  const compactPath = formatWorkspacePath(pet.workspacePath) || pet.workspacePath;

  const sendEntryToPetTalk = (entry: FileEntry) => {
    const name = entry.path.split("/").pop() || entry.path;
    attachRefToPetComposer(api, pet.petId, {
      ref: { kind: "file", workspaceId: null, path: entry.path },
      label: name,
      sub: entry.path !== name ? entry.path : undefined,
      icon: entry.kind === "dir" ? "folder" : "file",
    });
    if (overlay) api.setRight(false);
  };

  const downloadArtifact = async (art: PetArtifact) => {
    try {
      if (!api.host.client.pet) return;
      const blob = await api.host.client.pet.artifact(pet.petId, art.artifactId, { variant: "full" });
      await saveClientFile({ blob, filename: art.name, mimeType: art.mime }, api.platform);
      api.overlays.toast(t("pet.artifact.saved", { name: art.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  return (
    <>
      <div className="rctx pet-rctx">
        <button
          type="button"
          className="rctx-mark pet-rctx-av"
          data-tip={t("pet.studio.title")}
          aria-label={`${pet.name} · ${t("pet.studio.title")}`}
          onClick={() => openStudio(pet.petId)}
        >
          <PetAvatar appearance={pet.appearance} state={status.pose} size={30} />
        </button>
        <div className="rctx-id">
          <div className="rctx-top">
            <b title={pet.name}>{pet.name}</b>
            <span className="pet-rctx-tag">{t("pet.panel.petDir")}</span>
          </div>
          <button
            type="button"
            className="rctx-path"
            title={pet.workspacePath}
            data-tip={`${pet.workspacePath} · ${t("file.copyFullPath")}`}
            aria-label={`${pet.workspacePath} · ${t("file.copyFullPath")}`}
            onClick={() =>
              void writeClipboardText(pet.workspacePath).then((ok) => {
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
          aria-label={t("pet.view.workspace")}
          data-tip={t("pet.view.workspace")}
          onClick={() => setView("workspace", { petId: pet.petId })}
        >
          <Icon name="read" cls="sm" />
        </button>
      </div>

      <PetFilesSubtabs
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
        order={PET_FILES_SUBTAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        entries={[
          {
            key: "files",
            className: "pet-files-subpane",
            render: (panelVisible) => (
              <FilesPanel
                wsId={wsId}
                wsPath={pet.workspacePath}
                archived={pet.status === "archived"}
                unavailable={
                  pet.status === "workspace_unavailable"
                    ? pet.workspaceUnavailableReason || t("pet.dir.unavailableTitle")
                    : null
                }
                activeFilePath={activeFilePath}
                overlay={overlay}
                visible={panelVisible}
                openDest="pet"
                onSendToChat={sendEntryToPetTalk}
              />
            ),
          },
          {
            key: "artifacts",
            className: "pet-activity pet-artifacts-pane",
            render: () => (
              <div className="pet-activity-body">
                <div className="pet-artifacts-toolbar">
                  <span className="muted num">{t("pet.panel.artifactsCount", { n: artifacts.length })}</span>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("pet.action.refresh")}
                    data-tip={t("pet.action.refresh")}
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
                    scene="pet-companion"
                    title={t("pet.panel.artifactsEmptyTitle")}
                    body={t("pet.panel.artifactsEmptyBody")}
                  />
                ) : (
                  <div className="pet-artifacts-list">
                    {artifacts.map((art) => (
                      <PanelRow
                        key={art.artifactId}
                        icon={petArtifactIcon(classifyPetArtifactPreview(art))}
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

      <PetArtifactPreviewModal
        petId={pet.petId}
        artifact={previewArtifact}
        onClose={() => setPreviewArtifact(null)}
        onJumpToMessage={() => {
          setPreviewArtifact(null);
          openPetViewTab(api, "talk", { petId: pet.petId });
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
    <span className="pet-comp-thumb" data-tone={tone} aria-hidden="true">
      <span className="pet-comp-thumb-dots">
        <span />
        <span />
        <span />
      </span>
      <span className="pet-comp-thumb-canvas">
        <span className="pet-comp-thumb-line is-accent" />
        <span className="pet-comp-thumb-line is-wide" />
        <span className="pet-comp-thumb-line is-short" />
      </span>
      <span className={`pet-comp-thumb-led${state === "agent_acting" ? " is-live" : ""}`} />
    </span>
  );
}

function PetComputerPane({ pet }: { pet: PetSummary }) {
  const api = useShell();
  const t = useT();
  const { config, refresh } = useSelectedPetConfig(pet.petId);
  const { configure } = usePetActions();
  const readiness = useComputerReadiness();
  const computerSessions = useHostTree((s) => s.computerSessions ?? EMPTY_COMPUTER_SESSIONS);
  const [busy, setBusy] = useState(false);
  const [sessionBusyId, setSessionBusyId] = useState<string | null>(null);

  const scope = config?.computerScope ?? null;
  const activeSessions = useMemo(() => computerSessions.filter((s) => s.state !== "closed"), [computerSessions]);

  const updateScope = async (next: ComputerScope | null) => {
    setBusy(true);
    try {
      const res = await configure(pet.petId, { computerScope: next });
      if (!res.error) {
        triggerHaptic(api.platform, api.ui, "selection");
        api.overlays.toast(t(next ? "pet.computer.scopeEnabled" : "pet.computer.scopeDisabled"), { kind: "ok" });
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const openSession = (sess: ComputerSession) => {
    api.openTab(computerKey(sess.id), { dest: "pet", beside: true });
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
      await api.host.client.computer?.emergencyStop(sess.id, "pet_panel_emergency_stop");
      api.overlays.toast(t("computer.emergencyStopped"), { kind: "err" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSessionBusyId(null);
    }
  };

  const heroTone = !scope ? "off" : readiness.needsAttention ? "attention" : "ready";
  const heroSubtitle = !scope
    ? t("pet.cfg.toggleOff")
    : readiness.needsAttention
      ? t(readiness.restartRequired ? "pet.computer.perm.refreshRuntime" : "pet.computer.perm.needsSetup")
      : `${t("pet.computer.perm.readyBadge")} · ${t(`pet.computer.mode.${scope.isolationMode}`)}`;

  return (
    <div className="pet-activity pet-computer-pane">
      <div className="pet-activity-body">
        {activeSessions.length > 0 ? (
          <section className="pet-comp-section" aria-label={t("pet.computer.sessionsTitle")}>
            <div className="pet-comp-sec-head">
              <span>{t("pet.computer.sessionsTitle")}</span>
              <span className="pet-sec-count num">{activeSessions.length}</span>
            </div>
            <div className="pet-computer-sessions">
              {activeSessions.map((sess) => {
                const isHandoff = sess.state === "handoff_waiting";
                const isHuman = sess.state === "human_control";
                const isActing = sess.state === "agent_acting";
                const sessBusy = sessionBusyId === sess.id;
                return (
                  <article
                    key={sess.id}
                    className={`pet-comp-sess${isHandoff ? " is-handoff" : isActing ? " is-acting" : ""}`}
                  >
                    <button
                      type="button"
                      className="pet-comp-sess-hit"
                      onClick={() => openSession(sess)}
                      aria-label={`${sess.target.label} · ${t("pet.computer.watch")}`}
                    >
                      <ComputerSessionThumb state={sess.state} />
                      <span className="pet-comp-sess-copy">
                        <span className="pet-comp-sess-title ell">{sess.target.label}</span>
                        {sess.target.detail ? (
                          <span className="pet-comp-sess-sub ell">{sess.target.detail}</span>
                        ) : null}
                        <span className="pet-comp-sess-status">
                          <span className={`pill${isHandoff ? " att" : isActing ? " brand" : isHuman ? " ok" : ""}`}>
                            {t(`computer.state.${sess.state}`)}
                          </span>
                        </span>
                      </span>
                      <Icon name="chev" cls="xs pet-comp-sess-chev" />
                    </button>

                    {sess.handoff?.reason ? <p className="pet-comp-handoff-callout">{sess.handoff.reason}</p> : null}

                    <div className="pet-comp-sess-bar">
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
                          <span>{t("pet.computer.watch")}</span>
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
                        className="ibtn sm danger pet-comp-stop-btn"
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
          <section className="pet-panel-card pet-comp-hero" data-tone={heroTone} aria-label={t("pet.panel.computer")}>
            <div className="pet-comp-hero-head">
              <span className="pet-comp-hero-ic" data-tone={heroTone} aria-hidden="true">
                <Icon name="monitor" cls="sm" />
              </span>
              <div className="pet-comp-hero-copy">
                <b>{t("pet.computer.scopeTitle")}</b>
                <span className="pet-comp-hero-sub" data-tone={heroTone}>
                  {heroSubtitle}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                className="switch pet-comp-switch"
                aria-checked={Boolean(scope)}
                aria-label={t("pet.computer.scopeTitle")}
                disabled={busy || !config}
                onClick={() =>
                  void updateScope(
                    scope ? null : ComputerScope.parse({ isolationMode: "smart", blockPasswordFields: true }),
                  )
                }
              />
            </div>

            {!scope ? <p className="pet-quiet-note">{t("pet.computer.scopeDesc")}</p> : null}

            {scope ? (
              <>
                <div className="pet-comp-hero-acts">
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={readiness.driverUnavailable}
                    onClick={() => void import("../computer/ComputerWizard.tsx").then((m) => m.openComputerWizard(api))}
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("pet.computer.newSession")}</span>
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => api.go("computer")}>
                    <Icon name="monitor" cls="xs" />
                    <span>{t("pet.computer.openHub")}</span>
                  </button>
                </div>

                <Disclosure
                  variant="card"
                  className="pet-comp-mode-disc"
                  summary={
                    <span className="pet-comp-mode-summary">
                      <span>{t("pet.computer.isolationMode")}</span>
                      <span className="pill">{t(`pet.computer.mode.${scope.isolationMode}`)}</span>
                    </span>
                  }
                >
                  <div className="pet-comp-mode-body">
                    <fieldset className="seg pet-computer-seg" aria-label={t("pet.computer.isolationMode")}>
                      {COMPUTER_ISOLATION_MODES.map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          disabled={busy}
                          aria-pressed={scope.isolationMode === mode}
                          onClick={() => void updateScope({ ...scope, isolationMode: mode })}
                        >
                          {t(`pet.computer.mode.${mode}`)}
                        </button>
                      ))}
                    </fieldset>
                    <p className="pet-comp-mode-hint">{t(`pet.computer.modeDesc.${scope.isolationMode}`)}</p>
                  </div>
                </Disclosure>
              </>
            ) : (
              <div className="pet-computer-footer">
                <button type="button" className="btn xs ghost" onClick={() => api.go("computer")}>
                  <Icon name="monitor" cls="xs" />
                  <span>{t("pet.computer.openHub")}</span>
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

function PetFilesSubtabs({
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
    <div className="pet-panel-subtabs">
      <fieldset ref={thumb.trackRef} className="seg pet-panel-subtabs-seg" aria-label={t("pet.panel.files")}>
        <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        <button ref={thumb.setItemRef("files")} type="button" aria-pressed={subTab === "files"} onClick={onSelectFiles}>
          <Icon name="folder" cls="xs" />
          <span>{t("pet.panel.workspaceFiles")}</span>
        </button>
        <button
          ref={thumb.setItemRef("artifacts")}
          type="button"
          aria-pressed={subTab === "artifacts"}
          onClick={onSelectArtifacts}
        >
          <Icon name="file" cls="xs" />
          <span>{t("pet.panel.artifacts")}</span>
          {artifactsCount > 0 ? <span className="pet-seg-count num">{artifactsCount}</span> : null}
        </button>
      </fieldset>
    </div>
  );
}
