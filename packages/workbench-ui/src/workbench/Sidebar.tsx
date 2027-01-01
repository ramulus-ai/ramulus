// Workbench destination sidebar: Project → Workspace → Agent tree
// with nested collapsible branches, smooth FLIP reordering, borderless depth-scaled executor icons,
// cubic-Bézier lineage rails, live workspace signals, status filter pill track, sort selector and warm empty states.
import type { HostSourceSummary } from "@ramulus/client";
import {
  type Agent,
  type Assignment,
  indexAgentArchiveBlockers,
  type Project,
  parseRamulusUri,
  parseSessionIdentifier,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { joinLocalizedClauses } from "@ramulus/i18n/runtime";
import {
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type DragEvent,
  memo,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { assignmentCompanion } from "../companion/companion-ref.ts";
import { endSession as endComputerSession } from "../computer/EndSessionButton.tsx";
import { formatUserError } from "../errors.ts";
import { useHostLabels } from "../host/display-names.ts";
import { connectionIssue, isQuietReconnect, useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { runCommand, useVisibleHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, Kbd } from "../icons.tsx";
import { useVisibleStableAgents } from "../model/agent-projection.ts";
import { agentMatchesNativeSession } from "../model/native-sessions.ts";
import {
  type AgentIndex,
  agentStatusFilter,
  type ConversationSummary,
  descendantAttention,
  formatWorkspacePath,
  indexAgents,
  isRemote,
  isTopLevelAgent,
  orderWorkspacesAsFamilies,
  projectRootComparator,
  sortProjects,
  subagentOrderKey,
  visibleKids,
  workspaceSignals,
  workspacesOf,
} from "../model/tree.ts";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { type AncestorGuide, buildRowRails, TREE_CAP } from "../shell/rails.ts";
import {
  FlipList,
  type SegmentOption,
  SidebarCollapse,
  SidebarEmptyCard,
  SidebarInlineEmpty,
  SidebarPresenceList,
  SidebarSegment,
} from "../shell/SidebarPrimitives.tsx";
import { SubagentList } from "../shell/SubagentList.tsx";
import { measureAfterLayout } from "../shell/stage-motion.ts";
import { SidebarFilter, TreeRow } from "../shell/TreeRow.tsx";
import { WorkbenchViewMenu } from "../shell/WorkbenchViewMenu.tsx";
import { activeKey } from "../state/layout.ts";
import { primaryChord } from "../state/shortcuts.ts";
import {
  AGENT_SORTS,
  type AgentSort,
  DEFAULT_AGENT_SORT,
  DEFAULT_THREAD_SORT,
  type StatusFilter,
  useShortcutChord,
  useUi,
} from "../state/ui-store.ts";
import { workbenchView } from "../state/workbench-view.ts";
import { EntityAvatar, ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { trackMotionVisibility } from "../ui/motion-visibility.ts";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import {
  agentMenuItems,
  browserSessionMenuItems,
  computerSessionMenuItems,
  deleteWorktreeImmediately,
  deviceCapabilityReason,
  formatAgentArchiveBlocker,
  killTerminalTab,
  projectMenuItems,
  switchWorkspace,
  terminalMenuItems,
  toggleArchive,
} from "./actions.tsx";
import { agentKey, keyArg, keyType, termKey } from "./keys.ts";
import { attentionKey, stateKey, useAgentLabel } from "./labels.ts";
import { prefetchConversation } from "./lazy-surfaces.ts";
import {
  buildAgentOwnershipIndex,
  formatWorktreeOwnershipTooltip,
  sidebarAgentWorktrees,
  summarizeOwnedSessions,
} from "./model/agent-ownership.ts";
import { orderProjectWorkspaces, pickDefaultWorkspaceForProject } from "./model/draft-targets.ts";
import { type PendingFork, usePendingForks } from "./model/pending-forks.ts";
import {
  collectUnboundRuntimeSessions,
  formatRuntimeOwnerTag,
  type RuntimeSessionView,
  sessionMatchesQuery,
  sortRuntimeSessions,
  toBrowserSessionView,
  toComputerSessionView,
  toTerminalSessionView,
} from "./model/runtime-sessions.ts";
import {
  type DropSide,
  hasCustomSidebarOrder,
  mergeSubsetOrder,
  moveIdInList,
  nudgeIdInList,
  nudgeWorkspaceFamily,
  reorderWorkspaceFamilies,
  resetSidebarOrder,
  resolveEffectiveDropSide,
  resolveWorkspaceDrop,
  type WorkspaceFamilyEntry,
  workspaceMoveFlags,
} from "./model/sidebar-order.ts";
import { useWorktreeDiscovery } from "./model/worktree-telemetry.ts";
import { SidebarAgentList } from "./SidebarAgentList.tsx";
import { SidebarAgentRow, SidebarConversationRow } from "./SidebarAgentRow.tsx";
import { PreviewStat, SidebarPreviewRow, SidebarProjectRow } from "./SidebarPreviewRow.tsx";
import { SidebarWorkspacePreview, SidebarWorkspaceRow } from "./SidebarWorkspaceRow.tsx";
import {
  type SharedConversation,
  teamProjectActions,
  teamWorkspaceActions,
  useTeamNavigation,
  visibleTeamProjects,
} from "./teams/navigation.ts";
import { canStartThread, teamTab, teamTarget, useTeamSource } from "./teams/sessions.ts";
import { CreatorMark, HostMark } from "./teams/TeamMarks.tsx";
import { useSettledRecentTimestamps } from "./use-settled-recent.ts";
import { useSidebarScroll } from "./use-sidebar-scroll.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

const SIDEBAR_DRAG_TYPE = "application/x-ramulus-sidebar-item";

function WaitingForProjects() {
  const connection = useConnectionOverview();
  const showSkeleton = useDelayedPending(connection.isBusy, 150);
  if (!connection.isBusy) return <SidebarInlineEmpty d={1} text={connection.statusText} />;
  if (!showSkeleton) return null;
  return (
    <div
      className="sb-boot-skel"
      role="status"
      aria-busy="true"
      aria-label={connection.statusText}
      style={{ display: "flex", flexDirection: "column", gap: 10, padding: "10px 14px" }}
    >
      <span className="skel" style={{ width: "52%" }} />
      <span className="skel" style={{ width: "78%" }} />
      <span className="skel" style={{ width: "64%" }} />
    </div>
  );
}

type SidebarDragItem =
  | { kind: "project"; id: string; hostKey: string }
  | { kind: "workspace"; id: string; projectId: string; isFamilyChild: boolean }
  | { kind: "agent"; id: string; containerKey: string; archived: boolean; pinned: boolean };

type SidebarDropTarget =
  | { kind: "project"; hostKey: string; targetId: string; side: DropSide }
  | {
      kind: "workspace";
      projectId: string;
      targetId: string;
      side: DropSide;
      visualAnchorId: string;
      visualSide: DropSide;
    }
  | { kind: "agent"; containerKey: string; targetId: string; side: DropSide };

function sameDropTarget(a: SidebarDropTarget | null, b: SidebarDropTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "project" && b.kind === "project") {
    return a.hostKey === b.hostKey && a.targetId === b.targetId && a.side === b.side;
  }
  if (a.kind === "workspace" && b.kind === "workspace") {
    return (
      a.projectId === b.projectId &&
      a.targetId === b.targetId &&
      a.side === b.side &&
      a.visualAnchorId === b.visualAnchorId &&
      a.visualSide === b.visualSide
    );
  }
  if (a.kind === "agent" && b.kind === "agent") {
    return a.containerKey === b.containerKey && a.targetId === b.targetId && a.side === b.side;
  }
  return false;
}

function pointerDropSide(e: DragEvent<HTMLElement>): DropSide {
  const rect = e.currentTarget.getBoundingClientRect();
  return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
}

function matchesLocation(ws: Workspace, project: Project, text: string, displayNames?: string) {
  const query = text.toLowerCase();
  if (query.startsWith("ramulus://")) {
    const uri = parseRamulusUri(text);
    if (uri?.kind !== "workspace" && uri?.kind !== "project") return false;
    if (uri.hostId && uri.hostId !== ws.hostId) return false;
    return uri.kind === "workspace"
      ? uri.workspaceId === unscopeIdentifier(ws.id)
      : uri.projectId === unscopeIdentifier(project.id);
  }
  return (
    ws.name.toLowerCase().includes(query) ||
    ws.branch?.toLowerCase().includes(query) ||
    unscopeIdentifier(ws.id).toLowerCase().includes(query) ||
    project.name.toLowerCase().includes(query) ||
    displayNames?.toLowerCase().includes(query) ||
    unscopeIdentifier(project.id).toLowerCase().includes(query)
  );
}

function matchesWorkbenchQuery(
  agent: Agent,
  ws: Workspace,
  project: Project,
  text: string,
  displayNames?: string,
  execution?: Workspace,
): boolean {
  if (!text) return true;
  const query = text.toLowerCase();
  if (
    agent.title.toLowerCase().includes(query) ||
    agent.id.toLowerCase().includes(query) ||
    unscopeIdentifier(agent.id).toLowerCase().includes(query) ||
    (agent.nativeRef?.nativeId.toLowerCase().includes(query) ?? false) ||
    (agent.nativeSubagent?.nativeId?.toLowerCase().includes(query) ?? false) ||
    (agent.nativeSubagent?.role?.toLowerCase().includes(query) ?? false) ||
    (agent.nativeSessions ?? []).some((s) => s.nativeId.toLowerCase().includes(query)) ||
    matchesLocation(ws, project, text, displayNames) ||
    (execution && execution.id !== ws.id && matchesLocation(execution, project, text))
  ) {
    return true;
  }
  const uri = query.startsWith("ramulus://") ? parseRamulusUri(text) : null;
  if (uri?.kind === "agent") {
    return (
      (!uri.hostId || uri.hostId === ws.hostId) &&
      unscopeIdentifier(agent.id).toLowerCase() === unscopeIdentifier(uri.agentId).toLowerCase()
    );
  }
  const sess =
    uri?.kind === "session"
      ? uri.session
      : query.includes(":")
        ? parseSessionIdentifier(text, { allowBareAgentId: false, allowUnknownExecutorPrefix: true })
        : null;
  if (sess?.kind === "ramulus") {
    return (
      (!sess.hostId || sess.hostId === ws.hostId) &&
      unscopeIdentifier(agent.id).toLowerCase() === unscopeIdentifier(sess.agentId).toLowerCase()
    );
  }
  return sess?.kind === "native" && agentMatchesNativeSession(agent, ws.hostId, sess);
}

// Keep the stored project/workspace names searchable alongside the names on screen.
function useLocationLabels(filter: string, labels: ReturnType<typeof useHostLabels>) {
  const { host } = useShell();
  const active = filter ? labels : null;
  return useCallback(
    (project: Project, ws: Workspace) => {
      if (!active || !project.personal) return undefined;
      const owner = active.personal(project, host.directory?.sourceForProject(project.id));
      return [owner, active.workspace(ws)].join(" ");
    },
    [active, host.directory],
  );
}

export const WorkbenchSidebarTop = memo(function WorkbenchSidebarTop() {
  const api = useShell();
  const current = useUi((s) => (s.dest === "workbench" ? activeKey(api.group(s)) : null));
  const source = useTeamSource(current);
  const blocked = !!current?.startsWith("team:") && !canStartThread(source, current);
  const t = useT();
  const agents = useVisibleStableAgents();
  const projects = useVisibleHostTree((s) => s.projects);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const terminals = useVisibleHostTree((s) => s.terminals);
  const browserSessions = useVisibleHostTree((s) => s.browserSessions);
  const computerSessions = useVisibleHostTree((s) => s.computerSessions);
  const q = useUi((s) => s.filter.workbench ?? "");
  const status = useUi((s) => s.wbStatus);
  const showArchived = useUi((s) => s.showArchived);
  const view = useUi(workbenchView);
  const newAgentKbd = useShortcutChord("new-agent");
  const openFolderKbd = useShortcutChord("open-folder");
  const filterText = q.trim();
  const query = filterText.toLowerCase();

  const locationLabels = useLocationLabels(filterText, useHostLabels());
  const shared = useTeamNavigation(query);
  const hasNeeds = shared.conversations.some((row) => agentStatusFilter(row) === "needs");
  const personalNeeds = useMemo(() => {
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    const workspacesById = new Map(workspaces.map((ws) => [ws.id, ws]));
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    const displayWorktrees = sidebarAgentWorktrees(agents, workspaces);
    const agentNeeds = agents.some((agent) => {
      if (!isTopLevelAgent(agent, agentsById)) return false;
      if ((!showArchived && agent.archived) || agentStatusFilter(agent) !== "needs") return false;
      const ws = workspacesById.get(displayWorktrees.get(agent.id) ?? agent.workspaceId);
      const project = ws && projectsById.get(ws.projectId);
      return Boolean(
        ws &&
          !ws.archived &&
          project &&
          matchesWorkbenchQuery(
            agent,
            ws,
            project,
            filterText,
            locationLabels(project, ws),
            workspacesById.get(agent.workspaceId),
          ),
      );
    });
    if (agentNeeds) return true;
    const matchesSessionQuery = (
      workspaceId: string | null | undefined,
      fields: readonly (string | null | undefined)[],
    ) => {
      if (!query) return true;
      for (const field of fields) {
        if (field && field.toLowerCase().includes(query)) return true;
      }
      if (workspaceId) {
        const ws = workspacesById.get(workspaceId);
        const project = ws && projectsById.get(ws.projectId);
        if (ws && project && matchesLocation(ws, project, filterText, locationLabels(project, ws))) return true;
      }
      return false;
    };
    const termNeeds = (terminals ?? []).some((term) => {
      if (term.running || term.exitCode === null || term.exitCode === 0) return false;
      return matchesSessionQuery(term.workspaceId, [term.id, term.title, term.customTitle, term.name, term.cwd]);
    });
    if (termNeeds) return true;
    const browserNeeds = (browserSessions ?? []).some(
      (b) =>
        (b.state === "handoff_waiting" ||
          b.state === "error" ||
          b.handoff?.status === "waiting" ||
          b.handoff?.status === "human_taking_over") &&
        matchesSessionQuery(b.workspaceId, [b.id, b.title, b.customTitle, b.url]),
    );
    if (browserNeeds) return true;
    return (computerSessions ?? []).some(
      (c) =>
        (c.state === "handoff_waiting" || c.state === "stopped") &&
        matchesSessionQuery(c.workspaceId, [c.id, c.name, c.target.label, c.target.appName, c.target.detail]),
    );
  }, [
    agents,
    browserSessions,
    computerSessions,
    filterText,
    projects,
    query,
    showArchived,
    terminals,
    workspaces,
    locationLabels,
  ]);

  const segs: SegmentOption<StatusFilter>[] = useMemo(
    () => [
      { id: "all", label: t("wb.status.all") },
      { id: "needs", label: t("wb.status.needs"), dot: (hasNeeds || personalNeeds) && status !== "needs" },
      { id: "progress", label: t("wb.status.progress") },
      { id: "done", label: t("wb.status.done") },
    ],
    [t, hasNeeds, personalNeeds, status],
  );

  return (
    <>
      <SidebarFilter
        label={t("wb.filter")}
        cls="lead"
        value={q}
        onChange={(v) => api.ui.getState().set((s) => ({ filter: { ...s.filter, workbench: v } }))}
      />
      <div className="sb-create">
        <button
          type="button"
          className="act act-primary"
          disabled={blocked}
          title={
            blocked ? t(source?.session?.view.level === "read" ? "team.readHint" : "team.disconnected") : undefined
          }
          onClick={() => api.actions.newAgent()}
        >
          <span className="act-ic" aria-hidden="true">
            <Icon name="edit" />
          </span>
          <span className="act-t">{t(view === "threads" ? "wb.view.start" : "wb.newAgent")}</span>
          {newAgentKbd ? <Kbd k={newAgentKbd} /> : null}
        </button>
        <button type="button" className="act" onClick={() => api.actions.addWorkspace()}>
          <span className="act-ic" aria-hidden="true">
            <Icon name="folder" />
          </span>
          <span className="act-t">{t("wb.openFolder")}</span>
          {openFolderKbd ? <Kbd k={openFolderKbd} /> : null}
        </button>
      </div>
      <SidebarSegment
        ariaLabel={t("wb.statusFilter")}
        value={status}
        options={segs}
        onChange={(k) => api.ui.getState().set(() => ({ wbStatus: k }))}
      />
    </>
  );
});

type Disclosures = Record<string, boolean>;
type FilteredTree = { key: string; open: Disclosures; folds: Disclosures | null };

const workbenchOpenSliceCache = new WeakMap<Record<string, boolean>, Record<string, boolean>>();
function selectWorkbenchOpen(s: { open: Record<string, boolean> }): Record<string, boolean> {
  const cached = workbenchOpenSliceCache.get(s.open);
  if (cached) return cached;
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(s.open)) {
    if (k.startsWith("workbench:") || k.startsWith("threads:")) out[k] = v;
  }
  workbenchOpenSliceCache.set(s.open, out);
  return out;
}

const MAX_INLINE_MOUNTED_SESSIONS = 3;
const FRESH_SESSION_TTL_MS = 1_100;

/** Concentric tinted squircle icon emblem with cleanly docked corner status beacon for runtime sessions. */
const SidebarSessionMark = memo(function SidebarSessionMark({ sess }: { sess: RuntimeSessionView }) {
  const favicon = sess.kind === "browser" ? (sess.browser?.favicon ?? null) : null;
  const [failedFavicon, setFailedFavicon] = useState<string | null>(null);
  const favErr = favicon !== null && failedFavicon === favicon;
  const hasFavicon = Boolean(favicon && !favErr);
  return (
    <span
      ref={sess.tone === "acting" ? trackMotionVisibility : undefined}
      className="sb-sess-mark"
      data-kind={sess.kind}
      data-tone={sess.tone}
      data-has-favicon={hasFavicon ? "true" : undefined}
      aria-hidden="true"
    >
      {hasFavicon ? (
        <img
          src={favicon ?? undefined}
          alt=""
          className="sb-sess-fav"
          draggable={false}
          onError={() => setFailedFavicon(favicon)}
        />
      ) : (
        <Icon name={sess.icon} cls="xs" />
      )}
      <span className="sb-sess-dot" />
    </span>
  );
});

/** Precomputes whether an Agent or any of its visible expanded descendants or mounted sessions matches `currentKey`. */
function subtreeHasActive(
  idx: AgentIndex,
  agent: Agent,
  currentKey: string | null,
  showArchived: boolean,
  isOpen: (id: string) => boolean,
  flat: boolean,
  getMountedSessions?: (agentId: string) => readonly RuntimeSessionView[],
  isSessionActive?: (sess: RuntimeSessionView) => boolean,
): boolean {
  if (!currentKey) return false;
  if (agentKey(agent.id) === currentKey) return true;
  if (!isOpen(`a:${agent.id}`)) return false;
  if (getMountedSessions && isSessionActive) {
    const owned = getMountedSessions(agent.id);
    if (owned.some(isSessionActive)) return true;
  }
  if (flat) return false;
  for (const kid of visibleKids(idx, agent.id, showArchived)) {
    if (subtreeHasActive(idx, kid, currentKey, showArchived, isOpen, false, getMountedSessions, isSessionActive))
      return true;
  }
  return false;
}

// The visible forest is in preorder. Walk it backwards once, keeping the
// following siblings at each rail column. Missing means no sibling, false
// means there is a sibling but its subtree does not contain the selection.
function workspacePaths(rows: readonly { wsD: number; ownActiveIdx: number; ownSessionActive: boolean }[]) {
  const paths: { active: boolean; later: boolean | undefined; ancestors: AncestorGuide[] }[] = [];
  const following: (boolean | undefined)[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) continue;
    const depth = row.wsD;
    const active = row.ownActiveIdx >= 0 || row.ownSessionActive || Boolean(following[depth + 1]);
    const later = depth > 1 ? following[depth] : undefined;
    const ancestors: AncestorGuide[] = [];
    for (let g = 2; g < depth; g++) {
      const path = following[g];
      if (path !== undefined) ancestors.push({ g, path });
    }
    paths[i] = { active, later, ancestors };
    following.length = depth + 1;
    following[depth] = active || Boolean(later);
  }
  return paths;
}

export const WorkbenchSidebarBody = memo(function WorkbenchSidebarBody() {
  const agents = useVisibleStableAgents();
  const hidden = useTabHidden();
  // A turn can change the conversation and every aggregate badge together.
  // Let React paint the message first. Keep navigation, edits and attention
  // changes synchronous, including the first snapshot after a hidden tab.
  const deferred = useDeferredValue(hidden ? null : agents);
  const sameRows =
    deferred &&
    deferred !== agents &&
    deferred.length === agents.length &&
    agents.every((agent, index) => {
      const old = deferred[index];
      return (
        old === agent ||
        (old?.id === agent.id &&
          old.workspaceId === agent.workspaceId &&
          old.parentId === agent.parentId &&
          old.title === agent.title &&
          old.archived === agent.archived &&
          old.pinned === agent.pinned &&
          old.attention === agent.attention)
      );
    });
  return <WorkspaceTree agents={sameRows ? deferred : agents} />;
});

const ROOT_GUIDES: readonly AncestorGuide[] = [];

function SidebarGroup({
  kind,
  heading,
  expanded,
  instant,
  children,
  className,
  ...dom
}: Omit<ComponentPropsWithoutRef<"div">, "children"> & {
  kind: "project" | "workspace";
  heading: ReactNode;
  expanded: boolean | undefined;
  instant: boolean;
  children: () => ReactNode;
}) {
  const group = kind === "project" ? "sb-proj-group" : "sb-ws-group";
  return (
    <div {...dom} className={className ? `${group} ${className}` : group}>
      {heading}
      {expanded !== undefined && (
        <SidebarCollapse open={expanded} instant={instant}>
          {children}
        </SidebarCollapse>
      )}
    </div>
  );
}

const noRowAction = () => {};

// Tab selection preserves the immutable sibling lists. Reuse their positions
// and keyboard handlers until a sort, filter or Host update replaces a list.
function createSiblingOrderLookup(commit: (key: string, visible: readonly string[], next: readonly string[]) => void) {
  type Slot = { ids: string[]; position: number; move: (dir: "up" | "down") => void };
  const cache = new WeakMap<readonly ConversationSummary[], { key: string; slots: Map<string, Slot> }>();
  return (siblings: readonly ConversationSummary[], key: string) => {
    const cached = cache.get(siblings);
    if (cached?.key === key) return cached.slots;
    const slots = new Map<string, Slot>();
    const buckets = new Map<string, string[]>();
    for (const { id, archived, pinned } of siblings) {
      const bucket = `${archived ? 1 : 0}:${pinned ? 1 : 0}`;
      const ids = buckets.get(bucket) ?? [];
      if (!ids.length) buckets.set(bucket, ids);
      slots.set(id, {
        ids,
        position: ids.length,
        move(dir) {
          const next = nudgeIdInList(ids, id, dir);
          if (next) commit(key, ids, next);
        },
      });
      ids.push(id);
    }
    cache.set(siblings, { key, slots });
    return slots;
  };
}

const WorkspaceTree = memo(function WorkspaceTree({ agents }: { agents: readonly Agent[] }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const projects = useVisibleHostTree((s) => s.projects);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const terminals = useVisibleHostTree((s) => s.terminals);
  const browserSessions = useVisibleHostTree((s) => s.browserSessions);
  const computerSessions = useVisibleHostTree((s) => s.computerSessions);
  const companions = useVisibleHostTree((s) => s.allCompanions ?? s.companions);
  const assignments = useVisibleHostTree((s) => s.assignments);
  const worktreeOps = useVisibleHostTree((s) => s.worktreeOps);
  const schedules = useVisibleHostTree((s) => s.schedules);
  const host = useVisibleHostTree((s) => s.host);
  const hostSources = useVisibleHostTree((s) => s.hostSources);
  const sbGroupMode = useUi((s) => s.prefs.sbGroupMode);
  const hasSnapshot = useVisibleHostTree((s) => s.host !== null || s.connection === "live" || s.projects.length > 0);
  const connection = useVisibleHostTree((s) => s.connection);
  const worktreeDiscovery = useWorktreeDiscovery(true);
  const [archivingIds, setArchivingIds] = useState<Set<string>>(() => new Set());
  const [removingWorktreeIds, setRemovingWorktreeIds] = useState<Set<string>>(() => new Set());
  const [recheckingHosts, setRecheckingHosts] = useState<Set<string>>(() => new Set());
  const pendingForks = usePendingForks((s) => s.items);
  const recentForkIds = usePendingForks((s) => s.recentForkIds);
  const hydratedRef = useRef(false);
  const seenSessionKeysRef = useRef<Set<string>>(new Set());
  const freshSessionTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [freshSessionKeys, setFreshSessionKeys] = useState<ReadonlySet<string>>(() => new Set());
  const handleQuickDeleteWorktree = async (ws: Workspace) => {
    if (removingWorktreeIds.has(ws.id)) return;
    setRemovingWorktreeIds((prev) => {
      const next = new Set(prev);
      next.add(ws.id);
      return next;
    });
    try {
      await deleteWorktreeImmediately(api, ws);
    } finally {
      setRemovingWorktreeIds((prev) => {
        if (!prev.has(ws.id)) return prev;
        const next = new Set(prev);
        next.delete(ws.id);
        return next;
      });
    }
  };
  const [reconcilingOps, setReconcilingOps] = useState(false);
  const unknownWorktreeOps = useMemo(() => (worktreeOps ?? []).filter((op) => op.status === "unknown"), [worktreeOps]);
  const reconcileUnknownOps = async () => {
    if (reconcilingOps || !unknownWorktreeOps.length) return;
    setReconcilingOps(true);
    try {
      for (const op of unknownWorktreeOps) {
        const cmd = op.kind === "workspace_create" ? "workspace.reconcile" : "worktree.reconcile";
        const r = await runCommand(api.host, cmd, { operationId: op.id });
        if (r.error) {
          api.overlays.toast(r.error, { kind: "err" });
          return;
        }
      }
      api.overlays.toast(t("orch.reconciled"), { kind: "ok" });
    } finally {
      setReconcilingOps(false);
    }
  };
  const archiveBlockers = useMemo(() => indexAgentArchiveBlockers(agents, schedules), [agents, schedules]);
  const archivedWorkspaces = useMemo(
    () => new Set(workspaces.filter((w) => w.archived).map((w) => w.id)),
    [workspaces],
  );
  const crossAssignments = useMemo(() => {
    const outgoing = new Map<string, Assignment[]>();
    const incoming = new Map<string, Assignment>();
    for (const assignment of assignments ?? []) {
      if ((assignment.scope === "same-workspace" && !assignment.fromCompanionId) || assignment.status === "cancelled")
        continue;
      const from = assignment.fromAgent.agentId;
      const list = outgoing.get(from);
      if (list) list.push(assignment);
      else outgoing.set(from, [assignment]);
      const to = assignment.toAgent?.agentId;
      if (to && !incoming.has(to)) incoming.set(to, assignment);
    }
    return { outgoing, incoming };
  }, [assignments]);
  const rawQ = useUi((s) => (s.filter.workbench ?? "").trim());
  const filterText = useDeferredValue(rawQ);
  const q = filterText.toLowerCase();
  const status = useUi((s) => s.wbStatus);
  const tier = useFormTier();
  const view = useUi(workbenchView);
  const filtering = Boolean(q || status !== "all");
  const filterKey = `${view}:${status}:${q}`;
  const threads = view === "threads";
  const { input } = useDeviceEnvironment();
  const threadActions = input.canHover && input.primaryPointer === "fine" ? "hover" : "inline";
  const prefix = threads ? "threads:" : "workbench:";
  const sortKey = threads ? "threadSort" : "wbSort";
  const sort = useUi((s) => s[sortKey]);
  const workspacesById = useMemo(() => new Map(workspaces.map((ws) => [ws.id, ws])), [workspaces]);
  const sidebarOrder = useUi((s) => s.prefs.sidebarOrder);
  const showArchived = useUi((s) => s.showArchived);
  const open = useUi(useShallow(selectWorkbenchOpen));
  // Temporary disclosures never replace the user's saved tree, even on reload.
  const [treeFolds, setTreeFolds] = useState<Disclosures | null>(null);
  const [threadFolds, setThreadFolds] = useState<Disclosures | null>(null);
  // Reveal a new set of matches once. Keep manual changes through live updates,
  // separate from both the saved tree and any fold active before filtering.
  const [filtered, setFiltered] = useState<FilteredTree | null>(null);
  if (filtered && filtered.key !== filterKey) setFiltered(null);
  const revealingMatches = filtering && !filtered;
  const folds = filtering ? (filtered?.folds ?? null) : threads ? threadFolds : treeFolds;
  const setFolds = (next: Disclosures | null) => {
    if (filtering) setFiltered({ key: filterKey, open: filtered?.open ?? {}, folds: next });
    else if (threads) setThreadFolds(next);
    else setTreeFolds(next);
  };
  const current = useUi((s) => (s.dest === "workbench" ? activeKey(api.group(s)) : null));
  const selectedWsId = useUi((s) => {
    if (s.dest !== "workbench") return null;
    return current && keyType(current) === "new" ? (s.comp[current]?.workspaceId ?? s.ws) : s.ws;
  });
  const activeTerminalHostId = useUi((s) => {
    if (!current || keyType(current) !== "term") return null;
    const arg = keyArg(current);
    return s.terms[arg]?.terminalId ?? arg;
  });
  const newAgentKbd = useShortcutChord("new-agent");
  const label = useAgentLabel();

  const ownership = useMemo(
    () =>
      buildAgentOwnershipIndex({
        agents,
        workspaces,
        assignments,
        terminals,
        browserSessions,
        computerSessions,
        t,
      }),
    [agents, assignments, browserSessions, computerSessions, t, terminals, workspaces],
  );

  const runtimeSessionsByWs = useMemo(() => {
    const map = new Map<string, RuntimeSessionView[]>();
    const push = (wsId: string, view: RuntimeSessionView) => {
      const list = map.get(wsId);
      if (list) list.push(view);
      else map.set(wsId, [view]);
    };
    for (const term of terminals ?? []) push(term.workspaceId, toTerminalSessionView(term, t));
    for (const b of browserSessions ?? []) {
      if (b.workspaceId) push(b.workspaceId, toBrowserSessionView(b, t));
    }
    for (const c of computerSessions ?? []) {
      if (c.state !== "closed" && c.workspaceId) push(c.workspaceId, toComputerSessionView(c, t));
    }
    for (const list of map.values()) {
      sortRuntimeSessions(list);
    }
    return map;
  }, [browserSessions, computerSessions, t, terminals]);

  const unboundSessions = useMemo(
    () => collectUnboundRuntimeSessions({ browserSessions, computerSessions }, t),
    [browserSessions, computerSessions, t],
  );

  // Track newly created runtime sessions after initial snapshot hydration so entrance & rail-draw animations
  // play only for genuinely new sessions and never flicker on cold boot.
  useEffect(() => {
    const currentKeys = new Set<string>();
    for (const term of terminals ?? []) currentKeys.add(termKey(term.id));
    for (const b of browserSessions ?? []) currentKeys.add(`browser:${b.id}`);
    for (const c of computerSessions ?? []) {
      if (c.state !== "closed") currentKeys.add(`computer:${c.id}`);
    }
    if (!hydratedRef.current) {
      if (hasSnapshot) {
        seenSessionKeysRef.current = currentKeys;
        hydratedRef.current = true;
      }
      return;
    }
    const added: string[] = [];
    for (const k of currentKeys) {
      if (!seenSessionKeysRef.current.has(k)) {
        seenSessionKeysRef.current.add(k);
        added.push(k);
      }
    }
    for (const oldKey of [...seenSessionKeysRef.current]) {
      if (!currentKeys.has(oldKey)) seenSessionKeysRef.current.delete(oldKey);
    }
    if (!added.length) return;
    setFreshSessionKeys((prev) => {
      const next = new Set(prev);
      for (const k of added) next.add(k);
      return next;
    });
    for (const k of added) {
      const prevTimer = freshSessionTimersRef.current.get(k);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        freshSessionTimersRef.current.delete(k);
        setFreshSessionKeys((prev) => {
          if (!prev.has(k)) return prev;
          const next = new Set(prev);
          next.delete(k);
          return next;
        });
      }, FRESH_SESSION_TTL_MS);
      freshSessionTimersRef.current.set(k, timer);
    }
  }, [browserSessions, computerSessions, hasSnapshot, terminals]);

  useEffect(
    () => () => {
      for (const timer of freshSessionTimersRef.current.values()) clearTimeout(timer);
      freshSessionTimersRef.current.clear();
    },
    [],
  );

  const filterSessionList = useCallback(
    (list: RuntimeSessionView[]): RuntimeSessionView[] => {
      if (!q && status === "all") return list;
      return list.filter((item) => {
        if (q && !sessionMatchesQuery(item, q)) return false;
        if (status === "needs") return item.needsAttention;
        if (status === "progress") return item.active;
        if (status === "done") return !item.active && !item.needsAttention;
        return true;
      });
    },
    [q, status],
  );

  const visibleUnboundSessions = useMemo(
    () => filterSessionList(unboundSessions),
    [filterSessionList, unboundSessions],
  );

  const openRuntimeSession = useCallback(
    (item: RuntimeSessionView) => {
      if (item.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === item.id)?.[0];
        api.openTab(termKey(existingLocal ?? item.id), { dest: "workbench" });
        return;
      }
      api.openTab(item.tabKey, { dest: "workbench" });
    },
    [api],
  );

  const endRuntimeSession = useCallback(
    (item: RuntimeSessionView) => {
      if (item.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === item.id)?.[0];
        killTerminalTab(api, existingLocal ?? item.id);
        return;
      }
      if (item.kind === "browser") {
        void api.host.client.browser
          ?.closeSession(item.id)
          .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
        return;
      }
      if (item.computer) void endComputerSession(api, item.computer);
    },
    [api, t],
  );

  const runtimeSessionMenu = useCallback(
    (item: RuntimeSessionView): MenuItem[] => {
      if (item.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === item.id)?.[0];
        return terminalMenuItems(api, existingLocal ?? item.id, { surface: "sidebar" });
      }
      if (item.kind === "browser" && item.browser) {
        return browserSessionMenuItems(api, item.browser, { surface: "sidebar" });
      }
      if (item.kind === "computer" && item.computer) {
        return computerSessionMenuItems(api, item.computer, { surface: "sidebar" });
      }
      return [];
    },
    [api],
  );

  const isRuntimeSessionActive = useCallback(
    (item: RuntimeSessionView): boolean => {
      if (!current) return false;
      if (item.kind === "terminal") return activeTerminalHostId === item.id;
      return current === item.tabKey;
    },
    [activeTerminalHostId, current],
  );

  const dragRef = useRef<SidebarDragItem | null>(null);
  const dropTargetRef = useRef<SidebarDropTarget | null>(null);
  const [dragging, setDragging] = useState<SidebarDragItem | null>(null);
  const [dropTarget, setDropTargetState] = useState<SidebarDropTarget | null>(null);

  const team = useTeamNavigation(q);
  const listRows = useMemo(
    () => (team.conversations.length ? [...agents, ...team.conversations] : agents),
    [agents, team],
  );
  const {
    timestamps: recentTimestamps,
    flush: flushRecentSort,
    setPaused: setSidebarHoverPaused,
  } = useSettledRecentTimestamps(listRows, sort === "recent" || sort === "attention", { paused: Boolean(dragging) });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onBlur = () => setSidebarHoverPaused(false);
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [setSidebarHoverPaused]);

  const sharedProjects = useMemo(
    () => visibleTeamProjects(team, status, sort, !threads, recentTimestamps),
    [team, status, sort, threads, recentTimestamps],
  );
  const displayWorktrees = useMemo(() => sidebarAgentWorktrees(agents, workspaces), [agents, workspaces]);
  const idx = useMemo(
    () => indexAgents(agents, sort, sidebarOrder.agents, recentTimestamps, assignments, displayWorktrees, view),
    [agents, sort, sidebarOrder.agents, recentTimestamps, assignments, displayWorktrees, view],
  );
  const orderedProjects = useMemo(
    () => sortProjects(projects, sidebarOrder.projects),
    [projects, sidebarOrder.projects],
  );
  const scrollRef = useRef<HTMLElement | null>(null);
  // Scroll can retarget pointerenter without any mouse movement. Only a move
  // starts a dwell, and the scroller cancels it even if the row stays under the pointer.
  const prefetchRef = useRef<{ agentId: string; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  const cancelAgentPrefetch = useCallback(() => {
    if (!prefetchRef.current) return;
    if (prefetchRef.current.timer !== null) clearTimeout(prefetchRef.current.timer);
    prefetchRef.current = null;
  }, []);
  const scheduleAgentPrefetch = useCallback(
    (agentId: string, row: HTMLElement) => {
      if (prefetchRef.current?.agentId === agentId) return;
      cancelAgentPrefetch();
      const timer = setTimeout(() => {
        if (prefetchRef.current?.timer !== timer) return;
        prefetchRef.current.timer = null;
        if (!row.isConnected || row.hasAttribute("aria-current") || row.closest("[inert]")) {
          cancelAgentPrefetch();
          return;
        }
        void prefetchConversation(api.host, agentId, "hover");
      }, 80);
      prefetchRef.current = { agentId, timer };
    },
    [api.host, cancelAgentPrefetch],
  );
  const attachHeader = useCallback(
    (node: HTMLDivElement | null) => {
      const list = node?.closest<HTMLElement>(".sbb") ?? null;
      scrollRef.current = list;
      list?.addEventListener("scroll", cancelAgentPrefetch, { passive: true });
      return () => {
        list?.removeEventListener("scroll", cancelAgentPrefetch);
        scrollRef.current = null;
        cancelAgentPrefetch();
      };
    },
    [cancelAgentPrefetch],
  );
  const visible = !useTabHidden();
  useSidebarScroll(scrollRef, "workbench", `${view}:${status}`, q, visible);

  // Mouse hover and pointer-down cover the common desktop path. Warm the first
  // few rows as well so keyboard navigation and a fast click do not begin the
  // conversation read only after the tab is selected. The observer is bounded
  // to the nearby rows and the Client SDK owns the global speculative budget.
  useEffect(() => {
    if (!visible || connection !== "live" || typeof IntersectionObserver === "undefined") return;
    const root = scrollRef.current;
    if (!root) return;
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    const observer = new IntersectionObserver(
      (entries) => {
        if (document.visibilityState === "hidden") return;
        const candidates = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => {
            const row = entry.target as HTMLElement;
            const node = row.dataset.node ?? "";
            return { row, agentId: node.startsWith("a:") ? node.slice(2) : "", top: entry.boundingClientRect.top };
          })
          .filter(({ row, agentId }) => {
            const agent = agentId ? agentsById.get(agentId) : undefined;
            return Boolean(
              agent &&
                !agent.archived &&
                row.isConnected &&
                !row.hasAttribute("aria-current") &&
                !row.closest("[inert]"),
            );
          })
          .sort((a, b) => a.top - b.top)
          .slice(0, 2);
        for (const { agentId } of candidates) void prefetchConversation(api.host, agentId, "hover");
      },
      { root, rootMargin: "240px 0px" },
    );
    const observeRow = (row: HTMLElement) => {
      const agentId = row.dataset.node?.slice(2);
      if (!agentId || agentsById.get(agentId)?.archived || row.closest("[inert]")) return;
      observer.observe(row);
    };
    const observeRows = (scope: ParentNode) => {
      if (scope instanceof HTMLElement && scope.matches('.row[data-node^="a:"]')) observeRow(scope);
      for (const row of scope.querySelectorAll<HTMLElement>('.row[data-node^="a:"]')) observeRow(row);
    };
    observeRows(root);
    const mutations =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            for (const record of records) {
              for (const node of record.addedNodes) {
                if (node instanceof HTMLElement) observeRows(node);
              }
            }
          });
    mutations?.observe(root, { childList: true, subtree: true });
    return () => {
      mutations?.disconnect();
      observer.disconnect();
    };
  }, [agents, api.host, connection, visible]);

  const hasCustomOrder = useMemo(() => hasCustomSidebarOrder(sidebarOrder, view), [sidebarOrder, view]);

  const setDropTarget = useCallback((next: SidebarDropTarget | null) => {
    if (sameDropTarget(dropTargetRef.current, next)) return;
    dropTargetRef.current = next;
    setDropTargetState(next);
  }, []);

  const clearDrag = useCallback(() => {
    dragRef.current = null;
    dropTargetRef.current = null;
    setDragging(null);
    setDropTargetState(null);
  }, []);

  useEffect(() => {
    if (filtering && dragRef.current) clearDrag();
  }, [filtering, clearDrag]);

  useEffect(() => {
    if (!dragging || typeof window === "undefined") return;
    const onEnd = () => clearDrag();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearDrag();
    };
    window.addEventListener("dragend", onEnd);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("dragend", onEnd);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [dragging, clearDrag]);

  const startDrag = useCallback(
    (e: DragEvent<HTMLDivElement>, item: SidebarDragItem) => {
      try {
        e.dataTransfer.setData(SIDEBAR_DRAG_TYPE, JSON.stringify(item));
      } catch {
        // Ignore restricted synthetic DataTransfer implementations
      }
      dragRef.current = item;
      setDragging(item);
      setDropTarget(null);
    },
    [setDropTarget],
  );

  const commitProjectOrder = useCallback(
    (visibleIds: readonly string[], nextIds: readonly string[]) => {
      api.ui.getState().set((s) => ({
        prefs: {
          ...s.prefs,
          sidebarOrder: {
            ...s.prefs.sidebarOrder,
            projects: mergeSubsetOrder(s.prefs.sidebarOrder.projects, visibleIds, nextIds),
          },
        },
      }));
    },
    [api],
  );

  const commitWorkspaceOrder = useCallback(
    (projectId: string, visibleIds: readonly string[], nextIds: readonly string[]) => {
      api.ui.getState().set((s) => ({
        prefs: {
          ...s.prefs,
          sidebarOrder: {
            ...s.prefs.sidebarOrder,
            workspaces: {
              ...s.prefs.sidebarOrder.workspaces,
              [projectId]: mergeSubsetOrder(s.prefs.sidebarOrder.workspaces[projectId], visibleIds, nextIds),
            },
          },
        },
      }));
    },
    [api],
  );

  const commitAgentOrder = useCallback(
    (containerKey: string, visibleIds: readonly string[], nextIds: readonly string[]) => {
      const prevSort = api.ui.getState()[sortKey];
      api.ui.getState().set((s) => ({
        [sortKey]: "manual",
        prefs: {
          ...s.prefs,
          sidebarOrder: {
            ...s.prefs.sidebarOrder,
            agents: {
              ...s.prefs.sidebarOrder.agents,
              [containerKey]: mergeSubsetOrder(s.prefs.sidebarOrder.agents[containerKey], visibleIds, nextIds),
            },
          },
        },
      }));
      if (prevSort !== "manual") {
        api.overlays.toast(t("wb.sort.switchedManual"), {
          action: {
            label: t("wb.sort.restoreAuto"),
            run: () => api.ui.getState().set(() => ({ [sortKey]: prevSort })),
          },
        });
      }
    },
    [api, t, sortKey],
  );

  const siblingOrder = useMemo(() => createSiblingOrderLookup(commitAgentOrder), [commitAgentOrder]);

  const withTouchReorder = useCallback(
    (items: MenuItem[], onMoveUp: (() => void) | null, onMoveDown: (() => void) | null): MenuItem[] => {
      const reorderEntry = foldSubmenu(t("wb.reorder.menu"), "sort", [
        ...(onMoveUp ? [{ label: t("wb.reorder.up"), icon: "up" as const, run: onMoveUp }] : []),
        ...(onMoveDown ? [{ label: t("wb.reorder.down"), icon: "down" as const, run: onMoveDown }] : []),
      ]);
      if (!reorderEntry.length) return items;
      return [...items, { sep: true }, ...reorderEntry];
    },
    [t],
  );

  const agentRowActions = useMemo(
    () => ({
      t,
      label,
      startDrag,
      clearDrag,
      scheduleAgentPrefetch,
      cancelAgentPrefetch,
      withTouchReorder,
      archive(agent: Agent) {
        triggerHaptic(api.platform, api.ui, agent.archived ? "light" : "warning");
        setArchivingIds((prev) => new Set(prev).add(agent.id));
        void toggleArchive(api, agent).finally(() => {
          setArchivingIds((prev) => {
            const next = new Set(prev);
            next.delete(agent.id);
            return next;
          });
        });
      },
    }),
    [api, t, label, startDrag, clearDrag, scheduleAgentPrefetch, cancelAgentPrefetch, withTouchReorder],
  );

  const folded = !threads && folds !== null;
  // Workspaces with visible activity stay open while their other rows disappear.
  // Animate those height changes alongside the normal disclosure transitions.
  const resizing = useRef<{ list: HTMLElement; height: number }[]>([]);
  const toggleWorktrees = (button: HTMLButtonElement) => {
    if (typeof button.animate === "function" && !prefersReducedMotion()) {
      const lists = button
        .closest(".sbb")
        ?.querySelectorAll<HTMLElement>('.sb-ws-group > .sb-collapse[data-open="true"] > .sb-collapse-inner');
      resizing.current = Array.from(lists ?? [], (list) => ({ list, height: list.offsetHeight }));
    }
    setFolds(folded ? null : {});
  };
  useLayoutEffect(() => {
    const before = resizing.current;
    resizing.current = [];
    if (!before.length) return;
    const style = getComputedStyle(document.documentElement);
    const duration = Number.parseFloat(style.getPropertyValue(folded ? "--motion-surface" : "--motion-overlay"));
    if (!(duration > 0)) return;
    const easing = style.getPropertyValue("--ease-expo").trim();
    const changes = before.map(({ list, height }) => ({ list, height, target: list.offsetHeight }));
    const animations = changes
      .filter(({ list, height, target }) => list.isConnected && height !== target)
      .map(({ list, height, target }) =>
        list.animate({ height: [`${height}px`, `${target}px`] }, { duration, easing }),
      );
    return () => {
      for (const animation of animations) animation.cancel();
    };
  }, [folded]);
  const updateOpen = (update: (current: Disclosures) => Disclosures) => {
    if (filtering) {
      setFiltered({ key: filterKey, open: update(filtered?.open ?? {}), folds: null });
      return;
    }
    if (folds) setFolds(null);
    api.ui.getState().set((s) => ({ open: update(s.open) }));
  };
  const toggle = (id: string, dflt?: boolean) => {
    const next = !isOpen(id, dflt);
    if (folds) {
      setFolds({ ...folds, [id]: next });
      return;
    }
    if (!filtering && reveal.has(id)) {
      setSelection((prev) => ({ ...prev, current, dismissed: new Set(prev.dismissed).add(id) }));
    }
    updateOpen((current) => ({ ...current, [prefix + id]: next }));
  };

  const sortLabel = t(`wb.sort.${sort}`);

  const labels = useHostLabels();
  const hasRemoteHost = Boolean(hostSources?.some((src) => !src.local));
  const multiHost = labels.multiple;

  const renderViewHeader = (foldLabel: string, collapsed: boolean, toggleFold: (button: HTMLButtonElement) => void) => (
    <div ref={attachHeader} className="sh sb-proj-head">
      {tier === "mobile" ? (
        <span className="t">{t("wb.projects")}</span>
      ) : (
        <WorkbenchViewMenu view={view} groupMode={multiHost && hasRemoteHost ? sbGroupMode : undefined} />
      )}
      <button
        type="button"
        className="ibtn sb-fold-tree"
        data-folded={collapsed}
        aria-label={foldLabel}
        data-tip={foldLabel}
        disabled={
          !sharedProjects.some((project) => project.source.session) &&
          !visibleProjects.length &&
          !visibleUnboundSessions.length
        }
        onClick={(e) => toggleFold(e.currentTarget)}
      >
        <Icon name="collapseAll" cls="sm" />
      </button>
      <button
        type="button"
        className="ibtn sb-sort-btn"
        data-tip={`${t("wb.sort")} · ${sortLabel}`}
        aria-label={`${t("wb.sort")} · ${sortLabel}`}
        aria-haspopup="menu"
        onClick={(e) =>
          api.overlays.menu(
            e.currentTarget,
            [
              ...AGENT_SORTS.map((mode: AgentSort) => ({
                label: t(`wb.sort.${mode}`),
                checked: sort === mode,
                run: () => {
                  api.ui.getState().set(() => ({ [sortKey]: mode }));
                  if (mode === "recent" || mode === "attention") flushRecentSort();
                },
              })),
              ...(hasCustomOrder
                ? [
                    { sep: true as const },
                    {
                      label: t("wb.sort.resetOrder"),
                      icon: "reset" as const,
                      run: () => {
                        api.ui.getState().set((s) => ({
                          ...(s[sortKey] === "manual"
                            ? { [sortKey]: threads ? DEFAULT_THREAD_SORT : DEFAULT_AGENT_SORT }
                            : {}),
                          prefs: { ...s.prefs, sidebarOrder: resetSidebarOrder(s.prefs.sidebarOrder, view) },
                        }));
                        api.overlays.toast(t("wb.sort.orderReset"));
                      },
                    },
                  ]
                : []),
            ],
            { align: "end", dismissOnAnchorScroll: true },
          )
        }
      >
        <Icon name="sort" cls="sm" />
      </button>
      <button
        type="button"
        className="ibtn"
        data-tip={t("wb.addMenu")}
        aria-label={t("wb.add")}
        aria-haspopup="menu"
        onClick={(e) => {
          const shortcuts = api.ui.getState().prefs.shortcuts;
          api.overlays.menu(
            e.currentTarget,
            [
              {
                label: t("wb.newProject"),
                icon: "tree",
                kbd: primaryChord("new-project", shortcuts),
                run: () => api.actions.createProject(),
              },
              {
                label: t("wb.openFolder"),
                icon: "folder",
                kbd: primaryChord("open-folder", shortcuts),
                run: () => api.actions.addWorkspace(),
              },
            ],
            { align: "end", dismissOnAnchorScroll: true },
          );
        }}
      >
        <Icon name="plus" cls="sm" />
      </button>
      <button
        type="button"
        className="ibtn"
        aria-label={t("common.more")}
        aria-haspopup="menu"
        onClick={(e) =>
          api.overlays.menu(
            e.currentTarget,
            [
              {
                label: t("wb.showArchived"),
                checked: showArchived,
                run: () => api.ui.getState().set((s) => ({ showArchived: !s.showArchived })),
              },
              { sep: true },
              {
                label: t("wb.expandAll"),
                icon: "down",
                run: () =>
                  updateOpen((current) => ({
                    ...Object.fromEntries(Object.entries(current).filter(([k]) => !k.startsWith(prefix))),
                    ...(threads && !filtering
                      ? Object.fromEntries(agents.map((a) => [`${prefix}a:${a.id}`, true]))
                      : {}),
                  })),
              },
              {
                label: t(threads ? "wb.foldProjects" : "wb.collapseAll"),
                icon: "minus",
                disabled: threads && collapsed,
                run: () => {
                  if (threads) {
                    setFolds({});
                    return;
                  }
                  updateOpen((current) => ({
                    ...current,
                    ...Object.fromEntries(agents.map((a) => [`${prefix}a:${a.id}`, false])),
                  }));
                },
              },
            ],
            { align: "end", dismissOnAnchorScroll: true },
          )
        }
      >
        <Icon name="more" cls="sm" />
      </button>
    </div>
  );

  const localCtrl = useLocalHostControl({
    enabled: workspaces.some((w) => Boolean(w.unavailable) && !isRemote(w, host)),
  });

  const recheckHost = (hostKey: string) => {
    if (!api.host.directory || recheckingHosts.has(hostKey)) return;
    setRecheckingHosts((prev) => new Set(prev).add(hostKey));
    void api.host.directory
      .recheck(hostKey, { reason: "manual" })
      .catch(() => {})
      .finally(() => {
        setRecheckingHosts((prev) => {
          const next = new Set(prev);
          next.delete(hostKey);
          return next;
        });
      });
  };

  const renderHostHeader = (src: HostSourceSummary) => {
    const name = labels.name(src);
    const offline = src.connection !== "live" && !isQuietReconnect(src);
    const needsPairing = !src.local && src.connection === "unauthorized";
    const retrying = recheckingHosts.has(src.key);
    return (
      <div className="sb-host-head" data-host-key={src.key} data-conn={src.connection}>
        <span className="ell" title={name}>
          {name}
        </span>
        {offline ? (
          <span className="sb-host-state">{t(needsPairing ? "conn.authExpired" : `conn.${src.connection}`)}</span>
        ) : null}
        {needsPairing && api.platform.remoteHosts ? (
          <button
            type="button"
            className="btn xs ghost"
            aria-label={`${t("host.repairShort")} · ${name}`}
            onClick={() =>
              void import("../settings/host/HostConnections.tsx").then(({ openPairRemoteHostDialog }) =>
                openPairRemoteHostDialog(api, { repairHostKey: src.key, repairHostName: name }),
              )
            }
          >
            {t("host.repairShort")}
          </button>
        ) : offline && !needsPairing && api.host.directory ? (
          <button
            type="button"
            className="btn xs ghost"
            disabled={retrying}
            aria-label={`${t("common.retry")} · ${name}`}
            onClick={() => recheckHost(src.key)}
          >
            {retrying ? <span className="spin" /> : t("common.retry")}
          </button>
        ) : null}
      </div>
    );
  };

  const renderHostError = (src: HostSourceSummary) => {
    if (src.local || src.connection === "live" || src.connection === "unauthorized" || isQuietReconnect(src))
      return null;
    const detail = connectionIssue(src.error, t, "sidebar");
    return detail ? <SidebarInlineEmpty d={1} text={detail} /> : null;
  };

  // Agent activity can change row order and badges, but never the worktree
  // forest or which workspace families can be moved.
  const projectFamilies = useMemo(
    () =>
      orderedProjects.map((project) => {
        const familyEntries = orderWorkspacesAsFamilies(
          workspacesOf(project.id, workspaces, sidebarOrder.workspaces[project.id]),
        );
        return { project, familyEntries, wsCanMove: workspaceMoveFlags(familyEntries) };
      }),
    [orderedProjects, workspaces, sidebarOrder.workspaces],
  );

  const locationLabels = useLocationLabels(filterText, labels);
  const visibleProjects = useMemo(() => {
    const out: {
      project: Project;
      conversations: Agent[];
      workspaces: {
        ws: Workspace;
        isFamilyChild: boolean;
        depth: number;
        parentBranch: string | null;
        filteredRows: Agent[] | null;
        roots: Agent[];
      }[];
      wsFamilyEntries: WorkspaceFamilyEntry[];
      visibleWsIds: string[];
      topLevelWsCount: number;
      wsCanMove: Map<string, { up: boolean; down: boolean }>;
    }[] = [];

    for (const { project, familyEntries, wsCanMove } of projectFamilies) {
      const matchedWorkspaces: (typeof out)[number]["workspaces"] = [];
      const wsFamilyEntries: WorkspaceFamilyEntry[] = [];
      // The forest is in preorder. Hidden parents pass their nearest visible ancestor
      // to their children. Keep the actual ancestry intact for reorder operations.
      const visibleDepthAt: number[] = [];

      for (const entry of familyEntries) {
        const { ws, depth, parentBranch } = entry;
        const parentDepth = visibleDepthAt[depth - 1] ?? -1;
        const roots = (idx.roots.get(ws.id) ?? []).filter((a) => showArchived || !a.archived);
        let filteredRows: Agent[] | null = null;
        if (filtering) {
          const displayNames = locationLabels(project, ws);
          filteredRows = roots.filter(
            (agent) =>
              (status === "all" || agentStatusFilter(agent) === status) &&
              matchesWorkbenchQuery(
                agent,
                ws,
                project,
                filterText,
                displayNames,
                workspacesById.get(agent.workspaceId),
              ),
          );
          const wsNameMatched = Boolean(
            q && status === "all" && matchesLocation(ws, project, filterText, displayNames),
          );
          if (
            !filteredRows.length &&
            !wsNameMatched &&
            !filterSessionList(runtimeSessionsByWs.get(ws.id) ?? []).length
          ) {
            visibleDepthAt[depth] = parentDepth;
            continue;
          }
        }
        // Reserve the last column for agents and sessions. At the limit, worktrees
        // share a sibling rail so the trunk cannot jump columns between rows.
        const visibleDepth = Math.min(3, parentDepth + 1);
        visibleDepthAt[depth] = visibleDepth;
        matchedWorkspaces.push({
          ws,
          isFamilyChild: visibleDepth > 0,
          depth: visibleDepth,
          parentBranch,
          filteredRows,
          roots,
        });
        wsFamilyEntries.push(entry);
      }

      if (filtering && !matchedWorkspaces.length) continue;
      const visibleWsIds = matchedWorkspaces.map(({ ws }) => ws.id);
      const topLevelWsCount = matchedWorkspaces.filter((x) => !x.isFamilyChild).length;
      out.push({
        project,
        workspaces: matchedWorkspaces,
        conversations: threads
          ? matchedWorkspaces
              .flatMap((entry) => entry.filteredRows ?? entry.roots)
              .sort(projectRootComparator(sort, sidebarOrder.agents[`p:${project.id}`], recentTimestamps))
          : [],
        wsFamilyEntries,
        visibleWsIds,
        topLevelWsCount,
        wsCanMove,
      });
    }
    return out;
  }, [
    projectFamilies,
    threads,
    sort,
    sidebarOrder.agents,
    recentTimestamps,
    workspacesById,
    idx,
    showArchived,
    filterSessionList,
    runtimeSessionsByWs,
    filtering,
    status,
    filterText,
    q,
    locationLabels,
  ]);

  const getMountedSessions = useCallback(
    (agentId: string): RuntimeSessionView[] => filterSessionList(ownership.sessionsByAgent.get(agentId) ?? []),
    [filterSessionList, ownership],
  );

  // Collect every runtime session mounted directly beneath a rendered Agent row so it never duplicates
  // into the Workspace's standalone session subgroup or the unbound Host sessions section.
  const { mountedWorkspaceByTab, mountedCountByWs, mountedOwnerByTab } = useMemo(() => {
    const mountedWorkspaceByTab = new Map<string, string>();
    const mountedOwnerByTab = new Map<string, Agent>();
    const byWs = new Map<string, number>();
    const visitAgent = (a: Agent, walkKids: boolean) => {
      const owned = getMountedSessions(a.id);
      if (owned.length > 0) {
        const wsId = displayWorktrees.get(a.id) ?? a.workspaceId;
        for (const sess of owned) {
          mountedWorkspaceByTab.set(sess.tabKey, wsId);
          mountedOwnerByTab.set(sess.tabKey, a);
        }
        byWs.set(wsId, (byWs.get(wsId) ?? 0) + owned.length);
      }
      if (walkKids) {
        for (const kid of visibleKids(idx, a.id, showArchived)) visitAgent(kid, true);
      }
    };
    // Only an owned runtime can contribute a tab. A Host with conversations
    // alone needs no second traversal of the entire tree after each update.
    if (ownership.sessionsByAgent.size) {
      for (const entry of visibleProjects) {
        for (const wEntry of entry.workspaces) {
          if (wEntry.filteredRows) {
            for (const agent of wEntry.filteredRows) visitAgent(agent, false);
          } else {
            for (const root of wEntry.roots) visitAgent(root, true);
          }
        }
      }
    }
    return { mountedWorkspaceByTab, mountedCountByWs: byWs, mountedOwnerByTab };
  }, [displayWorktrees, getMountedSessions, idx, ownership.sessionsByAgent, showArchived, visibleProjects]);

  const sessionKey = activeTerminalHostId ? termKey(activeTerminalHostId) : current;
  const displayedWsId =
    current && keyType(current) === "agent"
      ? displayWorktrees.get(keyArg(current))
      : sessionKey && mountedWorkspaceByTab.get(sessionKey);
  const activeWsId = current?.startsWith("team:") ? null : (displayedWsId ?? selectedWsId);
  // A reveal is temporary. Closing a revealed folder wins until the next selection.
  const activeAgent = current?.startsWith("agent:") ? idx.byId.get(keyArg(current)) : undefined;
  const mountedOwner = sessionKey ? mountedOwnerByTab.get(sessionKey) : undefined;
  const { path: reveal, root: selectedRoot } = useMemo(() => {
    const path = new Set<string>();
    if (current?.startsWith("team:")) {
      const { id, workspace } = teamTarget(current);
      path.add(teamTab(id));
      if (workspace) path.add(teamTab(id, workspace));
    }
    let root = activeAgent ?? mountedOwner;
    if (!root) return { path, root };
    if (mountedOwner && !activeAgent) path.add(`a:${mountedOwner.id}`);
    while (root.parentId && !path.has(`a:${root.parentId}`)) {
      const parent = idx.byId.get(root.parentId);
      if (!parent) break;
      path.add(`a:${parent.id}`);
      root = parent;
    }
    const workspace = workspacesById.get(displayWorktrees.get(root.id) ?? root.workspaceId);
    if (!workspace) return { path, root };
    const project = projects.find((p) => p.id === workspace.projectId);
    path.add(`w:${workspace.id}`);
    path.add(`p:${workspace.projectId}`);
    if (project?.groupKey) path.add(`cp:group:${project.groupKey.trim()}`);
    return { path, root };
  }, [activeAgent, current, displayWorktrees, idx, mountedOwner, projects, workspacesById]);
  const revealKey = reveal.size ? [view, current, ...reveal].join("\0") : null;
  // Switching views should reveal the selection. Focusing a worktree's creator
  // from its icon, or changing tabs in Worktrees, should respect saved folds.
  const [selection, setSelection] = useState(() => ({ view, current, locate: false, dismissed: new Set<string>() }));
  // Only overrides belong to a particular tab. Tracking every tab change
  // here would render the entire tree twice even when nothing needs resetting.
  if (
    selection.view !== view ||
    (selection.current !== current && (selection.locate || selection.dismissed.size > 0))
  ) {
    setSelection({ view, current, locate: selection.view !== view, dismissed: new Set() });
  }
  const revealSelection = threads || selection.locate;
  const hiddenByFilter =
    filtering &&
    (current?.startsWith("team:") && teamTarget(current).item && !teamTarget(current).file
      ? !sharedProjects.some((project) => project.rows.some((row) => row.id === current))
      : activeAgent &&
        !visibleProjects.some((p) =>
          p.workspaces.some((entry) => entry.filteredRows?.some((a) => a.id === activeAgent.id)),
        ));
  useLayoutEffect(() => {
    if (!visible || hiddenByFilter || !current || !revealKey) return;
    const node = current.startsWith("agent:") ? `a:${keyArg(current)}` : current;
    const container = scrollRef.current;
    if (!container) return;
    const revealCurrent = () => {
      const selected = container.querySelector<HTMLElement>('.row.agent[aria-current="true"]');
      if (selected?.dataset.node !== node) return;
      selected.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    };
    // The tab switch has invalidated layout. Reveal against the new row
    // positions before paint without forcing layout in an animation frame.
    if (typeof ResizeObserver !== "undefined") return measureAfterLayout(container, revealCurrent);
    const frame = requestAnimationFrame(revealCurrent);
    return () => cancelAnimationFrame(frame);
  }, [visible, revealKey, current, hiddenByFilter]);
  const standaloneUnboundSessions = useMemo(() => {
    const standalone = visibleUnboundSessions.filter((s) => !mountedWorkspaceByTab.has(s.tabKey));
    if (threads) {
      for (const project of visibleProjects) {
        for (const { ws } of project.workspaces) {
          for (const session of filterSessionList(runtimeSessionsByWs.get(ws.id) ?? [])) {
            if (!mountedWorkspaceByTab.has(session.tabKey)) standalone.push(session);
          }
        }
      }
    }
    return standalone;
  }, [mountedWorkspaceByTab, visibleUnboundSessions, threads, visibleProjects, runtimeSessionsByWs, filterSessionList]);
  const keepSession = useCallback(
    (session: RuntimeSessionView) => session.active || isRuntimeSessionActive(session),
    [isRuntimeSessionActive],
  );
  // Keep every visible top-level Agent row in the folded tree. Activity still
  // controls which child conversations, mounted sessions and branch details
  // remain open, including across linked worktrees.
  const foldView = useMemo(() => {
    const expanded = new Set<string>();
    const keptRoots = new Set<string>();
    const keptWorkspaces = new Set<string>();
    if (folded) {
      const visit = (agent: Agent): "selected" | "running" | null => {
        const sessions = getMountedSessions(agent.id);
        const selectedSession = sessions.some(isRuntimeSessionActive);
        let revealChild = selectedSession;
        let running = agentStatusFilter(agent) === "progress" || sessions.some(keepSession);
        for (const child of filtering ? [] : visibleKids(idx, agent.id, showArchived)) {
          const state = visit(child);
          if (state === "selected") revealChild = true;
          if (state === "running") running = true;
        }
        if (revealChild) expanded.add(`a:${agent.id}`);
        if (revealChild || agentKey(agent.id) === current) return "selected";
        return running ? "running" : null;
      };
      for (const { project, workspaces } of visibleProjects) {
        for (const { ws, roots, filteredRows } of workspaces) {
          const sessions = filterSessionList(runtimeSessionsByWs.get(ws.id) ?? []);
          let keep = sessions.some((s) => !mountedWorkspaceByTab.has(s.tabKey) && keepSession(s));
          if (sessions.some((s) => !mountedWorkspaceByTab.has(s.tabKey) && isRuntimeSessionActive(s))) {
            expanded.add(`sess:${ws.id}`);
          }
          for (const root of filteredRows ?? roots) {
            keptRoots.add(root.id);
            if (visit(root)) keep = true;
          }
          if (filteredRows) {
            // Filter results are already flat. Keep matching rows reachable
            // without forcing the workspace open after a manual collapse.
            keep ||= filteredRows.length > 0;
            if (keep) expanded.add(`w:${ws.id}`);
          } else if (roots.length > 0) {
            keptWorkspaces.add(ws.id);
            keep = true;
          }
          if (keep || ws.id === activeWsId) {
            expanded.add(`p:${project.id}`);
            if (project.groupKey) expanded.add(`cp:group:${project.groupKey.trim()}`);
          }
        }
      }
      for (const project of sharedProjects) {
        for (const ws of project.spaces) {
          if (!ws.rows.length) continue;
          expanded.add(project.key);
          keptWorkspaces.add(ws.key);
          if (filtering) expanded.add(ws.key);
        }
      }
      if (standaloneUnboundSessions.some(isRuntimeSessionActive)) expanded.add("host-sessions");
    }
    return { expanded, keptRoots, keptWorkspaces };
  }, [
    folded,
    filtering,
    sharedProjects,
    filterSessionList,
    activeWsId,
    visibleProjects,
    current,
    idx,
    showArchived,
    getMountedSessions,
    keepSession,
    isRuntimeSessionActive,
    runtimeSessionsByWs,
    mountedWorkspaceByTab,
    standaloneUnboundSessions,
  ]);

  function isOpen(id: string, dflt = !threads || !id.startsWith("a:")) {
    const key = prefix + id;
    const saved = filtering ? (filtered?.open[key] ?? true) : (open[key] ?? dflt);
    const project = id.startsWith("p:") || id.startsWith("cp:") || (id.startsWith("team:") && id.endsWith("::"));
    // Threads list conversations directly under projects. Only Worktrees keeps active paths visible.
    if (folds) {
      if (folds[id] !== undefined) return folds[id];
      if (!threads) return foldView.expanded.has(id) || (project && saved);
      if (project || id === "host-sessions") return false;
    }
    return saved || (!filtering && revealSelection && reveal.has(id) && !selection.dismissed.has(id));
  }
  const onSelectedPath = (agent: Agent) => agentKey(agent.id) === current || foldView.expanded.has(`a:${agent.id}`);
  const onlySelection = (id: string) => folded && foldView.expanded.has(id) && folds?.[id] === undefined;

  const shared = sharedProjects.length > 0;
  const renderHead = (projectNodes?: string[]) => {
    const groups = threads ? (projectNodes ?? visibleProjects.map(({ project }) => `p:${project.id}`)) : [];
    if (threads) for (const project of sharedProjects) if (project.source.session) groups.push(project.key);
    if (threads && standaloneUnboundSessions.length) groups.push("host-sessions");
    const collapsed = threads ? groups.length > 0 && !groups.some((node) => isOpen(node)) : folded;
    const toggleProjects = () => {
      if (collapsed && !folds) {
        // Manual disclosures closed every group. Open just the groups, preserving subtask choices.
        updateOpen((current) => ({ ...current, ...Object.fromEntries(groups.map((node) => [prefix + node, true])) }));
        return;
      }
      setFolds(collapsed ? null : {});
    };
    const label = threads
      ? t(collapsed ? (folds ? "wb.restoreProjects" : "wb.expandProjects") : "wb.foldProjects")
      : t(folded ? "wb.restoreTree" : "wb.foldTree");
    return (
      <>
        {renderViewHeader(label, collapsed, threads ? toggleProjects : toggleWorktrees)}
        {hiddenByFilter && tier !== "mobile" ? (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              if (threads) setThreadFolds(null);
              setSelection({ view, current, locate: true, dismissed: new Set() });
              api.ui.getState().set((s) => ({
                wbStatus: "all",
                filter: { ...s.filter, workbench: "" },
              }));
            }}
          >
            {t("wb.view.clear")}
          </button>
        ) : null}
      </>
    );
  };

  // Only leaves with the same line layout share a measurement. Branches keep
  // their own geometry through disclosure, including the closing animation.
  const rowLayout = useCallback(
    (agent: Agent | SharedConversation) => {
      if ("source" in agent) return threads ? "location" : "worktree";
      if (
        idx.kids.has(agent.id) ||
        ownership.sessionsByAgent.has(agent.id) ||
        agent.nativeSubagent ||
        crossAssignments.incoming.has(agent.id) ||
        crossAssignments.outgoing.has(agent.id) ||
        pendingForks.some((fork) => fork.parentId === agent.id)
      )
        return null;
      if (!isTopLevelAgent(agent, idx.byId)) return "child";
      if (!threads) return "worktree";
      const ws = workspacesById.get(displayWorktrees.get(agent.id) ?? agent.workspaceId);
      return ws && ws.role !== "home" ? "location" : threadActions;
    },
    [idx, ownership, crossAssignments, pendingForks, threads, workspacesById, displayWorktrees, threadActions],
  );

  const agentLocation = (agent: Agent) => {
    if (!threads || !isTopLevelAgent(agent, idx.byId)) return;
    const ws = workspacesById.get(displayWorktrees.get(agent.id) ?? agent.workspaceId);
    if (!ws || ws.role === "home") return;
    return ws.branch || labels.workspace(ws);
  };

  const hasPersonal = visibleProjects.some((entry) => entry.project.personal);

  const sessionLiveBadge = (sess: RuntimeSessionView): { meta: string; metaCls: string } | null => {
    if (sess.tone === "acting") {
      return { meta: t("sessions.badge.acting"), metaCls: "sb-sess-live-pill is-acting" };
    }
    if (sess.tone === "attention") {
      return { meta: t("sessions.badge.handoff"), metaCls: "sb-sess-live-pill is-att" };
    }
    return null;
  };

  const renderGhostForkRow = (
    pf: PendingFork,
    opts: {
      d: number;
      hasNextSibling: boolean;
      isAboveActiveSibling: boolean;
      ancestors: readonly AncestorGuide[];
      exiting: boolean;
    },
  ) => (
    <TreeRow
      d={opts.d}
      rails={buildRowRails({
        d: opts.d,
        hasNextSibling: opts.hasNextSibling,
        isSelfOnPath: false,
        isAboveActiveSibling: opts.isAboveActiveSibling,
        hasExpandedChildren: false,
        childrenContainActive: false,
        ancestors: opts.ancestors,
      })}
      title={pf.title}
      {...(opts.exiting ? {} : { node: `forking:${pf.id}` })}
      cls={`agent is-forking${opts.d >= 3 ? " is-child" : ""}${opts.d >= 4 ? " is-deep" : ""}`}
      id={
        <span className="sb-fork-ghost-mark" aria-hidden="true">
          <span className="sb-fork-ghost-ring" />
          <Icon name="branch" cls="xs" />
        </span>
      }
      meta={t("agent.forking")}
      metaCls="sb-fork-pill"
      aria={`${pf.title} · ${t("agent.forking")}`}
    />
  );

  const renderAgentBranch = ({
    agent,
    rowKey,
    position,
    total,
    displayTitle,
    siblings,
    containerKey,
    d,
    hasNextSibling,
    isSelfOnPath,
    isAboveActiveSibling,
    ancestors,
    flat,
  }: {
    agent: Agent | SharedConversation;
    rowKey?: string | number;
    position?: number;
    total?: number;
    displayTitle?: string | undefined;
    siblings: readonly ConversationSummary[];
    containerKey: string;
    d: number;
    hasNextSibling: boolean;
    isSelfOnPath: boolean;
    isAboveActiveSibling: boolean;
    ancestors: readonly AncestorGuide[];
    flat: boolean;
  }) => {
    if ("source" in agent) {
      const by = t("team.by", { name: agent.author });
      const state = t(agent.attention ? attentionKey(agent.attention) : stateKey(agent.state));
      const avatar = <CreatorMark row={agent} state={state} />;
      return (
        <div key={rowKey ?? agent.id} className="sb-agent-node" data-flip-key={agent.id} data-depth={d}>
          <SidebarConversationRow
            d={d}
            position={position}
            total={total}
            title={agent.title}
            id={avatar}
            tabKey={agent.id}
            node={agent.id}
            current={current === agent.id}
            thread={threads ? threadActions : undefined}
            location={threads ? agent.workspaceName : undefined}
            conversation={agent}
            stateLabel={state}
            aria={[agent.title, by, agent.workspaceName, state].join(" · ")}
            rails={buildRowRails({
              d,
              hasNextSibling,
              isSelfOnPath,
              isAboveActiveSibling,
              ancestors,
              hasExpandedChildren: false,
              childrenContainActive: false,
            })}
            preview={() => ({ icon: avatar, summary: by, detail: [agent.workspaceName, state].join(" · ") })}
            menu={() => agentMenuItems(api, agent)}
          />
        </div>
      );
    }
    const compact = onlySelection(`a:${agent.id}`);
    const allKids = flat ? [] : visibleKids(idx, agent.id, showArchived);
    const kids = compact ? allKids.filter(onSelectedPath) : allKids;
    const childPendingForks =
      flat || filtering || compact
        ? []
        : pendingForks.filter((pf) => pf.workspaceId === agent.workspaceId && pf.parentId === agent.id);
    const sessions = getMountedSessions(agent.id);
    const ownedSessions = compact ? sessions.filter(isRuntimeSessionActive) : sessions;
    const hasAttachedChildren = kids.length > 0 || ownedSessions.length > 0 || childPendingForks.length > 0;
    const expanded = isOpen(`a:${agent.id}`);
    const isForkingSource = pendingForks.some((pf) => pf.sourceAgentId === agent.id);
    const isFreshFork = Boolean(recentForkIds[agent.id]);
    const hasFreshOwnedSession = ownedSessions.some((s) => freshSessionKeys.has(s.tabKey));
    const key = agentKey(agent.id);
    const isSelfActive = current === key;
    const activeChildIdx =
      !flat && expanded
        ? kids.findIndex((kid) =>
            subtreeHasActive(
              idx,
              kid,
              current,
              showArchived,
              isOpen,
              false,
              getMountedSessions,
              isRuntimeSessionActive,
            ),
          )
        : -1;
    const allMountedExpanded = isOpen(`asess:${agent.id}`, false);
    const visibleMounted =
      ownedSessions.length > MAX_INLINE_MOUNTED_SESSIONS && !allMountedExpanded
        ? ownedSessions.slice(0, MAX_INLINE_MOUNTED_SESSIONS)
        : ownedSessions;
    const hiddenMountedCount = ownedSessions.length - visibleMounted.length;
    const activeMountedIdx = expanded ? visibleMounted.findIndex(isRuntimeSessionActive) : -1;
    const activeInHiddenMounted =
      expanded && hiddenMountedCount > 0 && ownedSessions.slice(visibleMounted.length).some(isRuntimeSessionActive);
    const childrenContainActive = activeChildIdx >= 0 || activeMountedIdx >= 0 || activeInHiddenMounted;
    const n = flat ? 0 : descendantAttention(idx, agent.id);
    const fork = agent.forkOf ? idx.byId.get(agent.forkOf) : undefined;
    const blocker = archiveBlockers.get(agent.id);
    const archiveWhy =
      agent.archived && archivedWorkspaces.has(agent.workspaceId)
        ? t("agent.restoreBlocked.workspace")
        : blocker
          ? formatAgentArchiveBlocker(t, blocker)
          : false;

    const slot = siblingOrder(siblings, containerKey).get(agent.id);
    const sameBucketIds = slot?.ids ?? [];
    const canReorderAgent = !filtering && !flat && !compact && sameBucketIds.length > 1;
    const isAgentDragging = dragging?.kind === "agent" && dragging.id === agent.id;
    const agentDropSide =
      dropTarget?.kind === "agent" && dropTarget.containerKey === containerKey && dropTarget.targetId === agent.id
        ? dropTarget.side
        : null;
    const bucketPos = slot?.position ?? -1;
    const canAgentUp = canReorderAgent && bucketPos > 0;
    const canAgentDown = canReorderAgent && bucketPos >= 0 && bucketPos < sameBucketIds.length - 1;

    // Top-level threads have no incoming trunk to continue through their children.
    const childAncestors = d >= 2 && hasNextSibling ? [...ancestors, { g: d, path: isAboveActiveSibling }] : ancestors;

    const crossOut = crossAssignments.outgoing.get(agent.id);
    const crossOutActive = crossOut?.filter((asgn) => asgn.status !== "completed" && asgn.status !== "failed");
    const crossOutAttention = crossOut?.some((asgn) => {
      if (
        asgn.status === "pending_gate" ||
        asgn.status === "blocked" ||
        asgn.status === "failed" ||
        asgn.status === "unknown" ||
        asgn.status === "partial"
      ) {
        return true;
      }
      const target = asgn.toAgent?.agentId ? idx.byId.get(asgn.toAgent.agentId) : undefined;
      return Boolean(target && !target.archived && agentStatusFilter(target) === "needs");
    });
    const crossOutTone = crossOutAttention ? "is-att" : crossOutActive?.length ? "is-run" : "is-done";
    const crossOutCount = crossOutActive?.length || crossOut?.length || 0;
    const crossIn = crossAssignments.incoming.get(agent.id);
    const crossInParent = crossIn ? idx.byId.get(crossIn.fromAgent.agentId) : undefined;

    const nativeSub = agent.nativeSubagent;
    const collapsedKidsMeta = kids.length > 0 && !expanded ? String(kids.length) : undefined;

    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: HTML5 drag-and-drop reorder target for sibling Agent rows
      <div
        key={rowKey ?? agent.id}
        className="sb-agent-node"
        data-flip-key={agent.id}
        data-has-kids={hasAttachedChildren ? "true" : undefined}
        data-kids-open={hasAttachedChildren && expanded ? "true" : undefined}
        data-native-subagent={nativeSub ? "true" : undefined}
        data-depth={Math.min(d, 4)}
        data-dragging={isAgentDragging ? "true" : undefined}
        data-drop-side={agentDropSide ?? undefined}
        onDragOver={(e) => {
          const active = dragRef.current;
          if (
            !canReorderAgent ||
            !active ||
            active.kind !== "agent" ||
            active.containerKey !== containerKey ||
            active.archived !== agent.archived ||
            active.pinned !== agent.pinned
          ) {
            return;
          }
          e.stopPropagation();
          const side = resolveEffectiveDropSide(sameBucketIds, active.id, agent.id, pointerDropSide(e));
          if (!side) {
            if (dropTargetRef.current?.kind === "agent" && dropTargetRef.current.targetId === agent.id) {
              setDropTarget(null);
            }
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDropTarget({ kind: "agent", containerKey, targetId: agent.id, side });
        }}
        onDrop={(e) => {
          const active = dragRef.current;
          if (
            !canReorderAgent ||
            !active ||
            active.kind !== "agent" ||
            active.containerKey !== containerKey ||
            active.archived !== agent.archived ||
            active.pinned !== agent.pinned
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          const fallbackSide =
            e.clientX === 0 &&
            e.clientY === 0 &&
            dropTargetRef.current?.kind === "agent" &&
            dropTargetRef.current.targetId === agent.id
              ? dropTargetRef.current.side
              : pointerDropSide(e);
          const side = resolveEffectiveDropSide(sameBucketIds, active.id, agent.id, fallbackSide);
          if (side) {
            const next = moveIdInList(sameBucketIds, active.id, agent.id, side);
            if (next) commitAgentOrder(containerKey, sameBucketIds, next);
          }
          clearDrag();
        }}
      >
        {agentDropSide ? (
          <span
            className="sb-drop-line"
            data-side={agentDropSide}
            style={
              {
                "--d": Math.min(d, TREE_CAP),
                "--drop-indent":
                  "calc(var(--rail-origin, 16px) + (var(--d, 2) - 2) * var(--rail-step, 20px) + var(--rail-offset, 10px))",
              } as CSSProperties
            }
            aria-hidden="true"
          />
        ) : null}
        <SidebarAgentRow
          agent={agent}
          displayTitle={displayTitle}
          thread={threads && d === 1 ? threadActions : undefined}
          location={agentLocation(agent)}
          position={position}
          total={total}
          actions={agentRowActions}
          d={d}
          ancestors={ancestors}
          hasNextSibling={hasNextSibling}
          isSelfOnPath={isSelfOnPath}
          isAboveActiveSibling={isAboveActiveSibling}
          isForkingSource={isForkingSource}
          isFreshFork={isFreshFork}
          expanded={expanded}
          hasAttachedChildren={hasAttachedChildren}
          childrenContainActive={childrenContainActive}
          isSelfActive={isSelfActive}
          attentionCount={n}
          collapsedKidsMeta={collapsedKidsMeta}
          parentTitle={d > TREE_CAP && agent.parentId ? idx.byId.get(agent.parentId)?.title : undefined}
          forkTitle={fork?.title}
          crossOutTone={crossOutTone}
          crossOutCount={crossOutCount}
          coordinationId={(crossOutActive?.[0] ?? crossOut?.[0])?.coordinationId}
          supervisorId={crossInParent?.id}
          supervisorCompanion={crossIn && !crossInParent ? assignmentCompanion(crossIn, companions) : undefined}
          supervisorTitle={crossInParent?.title}
          collapsedSessions={!expanded && ownedSessions.length ? summarizeOwnedSessions(ownedSessions) : undefined}
          hasFreshOwnedSession={hasFreshOwnedSession}
          containerKey={containerKey}
          canAgentUp={canAgentUp}
          canAgentDown={canAgentDown}
          archiving={archivingIds.has(agent.id)}
          archiveWhy={archiveWhy}
          toggle={hasAttachedChildren ? toggle : noRowAction}
          moveAgent={canReorderAgent && slot ? slot.move : noRowAction}
        />
        <SidebarCollapse open={expanded && hasAttachedChildren} instant={revealingMatches}>
          {() => (
            <>
              {!flat && childPendingForks.length > 0 ? (
                <SidebarPresenceList
                  items={childPendingForks}
                  getKey={(pf) => pf.id}
                  enabled={!filtering}
                  renderItem={(entry, pi, list) =>
                    renderGhostForkRow(entry.item, {
                      d: d + 1,
                      hasNextSibling: pi < list.length - 1 || kids.length > 0 || ownedSessions.length > 0,
                      isAboveActiveSibling: activeChildIdx >= 0 || activeMountedIdx >= 0 || activeInHiddenMounted,
                      ancestors: childAncestors,
                      exiting: entry.exiting,
                    })
                  }
                />
              ) : null}
              {!flat && kids.length > 0 ? (
                <SubagentList
                  agents={kids}
                  keepVisible={(kid, index) =>
                    index === activeChildIdx ||
                    visibleKids(idx, kid.id, showArchived).length > 0 ||
                    getMountedSessions(kid.id).length > 0
                  }
                  tree={{
                    node: `subagents:${agent.id}`,
                    d: d + 1,
                    rails: buildRowRails({
                      d: d + 1,
                      hasNextSibling: ownedSessions.length > 0,
                      isSelfOnPath: false,
                      isAboveActiveSibling: activeMountedIdx >= 0 || activeInHiddenMounted,
                      hasExpandedChildren: false,
                      childrenContainActive: false,
                      ancestors: childAncestors,
                    }),
                  }}
                  renderAgent={(kid, ki, hasNext, title) =>
                    renderAgentBranch({
                      agent: kid,
                      displayTitle: title,
                      siblings: kids,
                      containerKey: subagentOrderKey(view, agent.id),
                      d: d + 1,
                      hasNextSibling: hasNext || ownedSessions.length > 0,
                      isSelfOnPath: ki === activeChildIdx,
                      isAboveActiveSibling:
                        (activeChildIdx >= 0 && ki < activeChildIdx) || activeMountedIdx >= 0 || activeInHiddenMounted,
                      ancestors: childAncestors,
                      flat: false,
                    })
                  }
                />
              ) : null}
              <SidebarPresenceList
                items={visibleMounted}
                getKey={(sess) => sess.tabKey}
                enabled={!filtering}
                renderItem={(entry, si, list) => {
                  const sess = entry.item;
                  const active = !entry.exiting && isRuntimeSessionActive(sess);
                  const isFresh = !entry.exiting && freshSessionKeys.has(sess.tabKey);
                  const liveBadge = sessionLiveBadge(sess);
                  const sessRails = buildRowRails({
                    d: d + 1,
                    hasNextSibling: si < list.length - 1 || hiddenMountedCount > 0,
                    isSelfOnPath: active,
                    isAboveActiveSibling:
                      (activeMountedIdx >= 0 &&
                        list.slice(si + 1).some((later) => !later.exiting && isRuntimeSessionActive(later.item))) ||
                      activeInHiddenMounted,
                    hasExpandedChildren: false,
                    childrenContainActive: false,
                    ancestors: childAncestors,
                  });
                  return (
                    <TreeRow
                      d={d + 1}
                      leaf={!entry.exiting}
                      rails={sessRails}
                      title={sess.title}
                      cls={`sb-sess-row is-mounted${sess.needsAttention ? " is-att" : ""}${sess.tone === "acting" ? " is-acting" : ""}${isFresh ? " is-fresh" : ""}`}
                      current={active}
                      tabKey={entry.exiting ? undefined : sess.tabKey}
                      tip={`${sess.title} · ${sess.stateLabel}`}
                      id={<SidebarSessionMark sess={sess} />}
                      {...(liveBadge ? { meta: liveBadge.meta, metaCls: liveBadge.metaCls } : {})}
                      {...(entry.exiting
                        ? {}
                        : {
                            node: `asessitem:${sess.tabKey}`,
                            onOpen: () => openRuntimeSession(sess),
                            onContextMenu: (e) => {
                              e.preventDefault();
                              api.overlays.menu(e.currentTarget, runtimeSessionMenu(sess), {
                                point: { x: e.clientX, y: e.clientY },
                              });
                            },
                            onLongPress: ({ x, y }, anchor) => {
                              api.overlays.menu(anchor, runtimeSessionMenu(sess), {
                                point: { x, y },
                              });
                            },
                            hov: (
                              <>
                                <button
                                  type="button"
                                  className="ibtn"
                                  data-tip={t("sessions.endSession")}
                                  aria-label={t("sessions.endSession")}
                                  onClick={() => endRuntimeSession(sess)}
                                >
                                  <Icon name="x" />
                                </button>
                                <button
                                  type="button"
                                  className="ibtn"
                                  aria-label={t("common.more")}
                                  aria-haspopup="menu"
                                  onClick={(e) =>
                                    api.overlays.menu(e.currentTarget, runtimeSessionMenu(sess), { align: "end" })
                                  }
                                >
                                  <Icon name="more" />
                                </button>
                              </>
                            ),
                          })}
                    />
                  );
                }}
              />
              {hiddenMountedCount > 0 ? (
                <TreeRow
                  d={d + 1}
                  leaf
                  rails={buildRowRails({
                    d: d + 1,
                    hasNextSibling: false,
                    isSelfOnPath: activeInHiddenMounted,
                    isAboveActiveSibling: false,
                    hasExpandedChildren: false,
                    childrenContainActive: false,
                    ancestors: childAncestors,
                  })}
                  title={t("sessions.moreCount", { n: hiddenMountedCount })}
                  node={`asessmore:${agent.id}`}
                  cls="sb-sess-more-row"
                  onOpen={() => toggle(`asess:${agent.id}`, false)}
                  id={
                    <span className="sb-sess-group-ic" aria-hidden="true">
                      <Icon name="plus" cls="xs" />
                    </span>
                  }
                />
              ) : null}
            </>
          )}
        </SidebarCollapse>
      </div>
    );
  };

  const previewStats = (workspaceIds: string[], project = false) => {
    const ids = new Set(workspaceIds);
    let total = 0;
    let progress = 0;
    let needs = 0;
    for (const agent of agents) {
      if (agent.archived || !ids.has(displayWorktrees.get(agent.id) ?? agent.workspaceId)) continue;
      total++;
      const status = agentStatusFilter(agent);
      if (status === "progress") progress++;
      if (status === "needs") needs++;
    }
    return (
      <>
        {project ? (
          <PreviewStat icon="panelL" count={ids.size} label={t("host.workspaceCount", { n: ids.size })} />
        ) : null}
        <PreviewStat icon="agent" count={total} label={t("project.agentCount", { n: total })} />
        {progress ? (
          <PreviewStat
            icon="bolt"
            count={progress}
            label={joinLocalizedClauses([t("wb.status.progress"), progress.toLocaleString(locale)], locale)}
          />
        ) : null}
        {needs ? (
          <PreviewStat
            icon="bell"
            count={needs}
            label={joinLocalizedClauses([t("wb.status.needs"), needs.toLocaleString(locale)], locale)}
          />
        ) : null}
      </>
    );
  };
  const projectPreview = (project: Project, workspaceIds: string[]) => ({
    icon: <ProjectAvatar project={project} workspaces={workspaces} size="lg" />,
    summary: previewStats(workspaceIds, true),
    action: {
      label: t("project.detail"),
      open: () => api.openTab(`project:${project.id}`, { dest: "workbench", beside: true }),
    },
  });

  // Pick execution locations from the complete project, even when a search hides some of them.
  const newConversation = (anchor: HTMLElement, project: Project, members: readonly Project[] = [project]) => {
    const ids = new Set(members.map((member) => member.id));
    const targets = projectFamilies.flatMap((item) =>
      ids.has(item.project.id) ? item.familyEntries.map(({ ws }) => ws) : [],
    );
    if (!targets.length) return api.actions.addWorkspace(project.id);
    if (targets.length === 1 && targets[0]) return api.actions.newAgent(targets[0].id);

    // Match the draft's project picker. Keep the explicit choice across Hosts.
    const currentId = activeAgent?.workspaceId ?? selectedWsId;
    const target =
      members.length === 1
        ? pickDefaultWorkspaceForProject(orderProjectWorkspaces(targets), currentId)
        : targets.find((ws) => ws.id === currentId);
    if (target) return api.actions.newAgent(target.id);
    api.overlays.menu(
      anchor,
      targets.map((ws) => {
        const source = members.length > 1 && api.host.directory?.sourceForWorkspace(ws.id);
        return {
          label: [source && labels.name(source), labels.workspace(ws), ws.branch !== ws.name && ws.branch]
            .filter(Boolean)
            .join(" · "),
          icon: ws.branch ? "branch" : "folder",
          run: () => api.actions.newAgent(ws.id),
        };
      }),
    );
  };
  const createButton = (run: (button: HTMLElement) => void, workspaceFor?: string) => (
    <button
      type="button"
      className="ibtn sb-project-create"
      data-tip={workspaceFor === undefined ? t("wb.view.start") : t("project.addWorkspaceIn", { name: workspaceFor })}
      aria-label={t(workspaceFor === undefined ? "wb.view.start" : "project.addWorkspace")}
      onClick={(e) => run(e.currentTarget)}
    >
      <Icon name="plus" />
    </button>
  );
  const projectCreateButton = (project: Project, hasWorkspace: boolean, members?: readonly Project[]) =>
    threads && hasWorkspace
      ? createButton((button) => newConversation(button, project, members))
      : createButton(() => api.actions.addWorkspace(project.id), project.name);

  const renderConversations = (
    rows: readonly (Agent | SharedConversation)[],
    containerKey: string,
    {
      d,
      selected = rows.findIndex((row) => row.id === current),
      ancestors = ROOT_GUIDES,
      siblings = rows,
      flat = filtering,
      followed = false,
      activeBelow = false,
    }: {
      d: number;
      selected?: number;
      ancestors?: readonly AncestorGuide[];
      siblings?: readonly ConversationSummary[];
      flat?: boolean;
      followed?: boolean;
      activeBelow?: boolean;
    },
  ) => (
    <SidebarAgentList
      agents={rows}
      layout={rowLayout}
      selected={current?.startsWith("team:") ? current : activeAgent?.id}
      dragging={dragging?.kind === "agent" ? dragging.id : undefined}
      renderRow={(agent, i, placement) =>
        renderAgentBranch({
          ...placement,
          agent,
          siblings,
          containerKey,
          d,
          ancestors,
          flat,
          hasNextSibling: i < rows.length - 1 || followed,
          isSelfOnPath: i === selected,
          isAboveActiveSibling: i < selected || activeBelow,
        })
      }
    />
  );

  const emptyConversations = (create?: (button: HTMLElement) => void) => (
    <SidebarInlineEmpty
      d={1}
      text={t("wb.view.empty")}
      {...(create
        ? {
            actionLabel: t("wb.view.start"),
            onAction: (event) => create(event.currentTarget),
          }
        : {})}
    />
  );

  const sharedGroups = shared ? (
    <FlipList orderKey={sharedProjects.map((project) => project.key).join("|")}>
      {sharedProjects.map((project) => {
        const { key, source, name, access, spaces, rows } = project;
        const { open, menu, create } = teamProjectActions(api, source);
        const expanded = !!source.session && isOpen(key);
        const mark = <HostMark host={source.host} size="md" />;
        return (
          <SidebarGroup
            kind="project"
            key={key}
            data-flip-key={key}
            expanded={expanded}
            instant={revealingMatches}
            heading={
              <SidebarProjectRow
                title={name}
                node={key}
                open={expanded}
                onToggle={source.session ? () => toggle(key) : open}
                branchActive={reveal.has(key)}
                id={mark}
                meta={
                  source.session && !source.offline && !source.connecting ? rows.length.toLocaleString(locale) : access
                }
                menu={menu}
                preview={() => ({
                  icon: mark,
                  summary: access,
                  detail: source.session?.connection.activeOrigin ?? source.host.origin,
                  action: { label: t("hover.openSession"), open },
                })}
                hov={threads && create ? createButton(create) : null}
              />
            }
          >
            {() =>
              threads ? (
                rows.length ? (
                  renderConversations(rows, key, { d: 1 })
                ) : (
                  emptyConversations(create)
                )
              ) : (
                <FlipList orderKey={spaces.map((ws) => ws.key).join("|")}>
                  {spaces.map((ws) => {
                    const actions = teamWorkspaceActions(api, source, ws.id);
                    const shown = isOpen(ws.key);
                    const avatar = <EntityAvatar name={ws.name} seed={ws.key} size="sm" />;
                    return (
                      <SidebarGroup
                        kind="workspace"
                        key={ws.key}
                        data-flip-key={ws.key}
                        expanded={
                          ws.rows.length
                            ? shown || (folded && folds?.[ws.key] === undefined && foldView.keptWorkspaces.has(ws.key))
                            : undefined
                        }
                        instant={revealingMatches}
                        heading={
                          <SidebarWorkspacePreview
                            d={1}
                            title={ws.name}
                            mark={avatar}
                            node={ws.key}
                            aria={joinLocalizedClauses([ws.name, name], locale)}
                            tone="is-remote"
                            totalItems={ws.rows.length}
                            attention={!shown && ws.rows.some((row) => row.attention)}
                            expandable={!!ws.rows.length}
                            open={shown}
                            onToggle={() => toggle(ws.key)}
                            onSelect={actions.open}
                            current={current === ws.key}
                            branchActive={reveal.has(ws.key)}
                            create={actions.create}
                            menu={actions.menu}
                            preview={() => ({
                              icon: avatar,
                              summary: name,
                              detail: access,
                              action: { label: t("project.openWorkspace"), open: actions.open },
                            })}
                          />
                        }
                      >
                        {() => renderConversations(ws.rows, ws.key, { d: 2 })}
                      </SidebarGroup>
                    );
                  })}
                </FlipList>
              )
            }
          </SidebarGroup>
        );
      })}
    </FlipList>
  ) : null;

  if (!orderedProjects.length) {
    const hasLiveSource =
      hostSources?.some((source) => source.enabled && source.connection === "live") ?? connection === "live";
    if (!hasLiveSource && (!hasRemoteHost || !hostSources?.some((source) => source.enabled))) {
      return (
        <>
          {renderHead()}
          {sharedGroups ?? <WaitingForProjects />}
        </>
      );
    }
    return (
      <>
        {renderHead()}
        {sharedGroups}
        {hasRemoteHost && hostSources
          ? hostSources
              .filter((src) => src.enabled && src.connection !== "live")
              .map((src) => (
                <div key={src.key} className="sb-host-group" data-host-key={src.key} data-conn={src.connection}>
                  {renderHostHeader(src)}
                  {renderHostError(src)}
                </div>
              ))
          : null}
        {hasLiveSource && !shared ? (
          <SidebarEmptyCard
            art="workspace"
            title={t("wb.emptyProjects")}
            hint={t("wb.emptyProjectsHint")}
            action={{
              label: t("wb.openFolder"),
              icon: "folder",
              primary: true,
              onClick: () => api.actions.addWorkspace(),
            }}
            secondaryAction={{
              label: t("wb.newProject"),
              icon: "plus",
              onClick: () => api.actions.createProject(),
            }}
          />
        ) : null}
      </>
    );
  }

  const projectCount = (entry: (typeof visibleProjects)[number]) =>
    threads ? entry.conversations.length : entry.workspaces.length;

  const renderProjectGroup = (
    entry: (typeof visibleProjects)[number],
    projectIdx: number,
    list: typeof visibleProjects,
    hostKey: string,
    opts?: { hideProjectHeader?: boolean; hideWorkspaceHostPrefix?: boolean },
  ) => {
    const {
      project,
      workspaces: wsEntries,
      wsFamilyEntries,
      visibleWsIds,
      topLevelWsCount,
      wsCanMove,
      conversations,
    } = entry;
    // Thread lists contain roots from the same Agent index, including when
    // filtered. The reveal walk already resolved nested and mounted selections.
    const selectedIndex = selectedRoot ? conversations.indexOf(selectedRoot) : -1;
    const pending =
      threads && !filtering
        ? pendingForks.filter((item) => item.parentId === null && visibleWsIds.includes(item.workspaceId))
        : [];
    const personalName = project.personal
      ? labels.personal(project, api.host.directory?.sourceForProject(project.id))
      : undefined;
    const projectName = personalName ?? project.name;
    const pOpen = opts?.hideProjectHeader ? true : isOpen(`p:${project.id}`);
    const groupSep =
      hasPersonal && projectIdx > 0 && Boolean(project.personal) !== Boolean(list[projectIdx - 1]?.project.personal);
    const visibleProjectIds = list.map((item) => item.project.id);
    const canReorderProject = !filtering && visibleProjectIds.length > 1;
    const isProjectDragging = dragging?.kind === "project" && dragging.id === project.id;
    const projDropSide =
      dropTarget?.kind === "project" && dropTarget.hostKey === hostKey && dropTarget.targetId === project.id
        ? dropTarget.side
        : null;
    const moveProject = (dir: "up" | "down") => {
      if (!canReorderProject) return;
      const next = nudgeIdInList(visibleProjectIds, project.id, dir);
      if (next) commitProjectOrder(visibleProjectIds, next);
    };

    const projDiscovery = !project.personal ? worktreeDiscovery.byProject.get(project.id) : undefined;
    const discCount = projDiscovery ? projDiscovery.candidates.length : 0;

    return (
      <SidebarGroup
        kind="project"
        key={project.id}
        expanded={pOpen}
        instant={revealingMatches}
        data-flip-key={project.id}
        data-personal={project.personal ? "true" : undefined}
        data-group-sep={groupSep ? "true" : undefined}
        data-dragging={isProjectDragging ? "true" : undefined}
        data-drop-side={projDropSide ?? undefined}
        onDragOver={(e) => {
          const active = dragRef.current;
          if (!canReorderProject || !active || active.kind !== "project" || active.hostKey !== hostKey) return;
          e.stopPropagation();
          const side = resolveEffectiveDropSide(visibleProjectIds, active.id, project.id, pointerDropSide(e));
          if (!side) {
            if (dropTargetRef.current?.kind === "project" && dropTargetRef.current.targetId === project.id) {
              setDropTarget(null);
            }
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDropTarget({ kind: "project", hostKey, targetId: project.id, side });
        }}
        onDrop={(e) => {
          const active = dragRef.current;
          if (!canReorderProject || !active || active.kind !== "project" || active.hostKey !== hostKey) return;
          e.preventDefault();
          e.stopPropagation();
          const fallbackSide =
            e.clientX === 0 &&
            e.clientY === 0 &&
            dropTargetRef.current?.kind === "project" &&
            dropTargetRef.current.targetId === project.id
              ? dropTargetRef.current.side
              : pointerDropSide(e);
          const side = resolveEffectiveDropSide(visibleProjectIds, active.id, project.id, fallbackSide);
          if (side) {
            const next = moveIdInList(visibleProjectIds, active.id, project.id, side);
            if (next) commitProjectOrder(visibleProjectIds, next);
          }
          clearDrag();
        }}
        heading={
          <>
            {projDropSide ? (
              <span
                className="sb-drop-line"
                data-side={projDropSide}
                style={{ "--drop-indent": "3px" } as CSSProperties}
                aria-hidden="true"
              />
            ) : null}
            {opts?.hideProjectHeader ? null : (
              <SidebarProjectRow
                preview={() => projectPreview(project, visibleWsIds)}
                title={sbGroupMode === "host" ? project.name : projectName}
                node={`p:${project.id}`}
                cls={`proj${project.personal ? " is-personal" : ""}`}
                open={pOpen}
                onToggle={() => toggle(`p:${project.id}`)}
                draggable={canReorderProject}
                onDragStart={
                  canReorderProject ? (e) => startDrag(e, { kind: "project", id: project.id, hostKey }) : undefined
                }
                onDragEnd={clearDrag}
                onMove={canReorderProject ? moveProject : undefined}
                id={<ProjectAvatar project={project} workspaces={workspaces} size="md" />}
                signals={
                  !filtering && !pOpen && discCount > 0 ? (
                    <button
                      type="button"
                      className="sb-wt-disc-pill num"
                      data-tip={t("wt.disc.sidebarPillTip", { n: discCount })}
                      aria-label={t("wt.disc.sidebarPillTip", { n: discCount })}
                      onClick={(e) => {
                        e.stopPropagation();
                        void import("./WorktreeDiscoveryDialog.tsx").then((m) =>
                          m.openWorktreeDiscoveryDialog(api, project),
                        );
                      }}
                    >
                      +{discCount}
                    </button>
                  ) : undefined
                }
                meta={projectCount(entry).toLocaleString(locale)}
                metaCls="ws-count"
                menu={() => projectMenuItems(api, project)}
                touchMenu={() =>
                  withTouchReorder(
                    projectMenuItems(api, project),
                    canReorderProject && projectIdx > 0 ? () => moveProject("up") : null,
                    canReorderProject && projectIdx < list.length - 1 ? () => moveProject("down") : null,
                  )
                }
                hov={
                  <>
                    {projectCreateButton(project, wsEntries.length > 0)}
                    <button
                      type="button"
                      className="ibtn"
                      data-tip={t("project.detail")}
                      aria-label={t("project.detail")}
                      onClick={() => api.openTab(`project:${project.id}`, { dest: "workbench", beside: true })}
                    >
                      <Icon name="info" />
                    </button>
                  </>
                }
              />
            )}
          </>
        }
      >
        {() => (
          <>
            {!wsEntries.length ? (
              <SidebarInlineEmpty
                d={1}
                text={t("project.empty")}
                actionLabel={t("project.addWorkspace")}
                onAction={() => api.actions.addWorkspace(project.id)}
              />
            ) : threads ? (
              <>
                {pending.length ? (
                  <SidebarPresenceList
                    items={pending}
                    getKey={(item) => item.id}
                    enabled={!filtering}
                    renderItem={(entry, i) =>
                      renderGhostForkRow(entry.item, {
                        d: 1,
                        hasNextSibling: i < pending.length - 1 || conversations.length > 0,
                        isAboveActiveSibling: selectedIndex >= 0,
                        ancestors: [],
                        exiting: entry.exiting,
                      })
                    }
                  />
                ) : null}
                {!conversations.length && !pending.length && !filtering
                  ? emptyConversations((button) => newConversation(button, project))
                  : null}
                {renderConversations(conversations, `p:${project.id}`, { d: 1, selected: selectedIndex })}
              </>
            ) : (
              <FlipList orderKey={visibleWsIds.join("|")}>
                {(() => {
                  const wtTreeMeta = wsEntries.map((entry, wi) => {
                    const d0 = entry.depth;
                    const wsD = 1 + d0;
                    const allItems = entry.filteredRows ?? entry.roots;
                    const entryExpanded = isOpen(`w:${entry.ws.id}`);
                    const compact = folded && !entryExpanded && foldView.keptWorkspaces.has(entry.ws.id);
                    const entryItems = compact
                      ? allItems.filter((agent) => foldView.keptRoots.has(agent.id))
                      : allItems;
                    const allWsSessions = filterSessionList(runtimeSessionsByWs.get(entry.ws.id) ?? []);
                    const standalone = allWsSessions.filter((s) => !mountedWorkspaceByTab.has(s.tabKey));
                    const entrySessions = onlySelection(`sess:${entry.ws.id}`)
                      ? standalone.filter(isRuntimeSessionActive)
                      : compact
                        ? standalone.filter(keepSession)
                        : standalone;
                    const showContents = entryExpanded || compact;
                    const ownSessionActive = showContents && entrySessions.some(isRuntimeSessionActive);
                    const ownActiveIdx = showContents
                      ? entryItems.findIndex((item) =>
                          subtreeHasActive(
                            idx,
                            item,
                            current,
                            showArchived,
                            isOpen,
                            Boolean(entry.filteredRows),
                            getMountedSessions,
                            isRuntimeSessionActive,
                          ),
                        )
                      : -1;
                    const nextEntry = wsEntries[wi + 1];
                    const hasDirectChildWt = nextEntry !== undefined && nextEntry.depth > d0;
                    return {
                      wsD,
                      showContents,
                      hasSessions: standalone.length > 0,
                      sessionAttention: allWsSessions.some((session) => session.needsAttention),
                      totalItems: allItems.length,
                      entryItems,
                      entrySessions,
                      entryExpanded,
                      ownActiveIdx,
                      ownSessionActive,
                      hasDirectChildWt,
                    };
                  });
                  const paths = workspacePaths(wtTreeMeta);
                  return wsEntries.map(({ ws, isFamilyChild, depth, parentBranch, filteredRows }, wi) => {
                    const meta = wtTreeMeta[wi];
                    const path = paths[wi];
                    if (!meta || !path) return null;
                    const wsD = meta.wsD;
                    const source = api.host.directory?.sourceForWorkspace(ws.id);
                    const remote = source ? !source.local : isRemote(ws, host);
                    const hostName =
                      remote && !personalName && !opts?.hideWorkspaceHostPrefix
                        ? labels.name(source) || ws.hostId
                        : null;
                    const expanded = meta.entryExpanded;
                    const roots = meta.entryItems;
                    const wsSessions = meta.entrySessions;
                    const activeItemIdx = meta.ownActiveIdx;
                    const ownSessionActive = meta.ownSessionActive;
                    const sessNodeId = `sess:${ws.id}`;
                    const sessDefaultOpen = wsSessions.length <= 5;
                    const sessExpanded = isOpen(sessNodeId, sessDefaultOpen);
                    const wsPendingForks =
                      filtering || (folded && !expanded)
                        ? []
                        : pendingForks.filter((pf) => pf.workspaceId === ws.id && pf.parentId === null);
                    const showEmptyRow =
                      !isFamilyChild &&
                      !filtering &&
                      !meta.totalItems &&
                      !wsPendingForks.length &&
                      !meta.hasSessions &&
                      !ws.unavailable;
                    const wsOwnChildren = Boolean(
                      ws.unavailable ||
                        meta.totalItems > 0 ||
                        wsPendingForks.length > 0 ||
                        meta.hasSessions ||
                        showEmptyRow,
                    );
                    const descendantWtActive =
                      meta.hasDirectChildWt && path.active && activeItemIdx < 0 && !ownSessionActive;
                    const laterSelfActive = Boolean(path.later);
                    const wtAncestors = path.ancestors;
                    const childAncestors =
                      path.later !== undefined ? [...wtAncestors, { g: wsD, path: laterSelfActive }] : wtAncestors;
                    const childDepth = wsD + 1;

                    const wsRails = buildRowRails({
                      d: wsD,
                      hasNextSibling: path.later !== undefined,
                      isSelfOnPath: path.active,
                      isAboveActiveSibling: laterSelfActive,
                      hasExpandedChildren: (meta.showContents && wsOwnChildren) || meta.hasDirectChildWt,
                      childrenContainActive: activeItemIdx >= 0 || ownSessionActive || descendantWtActive,
                      ancestors: wtAncestors,
                    });
                    const compactPath = formatWorkspacePath(ws.path);
                    const wsCollapsedAtt =
                      !expanded && (meta.sessionAttention || workspaceSignals(idx, ws.id).attention > 0);
                    const hasMountedInWs = (mountedCountByWs.get(ws.id) ?? 0) > 0;
                    const wtOwner = ws.worktree && !ws.primary ? ownership.worktreeInfo.get(ws.id) : undefined;
                    const creator = wtOwner?.linkedAgent ?? wtOwner?.creatorAgent;
                    const unavHasNext =
                      roots.length > 0 || wsPendingForks.length > 0 || wsSessions.length > 0 || meta.hasDirectChildWt;
                    const unavRails = ws.unavailable
                      ? buildRowRails({
                          d: childDepth,
                          hasNextSibling: unavHasNext,
                          isSelfOnPath: false,
                          isAboveActiveSibling: activeItemIdx >= 0 || ownSessionActive || descendantWtActive,
                          hasExpandedChildren: false,
                          childrenContainActive: false,
                          ancestors: childAncestors,
                          isRow: false,
                        })
                      : [];
                    const emptyWsRails = showEmptyRow
                      ? buildRowRails({
                          d: childDepth,
                          hasNextSibling: meta.hasDirectChildWt,
                          isSelfOnPath: false,
                          isAboveActiveSibling: descendantWtActive,
                          hasExpandedChildren: false,
                          childrenContainActive: false,
                          ancestors: childAncestors,
                          isRow: false,
                        })
                      : [];

                    const moveFlags = wsCanMove.get(ws.id);
                    const canWsUp = Boolean(!filtering && moveFlags?.up);
                    const canWsDown = Boolean(!filtering && moveFlags?.down);
                    const canReorderWs = !filtering && (isFamilyChild ? canWsUp || canWsDown : topLevelWsCount > 1);
                    const isWsDragging = dragging?.kind === "workspace" && dragging.id === ws.id;
                    const wsDrop =
                      dropTarget?.kind === "workspace" &&
                      dropTarget.projectId === project.id &&
                      dropTarget.visualAnchorId === ws.id
                        ? dropTarget
                        : null;
                    const moveWorkspace = (dir: "up" | "down") => {
                      if (!canReorderWs) return;
                      const next = nudgeWorkspaceFamily(wsFamilyEntries, ws.id, dir);
                      if (next) commitWorkspaceOrder(project.id, visibleWsIds, next);
                    };

                    return (
                      <SidebarGroup
                        kind="workspace"
                        key={ws.id}
                        className={isFamilyChild ? "is-wt-child" : ""}
                        expanded={wsOwnChildren ? meta.showContents : undefined}
                        instant={revealingMatches}
                        data-wt-depth={depth > 0 ? depth : undefined}
                        data-flip-key={ws.id}
                        data-dragging={isWsDragging ? "true" : undefined}
                        data-drop-side={wsDrop?.visualSide ?? undefined}
                        onDragOver={(e) => {
                          const active = dragRef.current;
                          if (filtering || !active || active.kind !== "workspace" || active.projectId !== project.id) {
                            return;
                          }
                          e.stopPropagation();
                          const res = resolveWorkspaceDrop(wsFamilyEntries, active.id, ws.id, pointerDropSide(e));
                          if (!res) {
                            if (
                              dropTargetRef.current?.kind === "workspace" &&
                              dropTargetRef.current.projectId === project.id
                            ) {
                              setDropTarget(null);
                            }
                            return;
                          }
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          setDropTarget({ kind: "workspace", projectId: project.id, ...res });
                        }}
                        onDrop={(e) => {
                          const active = dragRef.current;
                          if (filtering || !active || active.kind !== "workspace" || active.projectId !== project.id) {
                            return;
                          }
                          e.preventDefault();
                          e.stopPropagation();
                          const res =
                            e.clientX === 0 &&
                            e.clientY === 0 &&
                            dropTargetRef.current?.kind === "workspace" &&
                            dropTargetRef.current.projectId === project.id
                              ? { targetId: dropTargetRef.current.targetId, side: dropTargetRef.current.side }
                              : resolveWorkspaceDrop(wsFamilyEntries, active.id, ws.id, pointerDropSide(e));
                          if (res) {
                            const next = reorderWorkspaceFamilies(wsFamilyEntries, active.id, res.targetId, res.side);
                            if (next) commitWorkspaceOrder(project.id, visibleWsIds, next);
                          }
                          clearDrag();
                        }}
                        heading={
                          <>
                            {wsDrop ? (
                              <span
                                className="sb-drop-line"
                                data-side={wsDrop.visualSide}
                                style={
                                  {
                                    "--drop-indent":
                                      dragging?.kind === "workspace" && dragging.isFamilyChild ? "24px" : "4px",
                                  } as CSSProperties
                                }
                                aria-hidden="true"
                              />
                            ) : null}
                            <SidebarWorkspaceRow
                              ws={ws}
                              name={labels.workspace(ws)}
                              projectName={projectName}
                              remote={remote}
                              hostName={hostName}
                              depth={depth}
                              rails={wsRails}
                              expandable={wsOwnChildren}
                              expanded={expanded}
                              current={activeWsId === ws.id && activeItemIdx < 0 && !ownSessionActive}
                              branchActive={activeItemIdx >= 0 || ownSessionActive}
                              total={meta.totalItems}
                              attention={wsCollapsedAtt}
                              creator={creator}
                              linked={Boolean(wtOwner?.linkedAgent)}
                              label={label}
                              newAgentKbd={newAgentKbd}
                              removing={removingWorktreeIds.has(ws.id)}
                              removeDisabled={Boolean(
                                ws.worktree && !ws.primary && deviceCapabilityReason(t, source, "operate"),
                              )}
                              canReorderWs={canReorderWs}
                              canWsUp={canWsUp}
                              canWsDown={canWsDown}
                              clearDrag={clearDrag}
                              withTouchReorder={withTouchReorder}
                              commands={{
                                toggle: () => toggle(`w:${ws.id}`),
                                remove: () => void handleQuickDeleteWorktree(ws),
                                move: moveWorkspace,
                                startDrag: (event) =>
                                  startDrag(event, {
                                    kind: "workspace",
                                    id: ws.id,
                                    projectId: project.id,
                                    isFamilyChild,
                                  }),
                              }}
                              preview={() => ({
                                icon: <WorkspaceAvatar workspace={ws} size="lg" />,
                                summary: (
                                  <>
                                    {ws.unavailable ? <span>{t("ws.unavailableTag")}</span> : previewStats([ws.id])}
                                    {ws.branch && ws.branch !== ws.name ? (
                                      <span className="sb-preview-branch" data-tip={ws.branch}>
                                        <Icon name="branch" cls="xs" />
                                        <span className="ell">{ws.branch}</span>
                                      </span>
                                    ) : null}
                                  </>
                                ),
                                detail: compactPath ? (
                                  <div
                                    className="sb-preview-path"
                                    data-tip={[
                                      formatWorktreeOwnershipTooltip(wtOwner, t),
                                      depth >= 2 && parentBranch ? t("wt.lineageFrom", { branch: parentBranch }) : null,
                                      ws.path,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  >
                                    {compactPath}
                                  </div>
                                ) : null,
                                action: ws.unavailable
                                  ? undefined
                                  : { label: t("project.openWorkspace"), open: () => switchWorkspace(api, ws.id) },
                              })}
                            />
                          </>
                        }
                      >
                        {() => (
                          <>
                            {ws.unavailable ? (
                              <SidebarInlineEmpty
                                d={childDepth}
                                err
                                rails={unavRails}
                                text={
                                  <>
                                    <Icon name="info" cls="xs" /> {formatUserError(ws.unavailable, t)}
                                  </>
                                }
                                {...(!remote
                                  ? ws.worktree && !ws.primary && connection === "live"
                                    ? {
                                        actionIcon: "trash" as const,
                                        actionLabel: t("wt.remove.action"),
                                        onAction: () => void handleQuickDeleteWorktree(ws),
                                      }
                                    : localCtrl.canStart
                                      ? {
                                          actionIcon: "play" as const,
                                          actionLabel: localCtrl.starting
                                            ? t("host.quickStarting")
                                            : t("host.quickStartShort"),
                                          onAction: () => void localCtrl.startNow(),
                                        }
                                      : {
                                          actionIcon: "server" as const,
                                          actionLabel: t("host.openSettings"),
                                          onAction: () => api.openSettings("host"),
                                        }
                                  : {
                                      actionIcon: "reload" as const,
                                      actionLabel: t("common.retry"),
                                      onAction: () =>
                                        void api.host.directory?.recheck(source?.key, { reason: "manual" }),
                                    })}
                              />
                            ) : null}
                            {filteredRows ? (
                              renderConversations(filteredRows, `w:${ws.id}`, {
                                d: childDepth,
                                selected: activeItemIdx,
                                ancestors: childAncestors,
                                followed: wsSessions.length > 0 || meta.hasDirectChildWt,
                                activeBelow: ownSessionActive || descendantWtActive,
                                siblings: roots,
                                flat: true,
                              })
                            ) : showEmptyRow ? (
                              <SidebarInlineEmpty
                                d={childDepth}
                                rails={emptyWsRails}
                                text={t("wb.noAgents")}
                                actionLabel={t("wb.create")}
                                onAction={() => api.actions.newAgent(ws.id)}
                              />
                            ) : (
                              <>
                                {wsPendingForks.length > 0 ? (
                                  <SidebarPresenceList
                                    items={wsPendingForks}
                                    getKey={(pf) => pf.id}
                                    enabled={!filtering}
                                    renderItem={(entry, pi, list) =>
                                      renderGhostForkRow(entry.item, {
                                        d: childDepth,
                                        hasNextSibling:
                                          pi < list.length - 1 ||
                                          roots.length > 0 ||
                                          wsSessions.length > 0 ||
                                          meta.hasDirectChildWt,
                                        isAboveActiveSibling:
                                          activeItemIdx >= 0 || ownSessionActive || descendantWtActive,
                                        ancestors: childAncestors,
                                        exiting: entry.exiting,
                                      })
                                    }
                                  />
                                ) : null}
                                {renderConversations(roots, `w:${ws.id}`, {
                                  d: childDepth,
                                  selected: activeItemIdx,
                                  ancestors: childAncestors,
                                  followed: wsSessions.length > 0 || meta.hasDirectChildWt,
                                  activeBelow: ownSessionActive || descendantWtActive,
                                  flat: false,
                                })}
                              </>
                            )}
                            <SidebarCollapse open={wsSessions.length > 0} instant={revealingMatches}>
                              {() => (
                                <div className="sb-sess-subgroup">
                                  <TreeRow
                                    d={childDepth}
                                    rails={buildRowRails({
                                      d: childDepth,
                                      hasNextSibling: meta.hasDirectChildWt,
                                      isSelfOnPath: ownSessionActive,
                                      isAboveActiveSibling: descendantWtActive,
                                      hasExpandedChildren: sessExpanded,
                                      childrenContainActive: ownSessionActive,
                                      ancestors: childAncestors,
                                    })}
                                    title={
                                      hasMountedInWs || wsSessions.some((session) => !session.active)
                                        ? t("sessions.standalone")
                                        : t("sessions.live")
                                    }
                                    node={sessNodeId}
                                    cls="sb-sess-group-row"
                                    expandable
                                    chevron
                                    open={sessExpanded}
                                    branchActive={ownSessionActive}
                                    onToggle={() => toggle(sessNodeId, sessDefaultOpen)}
                                    id={
                                      <span className="sb-sess-group-ic" aria-hidden="true">
                                        <Icon name="panels" cls="xs" />
                                      </span>
                                    }
                                    meta={String(wsSessions.length)}
                                    metaCls={!sessExpanded && meta.sessionAttention ? "ws-count is-att" : "ws-count"}
                                  />
                                  <SidebarCollapse open={sessExpanded} instant={revealingMatches}>
                                    {() => {
                                      const sessAncestors = meta.hasDirectChildWt
                                        ? [...childAncestors, { g: childDepth, path: descendantWtActive }]
                                        : childAncestors;
                                      return (
                                        <SidebarPresenceList
                                          items={wsSessions}
                                          getKey={(sess) => sess.tabKey}
                                          enabled={!filtering}
                                          renderItem={(entry, si, list) => {
                                            const sess = entry.item;
                                            const active = !entry.exiting && isRuntimeSessionActive(sess);
                                            const isFresh = !entry.exiting && freshSessionKeys.has(sess.tabKey);
                                            const ownerAgent = ownership.resolveAgent(sess.agentId);
                                            const ownerTag =
                                              sess.terminal?.purpose === "worktree-deps"
                                                ? sess.stateLabel
                                                : (ownerAgent?.title ?? formatRuntimeOwnerTag(sess.ownerKind, t));
                                            const liveBadge = !ownerTag ? sessionLiveBadge(sess) : null;
                                            const sessRails = buildRowRails({
                                              d: childDepth + 1,
                                              hasNextSibling: si < list.length - 1,
                                              isSelfOnPath: active,
                                              isAboveActiveSibling: list
                                                .slice(si + 1)
                                                .some((later) => !later.exiting && isRuntimeSessionActive(later.item)),
                                              hasExpandedChildren: false,
                                              childrenContainActive: false,
                                              ancestors: sessAncestors,
                                            });
                                            return (
                                              <TreeRow
                                                d={childDepth + 1}
                                                leaf={!entry.exiting}
                                                rails={sessRails}
                                                title={sess.title}
                                                cls={`sb-sess-row${sess.needsAttention ? " is-att" : ""}${sess.tone === "acting" ? " is-acting" : ""}${isFresh ? " is-fresh" : ""}`}
                                                current={active}
                                                tabKey={entry.exiting ? undefined : sess.tabKey}
                                                tip={[
                                                  sess.title,
                                                  ownerAgent ? t("sessions.ownerBy", { name: ownerAgent.title }) : null,
                                                  sess.stateLabel,
                                                ]
                                                  .filter(Boolean)
                                                  .join(" · ")}
                                                id={<SidebarSessionMark sess={sess} />}
                                                {...(ownerTag
                                                  ? { meta: ownerTag, metaCls: "sb-sess-owner" }
                                                  : liveBadge
                                                    ? { meta: liveBadge.meta, metaCls: liveBadge.metaCls }
                                                    : {})}
                                                {...(entry.exiting
                                                  ? {}
                                                  : {
                                                      node: `sessitem:${sess.tabKey}`,
                                                      onOpen: () => openRuntimeSession(sess),
                                                      onContextMenu: (e) => {
                                                        e.preventDefault();
                                                        api.overlays.menu(e.currentTarget, runtimeSessionMenu(sess), {
                                                          point: { x: e.clientX, y: e.clientY },
                                                        });
                                                      },
                                                      onLongPress: ({ x, y }, anchor) => {
                                                        api.overlays.menu(anchor, runtimeSessionMenu(sess), {
                                                          point: { x, y },
                                                        });
                                                      },
                                                      hov: (
                                                        <>
                                                          <button
                                                            type="button"
                                                            className="ibtn"
                                                            data-tip={t("sessions.endSession")}
                                                            aria-label={t("sessions.endSession")}
                                                            onClick={() => endRuntimeSession(sess)}
                                                          >
                                                            <Icon name="x" />
                                                          </button>
                                                          <button
                                                            type="button"
                                                            className="ibtn"
                                                            aria-label={t("common.more")}
                                                            aria-haspopup="menu"
                                                            onClick={(e) =>
                                                              api.overlays.menu(
                                                                e.currentTarget,
                                                                runtimeSessionMenu(sess),
                                                                { align: "end" },
                                                              )
                                                            }
                                                          >
                                                            <Icon name="more" />
                                                          </button>
                                                        </>
                                                      ),
                                                    })}
                                              />
                                            );
                                          }}
                                        />
                                      );
                                    }}
                                  </SidebarCollapse>
                                </div>
                              )}
                            </SidebarCollapse>
                          </>
                        )}
                      </SidebarGroup>
                    );
                  });
                })()}
              </FlipList>
            )}
            {!filtering && discCount > 0 ? (
              <button
                type="button"
                className="sb-wt-disc-row"
                onClick={() => {
                  void import("./WorktreeDiscoveryDialog.tsx").then((m) => m.openWorktreeDiscoveryDialog(api, project));
                }}
              >
                <span className="sb-wt-disc-row-ic" aria-hidden="true">
                  <Icon name="branch" cls="xs" />
                </span>
                <span className="sb-wt-disc-row-lbl ell">{t("wt.disc.foundCount", { n: discCount })}</span>
                <span className="sb-wt-disc-row-act">{t("wt.disc.sidebarReview")}</span>
              </button>
            ) : null}
          </>
        )}
      </SidebarGroup>
    );
  };

  const onTreeDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    setDropTarget(null);
  };

  const reconcileBanner =
    unknownWorktreeOps.length > 0 ? (
      <div className="sb-reconcile-banner" role="status">
        <Icon name="info" cls="xs" />
        <span className="grow ell">{t("wt.reconcileBanner.title", { n: unknownWorktreeOps.length })}</span>
        <button
          type="button"
          className="btn xs primary"
          disabled={reconcilingOps}
          onClick={() => void reconcileUnknownOps()}
        >
          {reconcilingOps ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
          <span>{t("wt.reconcileBanner.action")}</span>
        </button>
      </div>
    ) : null;

  const unboundHostSessionsSection =
    standaloneUnboundSessions.length > 0
      ? (() => {
          const hostGroupOpen = isOpen("host-sessions", true);
          const hostSessions = onlySelection("host-sessions")
            ? standaloneUnboundSessions.filter(isRuntimeSessionActive)
            : standaloneUnboundSessions;
          const hasActive = hostSessions.some(isRuntimeSessionActive);
          const hasAtt = standaloneUnboundSessions.some((s) => s.needsAttention);
          return (
            <div className="sb-host-sessions-group">
              <TreeRow
                d={0}
                title={t("sessions.hostGroup")}
                node="host-sessions"
                cls="proj sb-host-sessions-head"
                expandable
                chevron
                open={hostGroupOpen}
                branchActive={hasActive}
                onToggle={() => toggle("host-sessions", true)}
                id={
                  <span className="sb-sess-group-ic" aria-hidden="true">
                    <Icon name="server" cls="sm" />
                  </span>
                }
                meta={String(hostSessions.length)}
                metaCls={!hostGroupOpen && hasAtt ? "ws-count is-att" : "ws-count"}
              />
              <SidebarCollapse open={hostGroupOpen} instant={revealingMatches}>
                {() => (
                  <SidebarPresenceList
                    items={hostSessions}
                    getKey={(sess) => sess.tabKey}
                    enabled={!filtering}
                    renderItem={(entry) => {
                      const sess = entry.item;
                      const active = !entry.exiting && isRuntimeSessionActive(sess);
                      const isFresh = !entry.exiting && freshSessionKeys.has(sess.tabKey);
                      const ownerAgent = ownership.resolveAgent(sess.agentId);
                      const ownerTag = ownerAgent ? ownerAgent.title : formatRuntimeOwnerTag(sess.ownerKind, t);
                      const liveBadge = !ownerTag ? sessionLiveBadge(sess) : null;
                      return (
                        <TreeRow
                          d={1}
                          leaf={!entry.exiting}
                          title={sess.title}
                          cls={`sb-sess-row${sess.needsAttention ? " is-att" : ""}${sess.tone === "acting" ? " is-acting" : ""}${isFresh ? " is-fresh" : ""}`}
                          current={active}
                          tabKey={entry.exiting ? undefined : sess.tabKey}
                          tip={[
                            sess.title,
                            ownerAgent ? t("sessions.ownerBy", { name: ownerAgent.title }) : null,
                            sess.stateLabel,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                          id={<SidebarSessionMark sess={sess} />}
                          {...(ownerTag
                            ? { meta: ownerTag, metaCls: "sb-sess-owner" }
                            : liveBadge
                              ? { meta: liveBadge.meta, metaCls: liveBadge.metaCls }
                              : {})}
                          {...(entry.exiting
                            ? {}
                            : {
                                node: `host-sess:${sess.tabKey}`,
                                onOpen: () => openRuntimeSession(sess),
                                onContextMenu: (e) => {
                                  e.preventDefault();
                                  api.overlays.menu(e.currentTarget, runtimeSessionMenu(sess), {
                                    point: { x: e.clientX, y: e.clientY },
                                  });
                                },
                                onLongPress: ({ x, y }, anchor) => {
                                  api.overlays.menu(anchor, runtimeSessionMenu(sess), { point: { x, y } });
                                },
                                hov: (
                                  <>
                                    <button
                                      type="button"
                                      className="ibtn"
                                      data-tip={t("sessions.endSession")}
                                      aria-label={t("sessions.endSession")}
                                      onClick={() => endRuntimeSession(sess)}
                                    >
                                      <Icon name="x" />
                                    </button>
                                    <button
                                      type="button"
                                      className="ibtn"
                                      aria-label={t("common.more")}
                                      aria-haspopup="menu"
                                      onClick={(e) =>
                                        api.overlays.menu(e.currentTarget, runtimeSessionMenu(sess), { align: "end" })
                                      }
                                    >
                                      <Icon name="more" />
                                    </button>
                                  </>
                                ),
                              })}
                        />
                      );
                    }}
                  />
                )}
              </SidebarCollapse>
            </div>
          );
        })()
      : null;

  if (hasRemoteHost && hostSources) {
    if (multiHost && sbGroupMode === "project") {
      // Unified CompositeProject mode (default on multi-Host): merges Projects sharing `groupKey`
      // into one logical Project node with a name above each Host's workspaces.
      type CompositeBucket = {
        key: string;
        primary: (typeof visibleProjects)[number];
        members: Array<{
          entry: (typeof visibleProjects)[number];
          source: HostSourceSummary | undefined;
          hostKey: string;
        }>;
      };
      const defaultHostKey = hostSources.find((src) => src.local)?.key ?? hostSources[0]?.key ?? "local";
      const buckets: CompositeBucket[] = [];
      const bucketByKey = new Map<string, CompositeBucket>();
      for (const entry of visibleProjects) {
        const gk = !entry.project.personal ? entry.project.groupKey?.trim() : null;
        const cKey = gk ? `group:${gk}` : `project:${entry.project.id}`;
        const src =
          api.host.directory?.sourceForProject(entry.project.id) ?? hostSources.find((s) => s.key === defaultHostKey);
        const hostKey = src?.key ?? defaultHostKey;
        const existing = bucketByKey.get(cKey);
        if (existing) {
          existing.members.push({ entry, source: src, hostKey });
        } else {
          const bucket: CompositeBucket = {
            key: cKey,
            primary: entry,
            members: [{ entry, source: src, hostKey }],
          };
          bucketByKey.set(cKey, bucket);
          buckets.push(bucket);
        }
      }

      const offlineEmptyHosts = hostSources.filter(
        (src) =>
          !src.local &&
          src.enabled &&
          src.connection !== "live" &&
          !visibleProjects.some((e) => api.host.directory?.sourceForProject(e.project.id)?.key === src.key),
      );

      return (
        <>
          {renderHead(
            threads
              ? buckets.map((bucket) =>
                  bucket.members.length > 1 ? `cp:${bucket.key}` : `p:${bucket.primary.project.id}`,
                )
              : undefined,
          )}
          {reconcileBanner}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: clears drag drop indicators when pointer exits sidebar */}
          <div
            className="sb-wb-tree"
            data-reordering={dragging ? "true" : undefined}
            onPointerEnter={() => setSidebarHoverPaused(true)}
            onPointerLeave={() => setSidebarHoverPaused(false)}
            onDragOver={() => {
              if (dragRef.current) setDropTarget(null);
            }}
            onDragLeave={onTreeDragLeave}
          >
            {sharedGroups}
            {buckets.map((bucket, idx) => {
              if (bucket.members.length === 1 && bucket.members[0]) {
                return renderProjectGroup(bucket.primary, idx, visibleProjects, bucket.members[0].hostKey);
              }
              const lead = bucket.primary.project;
              const members = bucket.members.map((m) => m.entry.project);
              const openKey = `cp:${bucket.key}`;
              const cpOpen = isOpen(openKey);
              const totalItems = bucket.members.reduce((sum, m) => sum + projectCount(m.entry), 0);
              const memberWithDisc = bucket.members.filter((m) => {
                const d = worktreeDiscovery.byProject.get(m.entry.project.id);
                return Boolean(d && d.candidates.length > 0);
              });
              const totalDisc = memberWithDisc.reduce(
                (sum, m) => sum + (worktreeDiscovery.byProject.get(m.entry.project.id)?.candidates.length ?? 0),
                0,
              );
              return (
                <div key={bucket.key} className="sb-proj-group is-composite">
                  <SidebarPreviewRow
                    preview={() =>
                      projectPreview(
                        lead,
                        bucket.members.flatMap((m) => m.entry.visibleWsIds),
                      )
                    }
                    d={0}
                    title={lead.name}
                    node={openKey}
                    cls="proj is-composite"
                    expandable
                    chevron
                    open={cpOpen}
                    onToggle={() => toggle(openKey)}
                    id={
                      <span className="sb-ic-badge proj-badge" aria-hidden="true">
                        <ProjectAvatar project={lead} workspaces={workspaces} size="md" />
                      </span>
                    }
                    signals={
                      !filtering && !cpOpen && totalDisc > 0 ? (
                        <button
                          type="button"
                          className="sb-wt-disc-pill num"
                          data-tip={t("wt.disc.sidebarPillTip", { n: totalDisc })}
                          aria-label={t("wt.disc.sidebarPillTip", { n: totalDisc })}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (memberWithDisc.length === 1 && memberWithDisc[0]) {
                              const targetProject = memberWithDisc[0].entry.project;
                              void import("./WorktreeDiscoveryDialog.tsx").then((m) =>
                                m.openWorktreeDiscoveryDialog(api, targetProject),
                              );
                            } else {
                              api.openTab(`project:${lead.id}`, { dest: "workbench", beside: true });
                            }
                          }}
                        >
                          +{totalDisc}
                        </button>
                      ) : undefined
                    }
                    meta={totalItems.toLocaleString(locale)}
                    metaCls="ws-count"
                    onContextMenu={(e) => {
                      e.preventDefault();
                      api.overlays.menu(e.currentTarget, projectMenuItems(api, lead, members), {
                        point: { x: e.clientX, y: e.clientY },
                      });
                    }}
                    onLongPress={({ x, y }, anchor) => {
                      api.overlays.menu(anchor, projectMenuItems(api, lead, members), { point: { x, y } });
                    }}
                    hov={
                      <>
                        {projectCreateButton(
                          lead,
                          bucket.members.some(({ entry }) => entry.workspaces.length > 0),
                          members,
                        )}
                        <button
                          type="button"
                          className="ibtn"
                          data-tip={t("project.detail")}
                          aria-label={t("project.detail")}
                          onClick={() => api.openTab(`project:${lead.id}`, { dest: "workbench", beside: true })}
                        >
                          <Icon name="info" />
                        </button>
                        <button
                          type="button"
                          className="ibtn"
                          aria-label={t("common.more")}
                          aria-haspopup="menu"
                          onClick={(e) =>
                            api.overlays.menu(e.currentTarget, projectMenuItems(api, lead, members), { align: "end" })
                          }
                        >
                          <Icon name="more" />
                        </button>
                      </>
                    }
                  />
                  <SidebarCollapse open={cpOpen} instant={revealingMatches}>
                    {() => (
                      <div className="sb-comp-members">
                        {bucket.members.map((m) => (
                          <div key={m.entry.project.id} className="sb-comp-member">
                            {m.source ? renderHostHeader(m.source) : null}
                            {renderProjectGroup(m.entry, 0, [m.entry], m.hostKey, {
                              hideProjectHeader: true,
                              hideWorkspaceHostPrefix: true,
                            })}
                          </div>
                        ))}
                      </div>
                    )}
                  </SidebarCollapse>
                </div>
              );
            })}
            {offlineEmptyHosts.map((src) => (
              <div key={src.key} className="sb-host-group" data-host-key={src.key} data-conn={src.connection}>
                {renderHostHeader(src)}
                {renderHostError(src)}
              </div>
            ))}
            {unboundHostSessionsSection}
          </div>
          {filtering && !shared && !visibleProjects.length && !visibleUnboundSessions.length ? (
            <SidebarEmptyCard
              art={q ? "search" : "filter"}
              title={q ? t("wb.noMatch", { q }) : t("wb.noStatusMatch")}
              action={{
                label: q ? t("wb.clearFilter") : t("wb.resetFilters"),
                icon: q ? "x" : undefined,
                onClick: () =>
                  api.ui.getState().set((s) => ({
                    ...(q ? { filter: { ...s.filter, workbench: "" } } : {}),
                    ...(status !== "all" ? { wbStatus: "all" } : {}),
                  })),
              }}
            />
          ) : null}
        </>
      );
    }

    const byHost = new Map<string, typeof visibleProjects>();
    const defaultHostKey = hostSources.find((src) => src.local)?.key ?? hostSources[0]?.key ?? "local";
    for (const entry of visibleProjects) {
      const owner =
        api.host.directory?.sourceForProject(entry.project.id)?.key ??
        (entry.workspaces[0] ? api.host.directory?.sourceForWorkspace(entry.workspaces[0].ws.id)?.key : undefined) ??
        defaultHostKey;
      const bucket = byHost.get(owner) ?? [];
      bucket.push(entry);
      byHost.set(owner, bucket);
    }

    return (
      <>
        {renderHead()}
        {reconcileBanner}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: clears drag drop indicators when pointer exits sidebar */}
        <div
          className="sb-wb-tree"
          data-reordering={dragging ? "true" : undefined}
          onPointerEnter={() => setSidebarHoverPaused(true)}
          onPointerLeave={() => setSidebarHoverPaused(false)}
          onDragOver={() => {
            if (dragRef.current) setDropTarget(null);
          }}
          onDragLeave={onTreeDragLeave}
        >
          {sharedGroups}
          {hostSources.map((src) => {
            const groupProjects = byHost.get(src.key) ?? [];
            if (groupProjects.length === 0 && (!src.enabled || src.connection === "live" || (src.local && filtering))) {
              return null;
            }
            return (
              <div key={src.key} className="sb-host-group" data-host-key={src.key} data-conn={src.connection}>
                {multiHost || (src.connection !== "live" && !isQuietReconnect(src)) ? renderHostHeader(src) : null}
                {groupProjects.length > 0 ? (
                  <FlipList orderKey={groupProjects.map((entry) => entry.project.id).join("|")}>
                    {groupProjects.map((entry, idx) =>
                      renderProjectGroup(entry, idx, groupProjects, src.key, { hideWorkspaceHostPrefix: true }),
                    )}
                  </FlipList>
                ) : (
                  renderHostError(src)
                )}
              </div>
            );
          })}
          {unboundHostSessionsSection}
        </div>
        {filtering && !shared && !visibleProjects.length && !visibleUnboundSessions.length ? (
          <SidebarEmptyCard
            art={q ? "search" : "filter"}
            title={q ? t("wb.noMatch", { q }) : t("wb.noStatusMatch")}
            action={{
              label: q ? t("wb.clearFilter") : t("wb.resetFilters"),
              icon: q ? "x" : undefined,
              onClick: () =>
                api.ui.getState().set((s) => ({
                  ...(q ? { filter: { ...s.filter, workbench: "" } } : {}),
                  ...(status !== "all" ? { wbStatus: "all" } : {}),
                })),
            }}
          />
        ) : null}
      </>
    );
  }

  return (
    <>
      {renderHead()}
      {reconcileBanner}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: clears drag drop indicators when pointer exits sidebar */}
      <div
        className="sb-wb-tree"
        data-reordering={dragging ? "true" : undefined}
        onPointerEnter={() => setSidebarHoverPaused(true)}
        onPointerLeave={() => setSidebarHoverPaused(false)}
        onDragOver={() => {
          if (dragRef.current) setDropTarget(null);
        }}
        onDragLeave={onTreeDragLeave}
      >
        {sharedGroups}
        <FlipList orderKey={visibleProjects.map((entry) => entry.project.id).join("|")}>
          {visibleProjects.map((entry, projectIdx) =>
            renderProjectGroup(entry, projectIdx, visibleProjects, "__single__"),
          )}
        </FlipList>
        {unboundHostSessionsSection}
      </div>
      {filtering && !shared && !visibleProjects.length && !visibleUnboundSessions.length ? (
        <SidebarEmptyCard
          art={q ? "search" : "filter"}
          title={q ? t("wb.noMatch", { q }) : t("wb.noStatusMatch")}
          action={{
            label: q ? t("wb.clearFilter") : t("wb.resetFilters"),
            icon: q ? "x" : undefined,
            onClick: () =>
              api.ui.getState().set((s) => ({
                ...(q ? { filter: { ...s.filter, workbench: "" } } : {}),
                ...(status !== "all" ? { wbStatus: "all" } : {}),
              })),
          }}
        />
      ) : null}
    </>
  );
});
