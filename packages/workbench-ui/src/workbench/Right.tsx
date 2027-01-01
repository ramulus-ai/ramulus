// Workbench right sidebar: 文件 (Workspace tree with animated disclosures,
// virtualized search, create/rename/duplicate/delete/context-menu + dirty & Git badges),
// 变更 and Agent 结构.

import { entityCopyItems, fileCopyItems, pathCopyItem } from "../model/entity-copy.ts";
import { fileRevealItems } from "../model/file-reveal.ts";
import "./inspector-body.css";
import "./new-agent-orchestration.css";
import { type HostStore, isTransientHostReadError } from "@ramulus/client";
import {
  type Agent,
  type AgentContextView,
  type Assignment,
  type ChangedFile,
  type FileEntry,
  formatNativeSessionUri,
  type Workspace,
} from "@ramulus/core";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { endSession as endComputerSession } from "../computer/EndSessionButton.tsx";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, Icon } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import { agentNativeSessions, nativeSessionKey } from "../model/native-sessions.ts";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import {
  findWorktreeParent,
  formatWorkspacePath,
  indexAgents,
  isRemote,
  resolveLatestCoordinationAssignment,
  rootOf,
} from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { useWorkspaceFiles } from "../model/workspace-files.ts";
import type { ShellApi } from "../shell/api.ts";
import { type Seats, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { TAB_DRAG_TYPE, treeKeyDown } from "../shell/TreeRow.tsx";
import { parseTabKeyMention, useTouchDragLongPress } from "../shell/touch-drag.ts";
import { panes } from "../state/layout.ts";
import { type DestId, type UiState, useUi } from "../state/ui-store.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { EntityAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import { KeepAlivePanels, useSelectionReveal } from "../ui/KeepAlivePanels.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { AccountLabel } from "./AccountLabel.tsx";
import {
  agentMenuItems,
  deleteWorktreeImmediately,
  deviceCapabilityReason,
  forkLineageLabel,
  killTerminalTab,
  openAgentDraftWithContext,
  switchWorkspace,
  writeClipboardText,
} from "./actions.tsx";
import { SessionIdBadge } from "./EntityIdChip.tsx";
import { type DirState, MAX_VISUAL_DEPTH, TreeGuides } from "./FileTreeLabel.tsx";
import { applyListing, FileTreePanel, type GitFileStatus, useFileNavigation, useFileTree } from "./FileTreePanel.tsx";
import { HostChip, useWorkspaceHostSource } from "./HostChip.tsx";
import { agentKey, contextKey, fileKey, graphKey, keyArg, keyType, termKey, wsAndRest, wtDiffKey } from "./keys.ts";
import { attentionKey, stateKey, useAgentLabel } from "./labels.ts";
import { ChangesPanel } from "./lazy-surfaces.ts";
import {
  buildAgentAuthMenuItems,
  EMPTY_ACCOUNT_POOLS,
  EMPTY_AGENT_PROFILES,
  EMPTY_EXECUTOR_BINDINGS,
  EMPTY_VAULT_CREDENTIALS,
  hasAccountSwitchAccess,
  resolveAgentAuth,
} from "./model/agent-auth.ts";
import { buildAgentOwnershipIndex, formatWorktreeOwnershipTooltip } from "./model/agent-ownership.ts";
import { requestConversationJump } from "./model/conversation-jump.ts";
import { findWorktreeFamily } from "./model/file-navigation.ts";
import { scheduleWorkbenchIdlePrewarm } from "./model/file-preload.ts";
import {
  notifyWorkspaceFilesChanged,
  parentDirOf,
  removeFileSessions,
  renameFileSessions,
  subscribeWorkspaceFilesChanged,
  useDirtyFilePaths,
} from "./model/file-sessions.ts";
import { fileMentionToken } from "./model/mentions.ts";
import { collectAgentRuntimeSessions } from "./model/runtime-sessions.ts";
import { useProjectWorktreeDiscovery, useWorktreeFamilyTelemetry } from "./model/worktree-telemetry.ts";
import { PERM_ICON } from "./PermPicker.tsx";
import { fileTransferMenu, workspaceFileSource } from "./rich/FileActions.tsx";
import { SessionSkills } from "./SessionSkills.tsx";
import { SessionsPanel } from "./SessionsPanel.tsx";
import { type SharedChanges, teamFileHandoff, useTeamChanges, useTeamFiles, useTeamIndex } from "./teams/files.ts";
import { type SharedInspector, sharedRuntimeLabel, teamConversation } from "./teams/navigation.ts";
import { teamTab, teamTarget, useTeamSource } from "./teams/sessions.ts";
import { CreatorMark } from "./teams/TeamMarks.tsx";

const MAX_PENDING_FILE_PATHS = 256;
const REVEAL_REVALIDATE_DELAY_MS = 180;

function useOpenPrefix(prefix: string | null): Record<string, boolean> {
  const selector = useMemo(() => {
    let prevSource: Record<string, boolean> | undefined;
    let prevFiltered: Record<string, boolean> = {};
    return (s: UiState): Record<string, boolean> => {
      if (prefix === null || s.open === prevSource) return prevFiltered;
      prevSource = s.open;
      const next: Record<string, boolean> = {};
      let count = 0;
      for (const [k, v] of Object.entries(s.open)) {
        if (v && k.startsWith(prefix)) {
          next[k] = true;
          count += 1;
        }
      }
      const prevKeys = Object.keys(prevFiltered);
      if (prevKeys.length === count && prevKeys.every((k) => next[k] === true)) {
        return prevFiltered;
      }
      prevFiltered = next;
      return next;
    };
  }, [prefix]);
  return useUi(selector);
}

import { useWorkbenchInspectorWorkspace } from "./model/inspector-workspace.ts";

export { useWorkbenchInspectorWorkspace };

const WORKBENCH_RIGHT_TAB_ORDER = ["files", "changes", "sessions", "tree"] as const;

type InspectorProps = {
  tab: string;
  activeKey: string | null;
  seat: Seats["right"];
  visible?: boolean;
};

export const WorkbenchRight = memo(function WorkbenchRight(props: InspectorProps) {
  const { activeKey, seat, visible = true, tab } = props;
  const source = useTeamSource(activeKey);
  const { id, workspace } = teamTarget(activeKey);
  const api = useShell();
  const session = source?.session;
  const access = useTeamFiles(id, workspace, session);
  const live = !!session && !source?.offline;
  const space = session?.view.workspaces.find((ws) => ws.id === workspace);
  const read = useTeamChanges(space ? access : undefined, visible && (tab === "files" || tab === "changes"), live);
  const t = useT();
  if (!activeKey?.startsWith("team:")) return <WorkspaceControls {...props} />;
  if (!source || !session || !space || !access)
    return <div className="empty-note">{t(source?.connecting ? "team.loading" : "team.disconnected")}</div>;
  const { authorityId, level, sharingRevision } = session.view;
  const scope = teamTab(id, workspace);
  const members = new Map(session.view.members.map((member) => [member.memberId, member.name]));
  const rows = session.view.threads
    .filter((thread) => thread.workspaceId === workspace)
    .map((thread) =>
      teamConversation(
        source,
        session.view,
        space,
        thread,
        members.get(thread.createdByMemberId) ?? t("team.former"),
        t("team.thread"),
      ),
    );
  const current = session.paths.has(activeKey) ? session.lastDraft.get(workspace) : activeKey;
  const add = teamFileHandoff(api, activeKey, session);
  const activePath = session.paths.get(activeKey) ?? null;
  return (
    <InspectorPanels
      key={JSON.stringify([scope, authorityId, sharingRevision, level])}
      tab={tab}
      shared={{ changes: { access, read, live, add, activePath }, rows, current, source, workspace }}
      visible={visible}
      name={space.name}
      description={`${source.team} / ${source.host.name}`}
      badges={
        read.data?.branch ? (
          <span className="ref">
            <Icon name="branch" />
            <span>{read.data.branch}</span>
          </span>
        ) : undefined
      }
      files={{
        wsId: scope,
        access,
        live,
        add,
        changedFiles: read.data?.files,
        activeFilePath: activePath,
        overlay: seat !== "dock",
      }}
    />
  );
});

// Personal controls subscribe to workspace changes and worktree telemetry.
// Never initialize these subscriptions for a restricted directory.
function WorkspaceControls({ tab, activeKey, seat, visible = true }: InspectorProps) {
  const api = useShell();
  const store = useHostStore();
  const t = useT();
  const { activeWsId, workspaces, ws, isBrowsingSibling } = useWorkbenchInspectorWorkspace(activeKey);
  const setBrowsedWsId = (id: string | null) =>
    api.ui.getState().set(() => ({
      inspectedWorktree: id && activeWsId ? { tabKey: activeKey, source: activeWsId, target: id } : null,
    }));
  // The selector rejects an expired preview on the very first render, before
  // Files or Changes can subscribe. Forget it when leaving the originating tab.
  useEffect(() => {
    const preview = api.ui.getState().inspectedWorktree;
    if (preview && (preview.tabKey !== activeKey || preview.source !== activeWsId)) {
      api.ui.getState().set(() => ({ inspectedWorktree: null }));
    }
  }, [activeKey, activeWsId, api.ui]);

  const workspaceId = ws?.id;
  const unavailable = ws?.unavailable;
  const connection = useHostTree((s) => (workspaceId && store.connectionForWorkspace?.(workspaceId)) || s.connection);
  const needsChanges = visible && (tab === "files" || tab === "changes");
  useEffect(() => {
    if (!needsChanges || !workspaceId || unavailable || connection !== "live") return;
    return store.watchWorkspaceChanges?.(workspaceId);
  }, [connection, needsChanges, store, unavailable, workspaceId]);
  useEffect(() => {
    // File marks, the Changes panel, and its badge share a single read and workspace watcher.
    if (!visible || (tab !== "files" && tab !== "changes") || !workspaceId || unavailable || connection !== "live")
      return;
    const hasWarmData = Boolean(store.getState().changesByWorkspace[workspaceId]?.data);
    if (!hasWarmData) {
      store.loadWorkspaceChanges(workspaceId, { silent: true });
      return;
    }
    const timer = setTimeout(() => {
      store.loadWorkspaceChanges(workspaceId, { silent: true });
    }, REVEAL_REVALIDATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [connection, store, tab, unavailable, visible, workspaceId]);

  const host = useHostTree((s) => s.host);
  const wsSource = useWorkspaceHostSource(ws?.id ?? null);
  const changesBranch = useHostTree((s) => (workspaceId ? s.changesByWorkspace[workspaceId]?.data?.branch : undefined));
  const showWorkspaceCard = tab === "files" || tab === "changes";
  const [wtPrimedRepoKey, setWtPrimedRepoKey] = useState<string | null>(null);
  const wsRepoKey = ws?.git?.repoKey ?? null;
  const wtTelemetry = useWorktreeFamilyTelemetry(
    ws ?? null,
    visible && showWorkspaceCard && Boolean(wsRepoKey) && wtPrimedRepoKey === wsRepoKey,
  );
  const projDiscovery = useProjectWorktreeDiscovery(ws?.projectId, visible && showWorkspaceCard && Boolean(wsRepoKey));
  const discoveredForRepo = useMemo(() => {
    const disc = projDiscovery.discovery;
    if (!disc || !wsRepoKey) return [];
    return disc.candidates.filter((c) => c.repoKey === wsRepoKey);
  }, [projDiscovery.discovery, wsRepoKey]);
  const activeType = activeKey ? keyType(activeKey) : null;
  const contextAgentId = useHostTree((s) =>
    activeKey && activeType === "context" ? (s.agents.find((a) => a.id === keyArg(activeKey))?.id ?? null) : null,
  );
  const hasMultipleHosts = useHostTree((s) => (s.hostSources?.filter((x) => x.enabled).length ?? 0) > 1);

  if (!ws)
    return (
      <EmptyState
        surface="rail"
        scene="files"
        title={t("right.noWorkspace")}
        body={t("draft.noWorkspaceBody")}
        actions={
          <button type="button" className="btn sm" onClick={() => api.actions.addWorkspace()}>
            <Icon name="folder" cls="sm" />
            {t("wb.openFolder")}
          </button>
        }
      />
    );

  const branch = changesBranch !== undefined ? changesBranch : ws.branch;
  const hasGitTopology = Boolean(branch || ws.git?.repoKey);
  const wtFamily = findWorktreeFamily(ws, workspaces);
  const parentWs = findWorktreeParent(ws, workspaces);

  const openWtMenu = (el: HTMLElement) => {
    if (wsRepoKey) setWtPrimedRepoKey(wsRepoKey);
    const hostState = api.host.getState();
    const ownership = buildAgentOwnershipIndex({
      agents: hostState.agents,
      workspaces: hostState.workspaces,
      assignments: hostState.assignments,
      t,
    });
    const items: MenuItem[] = wtFamily.map((sib) => {
      const sibCompact = formatWorkspacePath(sib.path) || sib.path;
      const sibEntry = wtTelemetry.entries?.find((e) => e.workspaceId === sib.id);
      const aheadText = sibEntry?.ahead ? ` · +${sibEntry.ahead}` : "";
      const behindText = sibEntry?.behind ? `/-${sibEntry.behind}` : "";
      const ownerSummary = formatWorktreeOwnershipTooltip(ownership.worktreeInfo.get(sib.id), t);
      return {
        label: sib.branch ? `${sib.name} (${sib.branch})` : sib.name,
        sub: `${t("wt.browseHere")} · ${sibCompact}${aheadText}${behindText}${ownerSummary ? ` · ${ownerSummary}` : ""}`,
        mark: <WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />,
        checked: sib.id === ws.id,
        run: () => {
          // Non-disruptively browse the sibling worktree's Files & Changes in-place without leaving the active conversation.
          if (sib.id === activeWsId) setBrowsedWsId(null);
          else setBrowsedWsId(sib.id);
        },
      };
    });
    const currentProject = hostState.projects.find((p) => p.id === ws.projectId) ?? null;
    const useDiscoveryList = projDiscovery.discovery !== null;
    if (useDiscoveryList) {
      if (discoveredForRepo.length > 3 && currentProject) {
        items.push(
          { sep: true },
          {
            label: t("wt.disc.reviewAllMenu", { n: discoveredForRepo.length }),
            icon: "branch",
            run: () =>
              void import("./WorktreeDiscoveryDialog.tsx").then((m) =>
                m.openWorktreeDiscoveryDialog(api, currentProject),
              ),
          },
        );
      } else if (discoveredForRepo.length > 0) {
        items.push({ sep: true });
        for (const cand of discoveredForRepo) {
          const labelName = cand.suggestedName || cand.branch || formatWorkspacePath(cand.path);
          items.push({
            label: `${t("wt.delivery.adopt")} ${labelName}`,
            sub: formatWorkspacePath(cand.path),
            icon: "importData",
            run: () => {
              void runCommand(api.host, "worktree.adopt", {
                sourceWorkspaceId: cand.sourceWorkspaceId,
                path: cand.path,
                name: cand.suggestedName,
                projectId: ws.projectId,
              }).then((r) => {
                if (r.error) api.overlays.toast(r.error, { kind: "err" });
                else {
                  api.overlays.toast(t("wt.delivery.adoptedToast", { name: labelName }), { kind: "ok" });
                  void projDiscovery.refresh(true);
                  void wtTelemetry.refresh(true);
                }
              });
            },
          });
        }
      }
    } else if (wtTelemetry.unmanaged.length > 0) {
      items.push({ sep: true });
      for (const unm of wtTelemetry.unmanaged) {
        const labelName = unm.branch || formatWorkspacePath(unm.path);
        items.push({
          label: `${t("wt.delivery.adopt")} ${labelName}`,
          sub: formatWorkspacePath(unm.path),
          icon: "importData",
          run: () => {
            void runCommand(api.host, "worktree.adopt", {
              sourceWorkspaceId: ws.id,
              path: unm.path,
              name: unm.branch ?? null,
              projectId: ws.projectId,
            }).then((r) => {
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else {
                api.overlays.toast(t("wt.delivery.adoptedToast", { name: labelName }), { kind: "ok" });
                void wtTelemetry.refresh(true);
              }
            });
          },
        });
      }
    }
    if (isBrowsingSibling) {
      items.push(
        { sep: true },
        {
          label: t("wt.followActiveTab"),
          icon: "reset",
          run: () => setBrowsedWsId(null),
        },
        {
          label: t("wt.switchConversation", { branch: ws.branch || ws.name }),
          icon: "agent",
          run: () => switchWorkspace(api, ws.id),
        },
      );
    }
    const compareTarget =
      parentWs ?? wtFamily.find((w) => w.primary && w.id !== ws.id) ?? wtFamily.find((w) => w.id !== ws.id);
    const wtOps: MenuItem[] = [];
    if (compareTarget) {
      if (api.host.client.worktreeDiff) {
        const baseId = ws.worktree ? compareTarget.id : ws.id;
        const targetId = ws.worktree ? ws.id : compareTarget.id;
        wtOps.push({
          label: t("wt.compareWith", { branch: compareTarget.branch || compareTarget.name }),
          icon: "compare",
          run: () => api.openTab(wtDiffKey(baseId, targetId), { dest: "workbench", beside: true }),
        });
      }
      if (api.host.client.worktreeCheckConflicts) {
        wtOps.push({
          label: t("wt.checkConflicts"),
          icon: "branch",
          run: () => {
            void api.host.client
              .worktreeCheckConflicts?.(ws.id, compareTarget.id)
              .then((res) => {
                api.overlays.toast(
                  res.clean
                    ? t("wt.conflictsClean", { branch: compareTarget.branch ?? "main" })
                    : t("wt.conflictsFound", { n: res.conflictedFiles.length, branch: compareTarget.branch ?? "main" }),
                  { kind: res.clean ? "ok" : "err" },
                );
              })
              .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
          },
        });
      }
    }
    if (!ws.archived && !ws.unavailable) {
      wtOps.push(
        { sep: true },
        {
          label: t("wt.delivery.sync"),
          icon: "reload",
          run: () =>
            void import("./WorktreeDeliveryDialogs.tsx").then((m) =>
              m.openWorktreeSyncDialog(api, ws, () => void wtTelemetry.refresh(true)),
            ),
        },
        ...(ws.worktree
          ? [
              {
                label: t("wt.delivery.merge"),
                icon: "commit" as const,
                run: () =>
                  void import("./WorktreeDeliveryDialogs.tsx").then((m) =>
                    m.openWorktreeMergeDialog(api, ws, () => void wtTelemetry.refresh(true)),
                  ),
              },
            ]
          : []),
        {
          label: t("wt.delivery.pushPr"),
          icon: "arrowUp",
          run: () =>
            void import("./WorktreeDeliveryDialogs.tsx").then((m) =>
              m.openWorktreePushPrDialog(api, ws, () => void wtTelemetry.refresh(true)),
            ),
        },
        ...(currentProject && !currentProject.personal
          ? [
              { sep: true as const },
              {
                label: t("wt.disc.menu"),
                icon: "sliders" as const,
                run: () => api.openSettings("general", "set.wtDisc.section"),
              },
            ]
          : []),
      );
    }
    items.push({ sep: true }, ...entityCopyItems(api, { kind: "workspace", workspaceId: ws.id }));
    if (wtOps.length > 0 || (!ws.archived && !ws.unavailable)) {
      items.push(
        { sep: true },
        ...foldSubmenu(t("ws.menu.gitWorktree"), "branch", wtOps),
        ...(!ws.archived && !ws.unavailable
          ? [
              {
                label: t("wt.new"),
                icon: "plus" as const,
                run: () => void import("./WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, ws)),
              },
            ]
          : []),
      );
    }
    if (ws.worktree && !ws.primary) {
      items.push(
        { sep: true },
        {
          label: t("wt.remove.action"),
          icon: "trash" as const,
          danger: true,
          disabled: deviceCapabilityReason(t, wsSource, "operate"),
          run: () => void deleteWorktreeImmediately(api, ws, () => void wtTelemetry.refresh(true)),
        },
      );
    }
    api.overlays.menu(el, items, { align: "end" });
  };

  const wsRemote = api.host.isLocalWorkspace ? !api.host.isLocalWorkspace(ws.id) : isRemote(ws, host);
  const compactPath = formatWorkspacePath(ws.path) || ws.path;

  // Narrow per-panel active primitives so switching unrelated tabs triggers zero re-renders.
  const activeFilePath =
    activeKey && activeType === "file" && wsAndRest(activeKey).ws === ws.id ? wsAndRest(activeKey).rest : null;
  const activeDiffKey = activeKey && activeType === "diff" && wsAndRest(activeKey).ws === ws.id ? activeKey : null;
  const activeAgentId = activeKey && activeType === "agent" ? keyArg(activeKey) : contextAgentId;

  return (
    <InspectorPanels
      tab={tab}
      visible={visible}
      name={ws.name}
      description={compactPath}
      workspace={{ ws, wsRemote, activeAgentId, activeDiffKey }}
      files={{
        wsId: ws.id,
        wsPath: ws.path,
        unavailable: ws.unavailable,
        archived: ws.archived,
        activeFilePath,
        overlay: seat !== "dock",
      }}
      badges={
        <>
          {wsRemote && hasMultipleHosts ? <HostChip source={wsSource} fallbackName={ws.hostId} compact /> : null}
          {ws.git?.repoSubpath ? <span className="tag mono">{ws.git.repoSubpath}</span> : null}
          {hasGitTopology || (ws.worktree && !ws.primary) ? (
            wtFamily.length > 1 ||
            discoveredForRepo.length > 0 ||
            wtTelemetry.unmanaged.length > 0 ||
            (!ws.archived && !ws.unavailable) ||
            (ws.worktree && !ws.primary) ? (
              <button
                type="button"
                className="ref rctx-wt-btn"
                aria-haspopup="menu"
                data-tip={wtFamily.length > 1 ? t("wt.familyCount", { n: wtFamily.length }) : t("wt.new")}
                onPointerEnter={() => {
                  if (wsRepoKey) setWtPrimedRepoKey(wsRepoKey);
                }}
                onFocus={() => {
                  if (wsRepoKey) setWtPrimedRepoKey(wsRepoKey);
                }}
                onClick={(e) => openWtMenu(e.currentTarget)}
              >
                <Icon name="branch" />
                <span>{branch ?? "HEAD"}</span>
                {wtFamily.length > 1 ? <span className="rctx-wt-n num">{wtFamily.length}</span> : null}
                <Icon name="down" cls="xs" />
              </button>
            ) : (
              <span className="ref">
                <Icon name="branch" />
                <span>{branch ?? "HEAD"}</span>
              </span>
            )
          ) : null}
        </>
      }
      banner={
        isBrowsingSibling ? (
          <div className="rctx-wt-banner" role="status">
            <Icon name="branch" cls="xs" />
            <span className="ell">{t("wt.browsingSibling", { branch: ws.branch || ws.name })}</span>
            <button type="button" className="link-btn" onClick={() => setBrowsedWsId(null)}>
              {t("wt.followActiveTab")}
            </button>
          </div>
        ) : null
      }
    />
  );
}

function InspectorPanels({
  tab,
  visible,
  name,
  description,
  workspace,
  shared,
  files,
  badges,
  banner,
}: {
  tab: string;
  visible: boolean;
  name: string;
  description: string;
  shared?: SharedInspector & { changes: SharedChanges };
  workspace?: { ws: Workspace; wsRemote: boolean; activeAgentId: string | null; activeDiffKey: string | null };
  files: Omit<WorkspaceFilesProps, "visible"> | Omit<RestrictedFilesProps, "visible">;
  badges?: ReactNode;
  banner?: ReactNode;
}) {
  const api = useShell();
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const showWorkspaceCard = tab === "files" || tab === "changes";
  useSelectionReveal(panelRef, visible && showWorkspaceCard ? files.wsId : null);
  const activeRightTab = WORKBENCH_RIGHT_TAB_ORDER.find((key) => key === tab) ?? "files";
  const ws = workspace?.ws;
  const avatar = ws ? (
    <WorkspaceAvatar workspace={ws} size="lg" worktreeBadge />
  ) : (
    <EntityAvatar name={name} seed={files.wsId} size="lg" />
  );
  const subtitle = <span className="rctx-path-text">{description}</span>;
  return (
    <div ref={panelRef} className="rb-wb">
      <Collapsible open={showWorkspaceCard} className="rctx-collapse">
        <div className="rctx">
          {ws ? (
            <button
              type="button"
              className={`rctx-mark${ws.role === "home" ? " is-home" : workspace?.wsRemote ? " is-remote" : ""}`}
              data-tip={t("avatar.customize")}
              aria-label={`${ws.name} · ${t("avatar.customize")}`}
              onClick={() => {
                void import("./IdentityPickerDialog.tsx").then((m) => m.openWorkspaceIdentityDialog(api, ws));
              }}
            >
              {avatar}
            </button>
          ) : (
            <span className="rctx-mark">{avatar}</span>
          )}
          <div className="rctx-id">
            <div className="rctx-top">
              <b title={name}>{name}</b>
              {badges}
            </div>
            {ws ? (
              <button
                type="button"
                className="rctx-path"
                title={ws.path}
                data-tip={`${ws.path} · ${t("file.copyFullPath")}`}
                aria-label={`${ws.path} · ${t("file.copyFullPath")}`}
                onClick={() =>
                  void writeClipboardText(ws.path).then((ok) => {
                    if (ok) {
                      triggerHaptic(api.platform, api.ui, "light");
                      api.overlays.toast(t("ws.pathCopied"), { kind: "ok" });
                    } else {
                      api.overlays.toast(t("common.copyFailed"), { kind: "err" });
                    }
                  })
                }
              >
                {subtitle}
              </button>
            ) : (
              <span className="rctx-path" title={description}>
                {subtitle}
              </span>
            )}
          </div>
        </div>
        {banner}
      </Collapsible>
      <KeepAlivePanels
        activeKey={activeRightTab}
        order={WORKBENCH_RIGHT_TAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        panelClassName="rb-pane"
        entries={[
          {
            key: "files",
            render: (panelVisible) => <FilesPanel {...files} visible={panelVisible} />,
          },
          {
            key: "changes",
            render: (panelVisible) => {
              if (shared && !shared.changes.access.changes)
                return <div className="empty-note">{t("team.oldHost")}</div>;
              return (
                <ChangesPanel
                  workspace={workspace?.ws}
                  shared={shared?.changes}
                  activeKey={workspace?.activeDiffKey ?? null}
                  overlay={files.overlay}
                  visible={panelVisible}
                />
              );
            },
          },
          {
            key: "sessions",
            render: (panelVisible) => <SessionsPanel ws={workspace?.ws} shared={shared} visible={panelVisible} />,
          },
          {
            key: "tree",
            render: (panelVisible) =>
              shared ? (
                <SharedStructure {...shared} />
              ) : (
                <AgentStructure activeAgentId={workspace?.activeAgentId ?? null} visible={panelVisible} />
              ),
          },
        ]}
      />
    </div>
  );
}

function isExpandedPath(path: string, open: Record<string, boolean>, prefix: string): boolean {
  for (let current = path; current; current = parentDirOf(current)) {
    if (!open[prefix + current]) return false;
  }
  return true;
}

function suggestCopyPath(path: string): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  if (dot > 0) return `${dir}${name.slice(0, dot)}-copy${name.slice(dot)}`;
  return `${dir}${name}-copy`;
}

type FilePanelBase = {
  wsId: string;
  activeFilePath: string | null;
  overlay: boolean;
  visible: boolean;
};
type WorkspaceFilesProps = FilePanelBase & {
  wsPath: string;
  archived: boolean;
  unavailable: string | null;
  openDest?: DestId;
  onSendToChat?: ((entry: FileEntry) => void) | undefined;
};
type RestrictedFilesProps = FilePanelBase & {
  changedFiles: ChangedFile[] | undefined;
  add: ReturnType<typeof teamFileHandoff>;
  access: NonNullable<ReturnType<typeof useTeamFiles>>;
  live: boolean;
};

export const FilesPanel = memo(function FilesPanel(props: WorkspaceFilesProps | RestrictedFilesProps) {
  return "access" in props ? <SharedFiles {...props} /> : <WorkspaceFiles {...props} />;
});

function fileChatItems(
  api: ShellApi,
  entry: FileEntry,
  open: MenuItem[],
  add: (() => void) | undefined,
  label: "companion.talk" | "file.giveToAgent" | "sel.addToChat",
  disabled = false,
): MenuItem[] {
  if (entry.kind === "dir") return [];
  if (!add) return open;
  return [
    ...open,
    { label: api.t(label), icon: label === "file.giveToAgent" ? "agent" : "comment", disabled, run: add },
    { sep: true },
  ];
}

function SharedFiles(props: RestrictedFilesProps) {
  const api = useShell();
  const { tree, openItems } = useDirectoryTree(props, props.access, props.live);
  const search = useTeamIndex(props.access, props.visible && !!tree.model.needle, props.live);
  const statuses = useGitStatuses(props.changedFiles);
  return (
    <FileTreePanel
      {...tree}
      search={props.access.indexed ? search : undefined}
      gitStatusByPath={statuses}
      dirtyPaths={useDirtyFilePaths(props.wsId)}
      buildMenuItems={(entry) => [
        ...fileChatItems(
          api,
          entry,
          openItems(entry),
          props.add &&
            (() => {
              props.add?.(entry.path);
              if (props.overlay) api.setRight(false);
            }),
          "sel.addToChat",
        ),
        pathCopyItem(api, entry.path, false),
      ]}
    />
  );
}

// Each source owns its directory cache. A restricted listing has no personal
// change subscription or persisted expansion state.
function useDirectoryTree(
  { wsId, visible, activeFilePath, overlay }: FilePanelBase,
  source: HostStore | RestrictedFilesProps["access"],
  live: boolean,
  unavailable: string | null = null,
  openDest?: DestId,
) {
  const api = useShell();
  const t = useT();
  const resources = source.resources;
  const host = "client" in source ? source : undefined;
  const access = "list" in source ? source : undefined;
  const isPanelActive = visible && !unavailable && live;
  const wasPanelActiveRef = useRef(isPanelActive);
  const dirPrefix = `f:${wsId}:`;
  const savedOpen = useOpenPrefix(access ? null : dirPrefix);
  const [localOpen, setLocalOpen] = useState<Record<string, boolean>>({});
  const open = access ? localOpen : savedOpen;
  const localRef = useRef(localOpen);
  localRef.current = localOpen;
  const getOpen = useCallback(() => (access ? localRef.current : api.ui.getState().open), [access, api.ui]);
  const seedCachedDirs = useCallback((): Record<string, DirState> => {
    if (unavailable || !resources) return {};
    const initial: Record<string, DirState> = {};
    const paths = new Set<string>([""]);
    const openState = getOpen();
    for (const [k, v] of Object.entries(openState)) {
      if (!v || !k.startsWith(dirPrefix)) continue;
      const path = k.slice(dirPrefix.length);
      if (isExpandedPath(path, openState, dirPrefix)) paths.add(path);
    }
    for (const dirPath of paths) {
      const cached = resources?.peek<FileEntry[]>(`dir:${wsId}:${dirPath}`);
      if (cached) initial[dirPath] = { status: "ready", entries: cached.data };
    }
    return initial;
  }, [getOpen, dirPrefix, resources, unavailable, wsId]);
  const [dirs, setDirs] = useState<Record<string, DirState>>(() => seedCachedDirs());
  const [recheckingHost, setRecheckingHost] = useState(false);
  const pendingRefresh = useRef({ all: false, paths: new Set<string>() });
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  const [dirScope, setDirScope] = useState({ host, wsId, unavailable });
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const refreshAfterRead = useRef(new Set<string>());
  const subsRef = useRef<Map<string, () => void>>(new Map());
  const mountedRef = useRef(true);
  const model = useFileTree(dirs, open, dirPrefix, !!host || !!access?.indexed);
  // Never commit rows (or a deferred search) from the previous checkout
  // under the incoming branch name. Keep the panel and filter input mounted.
  const sameScope = dirScope.host === host && dirScope.wsId === wsId;
  if (!sameScope || dirScope.unavailable !== unavailable) {
    setDirScope({ host, wsId, unavailable });
    if (!sameScope) {
      model.setQ("");
      setRecheckingHost(false);
    }
    if (!sameScope || !unavailable || !Object.values(dirs).some((d) => d.status === "ready")) {
      setDirs(seedCachedDirs());
    }
  }
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureDirSub = useCallback(
    (path: string) => {
      if (!resources || subsRef.current.has(path)) return;
      const key = `dir:${wsId}:${path}`;
      const unsub = resources.subscribe(key, () => {
        if (!mountedRef.current) return;
        const entry = resources.peek<FileEntry[]>(key);
        if (!entry) return;
        // An invalidation alone is not a successful retry.
        if (!entry.stale) setDirs((prev) => applyListing(prev, path, entry.data));
      });
      subsRef.current.set(path, unsub);
    },
    [resources, wsId],
  );

  const load = useCallback(
    (path: string, opts?: { force?: boolean; manual?: boolean }): Promise<boolean> => {
      refreshAfterRead.current.delete(path);
      controllersRef.current.get(path)?.abort();
      const controller = new AbortController();
      controllersRef.current.set(path, controller);
      const key = `dir:${wsId}:${path}`;
      const cached = resources?.peek<FileEntry[]>(key);
      ensureDirSub(path);

      // True SWR: never overwrite already-loaded directory entries with a loading placeholder.
      setDirs((prev) => {
        const cur = prev[path];
        if (cur?.status === "ready") return prev;
        if (cached) return { ...prev, [path]: { status: "ready", entries: cached.data } };
        if (cur?.status === "loading") return prev;
        return { ...prev, [path]: { status: "loading" } };
      });
      // As in useHostResource, let discarded cold readers detach before
      // starting I/O. The shared signal remains live if another pane joined.
      const readDirectory = async (signal: AbortSignal) => {
        if (!cached && !opts?.force) {
          await Promise.resolve();
          signal.throwIfAborted();
        }
        return "list" in source ? source.list(path, signal) : source.client.listFiles(wsId, path, signal);
      };
      const readPromise = resources
        ? resources.read(key, readDirectory, {
            tags: ["files", `files:${wsId}`],
            staleTimeMs: 10_000,
            force: !!opts?.force,
            signal: controller.signal,
          })
        : readDirectory(controller.signal);

      const result = readPromise.then(
        (entries) => {
          if (controller.signal.aborted || !mountedRef.current) return false;
          setDirs((prev) => applyListing(prev, path, entries));
          return true;
        },
        (err: unknown) => {
          if (controller.signal.aborted || !mountedRef.current) return false;
          const message = access ? access.errorText(t, err) : formatUserError(err, t);
          const transient = !access && !opts?.manual && isTransientHostReadError(err);
          setDirs((prev) => {
            const cur = prev[path];
            if (cur?.status === "ready") {
              if (transient) return prev;
              return { ...prev, [path]: { status: "ready", entries: cur.entries, refreshError: message } };
            }
            return { ...prev, [path]: { status: "error", message } };
          });
          return false;
        },
      );
      return result.finally(() => {
        if (controllersRef.current.get(path) !== controller) return;
        controllersRef.current.delete(path);
        if (
          refreshAfterRead.current.has(path) &&
          wasPanelActiveRef.current &&
          isExpandedPath(path, getOpen(), dirPrefix)
        ) {
          void load(path, { force: true });
        }
      });
    },
    [getOpen, dirPrefix, ensureDirSub, access, resources, source, t, wsId],
  );

  const refreshLoadedDirs = useCallback(
    (changedPaths?: readonly string[], manual = false): Promise<boolean> => {
      if (unavailable || (access && !isPanelActive)) return Promise.resolve(false);
      const openState = getOpen();
      const reload = (dir: string) => {
        // A busy checkout can invalidate listings faster than they arrive. Let the
        // current response paint and fold all intervening writes into one more read.
        if (!manual && controllersRef.current.has(dir)) {
          refreshAfterRead.current.add(dir);
          return true;
        }
        return load(dir, { force: true, manual });
      };
      if (changedPaths?.length) {
        const unique = new Set(changedPaths.map(parentDirOf));
        const changed = new Set(changedPaths);
        // A directory may have been replaced at the same path. Drop obsolete subtree
        // listings so reopening it reads its new contents.
        const stale = Object.keys(dirsRef.current).filter((dir) => {
          let path = dir;
          while (path) {
            if (changed.has(path)) return true;
            path = parentDirOf(path);
          }
          return false;
        });
        if (stale.length) {
          setDirs((prev) => {
            const next = { ...prev };
            for (const dir of stale) delete next[dir];
            return next;
          });
          for (const dir of stale) {
            if (openState[dirPrefix + dir]) unique.add(dir);
          }
        }
        // File creation and moves can implicitly create parent folders. Refresh the first
        // existing listing that did not yet contain the new path into the tree.
        for (const path of changedPaths.map(parentDirOf)) {
          let parent = "";
          for (const name of path.split("/").filter(Boolean)) {
            const child = parent ? `${parent}/${name}` : name;
            const listing = dirsRef.current[parent];
            if (listing?.status === "ready" && !listing.entries.some((entry) => entry.path === child)) {
              unique.add(parent);
              break;
            }
            parent = child;
          }
        }
        const reads = [...unique].filter((dir) => isExpandedPath(dir, openState, dirPrefix)).map(reload);
        return Promise.all(reads).then((results) => results.every(Boolean));
      }
      const toReload = new Set<string>([""]);
      for (const [k, v] of Object.entries(openState)) {
        if (!v || !k.startsWith(dirPrefix)) continue;
        const path = k.slice(dirPrefix.length);
        if (isExpandedPath(path, openState, dirPrefix)) toReload.add(path);
      }
      if (access) {
        // Reload collapsed folders on their next expansion. There is no
        // invalidation stream for this source.
        setDirs((prev) => Object.fromEntries(Object.entries(prev).filter(([path]) => toReload.has(path))));
      }
      return Promise.all([...toReload].map(reload)).then((results) => results.every(Boolean));
    },
    [access, getOpen, isPanelActive, dirPrefix, load, unavailable],
  );

  const flushPendingRefresh = useCallback(() => {
    const pending = pendingRefresh.current;
    if (!pending.all && !pending.paths.size) return;
    const paths = pending.all ? undefined : [...pending.paths];
    pending.all = false;
    pending.paths.clear();
    void refreshLoadedDirs(paths);
  }, [refreshLoadedDirs]);

  const previousOpen = useRef(open);

  // Release the old readers during the commit, before subscribing to the
  // new root. Preserve queued invalidations across a same-workspace outage.
  const readers = useRef(dirScope);
  useLayoutEffect(() => {
    const previous = readers.current;
    readers.current = dirScope;
    if (previous.host !== dirScope.host || previous.wsId !== dirScope.wsId) {
      pendingRefresh.current = { all: false, paths: new Set() };
      refreshAfterRead.current.clear();
      wasPanelActiveRef.current = false;
    }
    return () => {
      for (const ctrl of controllersRef.current.values()) ctrl.abort();
      controllersRef.current.clear();
      for (const unsub of subsRef.current.values()) unsub();
      subsRef.current.clear();
    };
  }, [dirScope]);

  // Revalidate cached root and open folders selectively after reopening or reconnecting.
  useEffect(() => {
    if (!isPanelActive) return;
    const runRevalidate = () => {
      // Launch the remembered invalidations first so general revalidation joins the active directory reads.
      flushPendingRefresh();
      const listings = dirsRef.current;
      const expanded = getOpen();
      const paths = ["", ...Object.keys(listings).filter((path) => path && isExpandedPath(path, expanded, dirPrefix))];
      for (const path of paths) {
        if (controllersRef.current.has(path)) continue;
        const state = listings[path];
        if (
          refreshAfterRead.current.has(path) ||
          state?.status === "error" ||
          (state?.status === "ready" && state.refreshError)
        ) {
          void load(path, { force: true });
        } else if (state?.status !== "ready" || resources?.peek<FileEntry[]>(`dir:${wsId}:${path}`)?.stale) {
          void load(path);
        } else {
          ensureDirSub(path);
        }
      }
    };
    if (dirsRef.current[""]?.status !== "ready") {
      runRevalidate();
      return;
    }
    const timer = setTimeout(runRevalidate, REVEAL_REVALIDATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [getOpen, dirPrefix, ensureDirSub, flushPendingRefresh, resources, isPanelActive, load, wsId]);

  useEffect(() => {
    if (!host) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pending = pendingRefresh.current;
    const schedule = (id: string, paths?: readonly string[], fileSizes?: Readonly<Record<string, number | null>>) => {
      if (id !== wsId || paths?.length === 0) return;
      if (!paths) {
        pending.all = true;
        pending.paths.clear();
      } else if (!pending.all) {
        for (const path of paths) {
          const size = fileSizes && Object.hasOwn(fileSizes, path) ? fileSizes[path] : undefined;
          const parent = parentDirOf(path);
          const listing = dirsRef.current[parent];
          if (size !== undefined && listing?.status === "ready" && !controllersRef.current.has(parent)) {
            const row = listing.entries.find((entry) => entry.path === path);
            if (size === null ? !row && !dirsRef.current[path] : row?.kind === "file" && row.size === size) continue;
          }
          pending.paths.add(path);
          if (pending.paths.size >= MAX_PENDING_FILE_PATHS) {
            // A long-hidden panel can revalidate its open folders in one batch.
            pending.all = true;
            pending.paths.clear();
            break;
          }
        }
      }
      if ((!pending.all && !pending.paths.size) || !isPanelActive || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        flushPendingRefresh();
      }, 220);
    };
    const unsub = host.subscribeWorkspaceFilesInvalidated?.(schedule);
    const unsubLocal = subscribeWorkspaceFilesChanged((event) => schedule(event.ws, event.paths));
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsub?.();
      unsubLocal();
    };
  }, [flushPendingRefresh, host, isPanelActive, wsId]);

  const setFolderOpen = useCallback(
    (path: string, value: boolean) => {
      if (access) setLocalOpen((prev) => ({ ...prev, [dirPrefix + path]: value }));
      else api.ui.getState().set((s) => ({ open: { ...s.open, [dirPrefix + path]: value } }));
      const state = dirsRef.current[path];
      if (isPanelActive && value && !controllersRef.current.has(path) && (!state || state.status === "error"))
        void load(path);
    },
    [access, api.ui, dirPrefix, load, isPanelActive],
  );

  const collapseAll = useCallback(() => {
    if (access) return setLocalOpen({});
    api.ui.getState().set((s) => {
      const next = { ...s.open };
      let changed = false;
      for (const k of Object.keys(next)) {
        if (k.startsWith(dirPrefix) && next[k]) {
          next[k] = false;
          changed = true;
        }
      }
      return changed ? { open: next } : {};
    });
  }, [access, api.ui, dirPrefix]);

  useEffect(() => {
    const before = previousOpen.current;
    previousOpen.current = open;
    const revalidateStale = wasPanelActiveRef.current;
    wasPanelActiveRef.current = isPanelActive;
    if (access) {
      for (const [path, ctrl] of controllersRef.current) {
        if (isPanelActive && isExpandedPath(path, open, dirPrefix)) continue;
        ctrl.abort();
        controllersRef.current.delete(path);
      }
    }
    if (!isPanelActive) return;
    // On reveal or reconnect, let the deferred reveal revalidation
    // above deduplicate pending invalidations and stale open directories in a single pass.
    for (const [k, v] of Object.entries(open)) {
      if (!v || !k.startsWith(dirPrefix)) continue;
      const dirPath = k.slice(dirPrefix.length);
      if (controllersRef.current.has(dirPath) || !isExpandedPath(dirPath, open, dirPrefix)) continue;
      const listing = dirsRef.current[dirPath];
      // Opening one branch must not refresh every expired sibling. Check the
      // full path so reopening a parent still refreshes its expanded children.
      if (refreshAfterRead.current.has(dirPath)) {
        void load(dirPath, { force: true });
      } else if (
        !listing ||
        listing.status === "loading" ||
        (revalidateStale &&
          listing.status === "ready" &&
          !isExpandedPath(dirPath, before, dirPrefix) &&
          resources?.peek<FileEntry[]>(`dir:${wsId}:${dirPath}`)?.stale)
      ) {
        void load(dirPath);
      }
    }
  }, [access, dirPrefix, resources, isPanelActive, load, open, wsId]);

  const fileTab = useCallback((path: string) => fileKey(wsId, path), [wsId]);
  const tabKey = access?.tabKey ?? fileTab;
  const { openFileTab, openItems } = useFileNavigation(tabKey, overlay, openDest);
  const retryDir = useCallback(
    (path: string) => {
      if (isPanelActive) void load(path, { force: true, manual: true });
    },
    [isPanelActive, load],
  );
  return {
    tree: {
      model,
      scope: wsId,
      activeFilePath,
      visible,
      connectionLive: live,
      tabKey,
      openFileTab,
      setFolderOpen,
      collapseAll,
      refresh: () => refreshLoadedDirs(undefined, true),
      retryDir,
    },
    openItems,
    mountedRef,
    recheckingHost,
    setRecheckingHost,
  };
}

function useGitStatuses(changedFiles: ChangedFile[] | null | undefined) {
  return useMemo(() => {
    const map = new Map<string, GitFileStatus>();
    for (const row of changedFiles ?? [])
      if (!map.has(row.path) || row.area === "unstaged") map.set(row.path, row.status);
    return map;
  }, [changedFiles]);
}
function WorkspaceFiles({
  wsId,
  wsPath,
  archived,
  unavailable,
  activeFilePath,
  overlay,
  visible,
  openDest,
  onSendToChat,
}: WorkspaceFilesProps) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const connection = useHostTree((s) => host.connectionForWorkspace?.(wsId) ?? s.connection);
  const { tree, openItems, mountedRef, recheckingHost, setRecheckingHost } = useDirectoryTree(
    { wsId, activeFilePath, overlay, visible },
    host,
    connection === "live",
    unavailable,
    openDest,
  );
  const { openFileTab, setFolderOpen } = tree;
  const search = useWorkspaceFiles(wsId, visible && !!tree.model.needle && !unavailable);
  const dirtyPaths = useDirtyFilePaths(wsId);
  const changedFiles = useHostTree((s) => s.changesByWorkspace[wsId]?.data?.files ?? null);
  const hasWriteAccess = !unavailable && !archived && (host.canWriteWorkspace?.(wsId) ?? true);
  const canWrite = hasWriteAccess && connection === "live";

  const gitStatusByPath = useGitStatuses(changedFiles);

  useEffect(() => {
    if (visible) scheduleWorkbenchIdlePrewarm({ files: true });
  }, [visible]);

  const promptCreate = useCallback(
    (kind: "file" | "dir", baseDir = "") => {
      if (!canWrite) return;
      const prefix = baseDir ? `${baseDir}/` : "";
      formDialog(api.overlays, {
        title: kind === "file" ? t("files.newFileTitle") : t("files.newFolderTitle"),
        ...(baseDir ? { sub: t("files.createInDir", { dir: baseDir }) } : {}),
        ok: t("files.createOk"),
        fields: [
          {
            id: "path",
            label: kind === "file" ? t("files.filePathLabel") : t("files.folderPathLabel"),
            value: prefix,
            placeholder: kind === "file" ? t("files.newFilePlaceholder") : t("files.newFolderPlaceholder"),
            mono: true,
          },
        ],
        submit: async (v) => {
          const target = (v.path ?? "").trim().replace(/^\/+/, "");
          if (!target) return { field: "path", message: t("common.nameRequired") };
          try {
            const res = await host.client.createFile(wsId, target, kind);
            const parent = parentDirOf(res.entry.path);
            if (parent) {
              const parts = parent.split("/");
              let acc = "";
              for (const part of parts) {
                acc = acc ? `${acc}/${part}` : part;
                setFolderOpen(acc, true);
              }
            }
            notifyWorkspaceFilesChanged(host, wsId, [res.entry.path]);
            if (kind === "file") {
              openFileTab(res.entry.path);
              api.overlays.toast(t("files.created", { name: res.entry.name }), { kind: "ok" });
            } else {
              setFolderOpen(res.entry.path, true);
              api.overlays.toast(t("files.created", { name: res.entry.name }), { kind: "ok" });
            }
            return null;
          } catch (err: unknown) {
            return { field: "path", message: formatUserError(err, t) };
          }
        },
      });
    },
    [api.overlays, canWrite, host, openFileTab, setFolderOpen, t, wsId],
  );

  const promptRename = useCallback(
    (entry: FileEntry) => {
      if (!canWrite) return;
      formDialog(api.overlays, {
        title: t("files.renameTitle"),
        ok: t("common.save"),
        fields: [{ id: "path", label: t("files.pathLabel"), value: entry.path, mono: true }],
        submit: async (v) => {
          const target = (v.path ?? "").trim().replace(/^\/+/, "");
          if (!target) return { field: "path", message: t("common.nameRequired") };
          if (target === entry.path) return null;
          try {
            const res = await host.client.renameFile(wsId, entry.path, target);
            const isDir = res.kind === "dir";
            renameFileSessions(wsId, res.from, res.to, isDir);
            if (!isDir) api.replaceKey(fileKey(wsId, res.from), fileKey(wsId, res.to));
            notifyWorkspaceFilesChanged(host, wsId, [res.from, res.to]);
            api.overlays.toast(t("files.renamed", { name: res.to.split("/").at(-1) ?? res.to }), { kind: "ok" });
            return null;
          } catch (err: unknown) {
            return { field: "path", message: formatUserError(err, t) };
          }
        },
      });
    },
    [api, canWrite, host, t, wsId],
  );

  const duplicateFile = useCallback(
    async (entry: FileEntry) => {
      if (!canWrite || entry.kind !== "file") return;
      const suggested = suggestCopyPath(entry.path);
      formDialog(api.overlays, {
        title: t("files.duplicateTitle"),
        ok: t("files.createOk"),
        fields: [{ id: "path", label: t("files.filePathLabel"), value: suggested, mono: true }],
        submit: async (v) => {
          const target = (v.path ?? "").trim().replace(/^\/+/, "");
          if (!target) return { field: "path", message: t("common.nameRequired") };
          try {
            const source = await host.client.readFile(wsId, entry.path);
            if (source.text === null || source.truncated) {
              return { field: "path", message: t("files.duplicateBinaryUnsupported") };
            }
            const created = await host.client.createFile(wsId, target, "file", { text: source.text });
            notifyWorkspaceFilesChanged(host, wsId, [created.entry.path]);
            openFileTab(created.entry.path);
            api.overlays.toast(t("files.created", { name: created.entry.name }), { kind: "ok" });
            return null;
          } catch (err: unknown) {
            return { field: "path", message: formatUserError(err, t) };
          }
        },
      });
    },
    [api.overlays, canWrite, host, openFileTab, t, wsId],
  );

  const confirmDelete = useCallback(
    async (entry: FileEntry) => {
      if (!canWrite) return;
      const isDir = entry.kind === "dir";
      const ok = await api.overlays.confirm({
        title: t("files.deleteTitle", { name: entry.name }),
        body: isDir ? t("files.deleteDirBody", { path: entry.path }) : t("files.deleteFileBody", { path: entry.path }),
        ok: t("common.delete"),
        danger: true,
      });
      if (!ok) return;
      try {
        await host.client.deleteFile(wsId, entry.path);
        removeFileSessions(wsId, entry.path, isDir);
        if (!isDir) api.closeTab(fileKey(wsId, entry.path), undefined, { silent: true });
        notifyWorkspaceFilesChanged(host, wsId, [entry.path]);
        api.overlays.toast(t("files.deleted", { name: entry.name }));
      } catch (err: unknown) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      }
    },
    [api, canWrite, host, t, wsId],
  );

  const buildMenuItems = useCallback(
    (entry: FileEntry): MenuItem[] => {
      const isDir = entry.kind === "dir";
      const items: MenuItem[] = [];
      if (isDir) {
        if (canWrite) {
          items.push(
            { label: t("files.newFile"), icon: "filePlus", run: () => promptCreate("file", entry.path) },
            { label: t("files.newFolder"), icon: "folderPlus", run: () => promptCreate("dir", entry.path) },
            { sep: true },
          );
        }
      } else {
        items.push(
          ...fileChatItems(
            api,
            entry,
            openItems(entry),
            onSendToChat
              ? () => onSendToChat(entry)
              : () => openAgentDraftWithContext(api, wsId, `${fileMentionToken(entry.path)} `),
            onSendToChat ? "companion.talk" : "file.giveToAgent",
            archived,
          ),
        );
      }
      items.push(...fileCopyItems(api, { kind: "file", workspaceId: wsId, path: entry.path }, wsPath, isDir));
      if (!isDir) items.push(...fileTransferMenu(workspaceFileSource(api, wsId, entry.path)));
      items.push(...fileRevealItems(api, wsId, entry.path));
      if (canWrite) {
        items.push({ sep: true });
        if (!isDir) {
          items.push({ label: t("files.duplicate"), icon: "duplicate", run: () => void duplicateFile(entry) });
        }
        items.push(
          { label: t("common.rename"), icon: "edit", run: () => promptRename(entry) },
          { label: t("common.delete"), icon: "trash", danger: true, run: () => void confirmDelete(entry) },
        );
      }
      return items;
    },
    [
      api,
      archived,
      canWrite,
      confirmDelete,
      duplicateFile,
      openItems,
      onSendToChat,
      promptCreate,
      promptRename,
      t,
      wsId,
      wsPath,
    ],
  );

  const hasCachedTree = Object.values(tree.model.dirs).some((d) => d.status === "ready");
  if (unavailable && !hasCachedTree)
    return (
      <EmptyState
        surface="rail"
        scene="offline"
        tone="attention"
        title={t("right.unavailableTitle")}
        body={unavailable}
      />
    );

  const recheckFilesHost = async () => {
    if (recheckingHost) return;
    setRecheckingHost(true);
    try {
      const hostKey = host.directory?.sourceForWorkspace(wsId)?.key;
      if (host.directory && hostKey) {
        await host.directory.recheck(hostKey).catch(() => {});
      }
      await tree.refresh();
    } finally {
      if (mountedRef.current) setRecheckingHost(false);
    }
  };

  return (
    <FileTreePanel
      {...tree}
      buildMenuItems={buildMenuItems}
      search={search}
      gitStatusByPath={gitStatusByPath}
      dirtyPaths={dirtyPaths}
      workspace={{ wsId, hasWriteAccess, canWrite, promptCreate }}
      notice={
        unavailable || connection === "unauthorized" || (connection !== "live" && !hasCachedTree) ? (
          <div className="preview-notice fpanel-notice" role="status">
            <Icon name="info" cls="xs" />
            <span className="grow">
              {unavailable ? unavailable : hasCachedTree ? t("right.offlineCached") : t(`conn.${connection}`)}
            </span>
            <button
              type="button"
              className="btn xs ghost"
              disabled={recheckingHost}
              onClick={() => void recheckFilesHost()}
            >
              {recheckingHost ? <span className="spin" /> : null}
              {t("common.retry")}
            </button>
          </div>
        ) : null
      }
    />
  );
}

const AgentStructure = memo(function AgentStructure({
  activeAgentId,
  visible,
}: {
  activeAgentId: string | null;
  visible: boolean;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const agents = useStableAgents();
  const workspaces = useHostTree((s) => s.workspaces);
  const assignments = useHostTree((s) => s.assignments);
  const terminals = useHostTree((s) => s.terminals);
  const browserSessions = useHostTree((s) => s.browserSessions);
  const computerSessions = useHostTree((s) => s.computerSessions);
  const label = useAgentLabel();
  const [menuAgentId, setMenuAgentId] = useState<string | null>(null);
  const id = activeAgentId;
  const liveContextUsage = useHostTree((s) =>
    id ? s.agents.find((agent) => agent.id === id)?.lastContextUsage : undefined,
  );
  const liveUsage = useHostTree((s) => (id ? s.agents.find((agent) => agent.id === id)?.usage : undefined));
  const ctxKey = id && host.client.agentContext ? `agentContext:${id}` : null;
  const ctxTags = useMemo(() => (id ? ["agentContext", `agent:${id}`] : undefined), [id]);
  const {
    data: ctx,
    error: contextError,
    refresh: reloadContext,
  } = useHostResource<AgentContextView>(
    host,
    ctxKey,
    (signal) => {
      if (!id || !host.client.agentContext) return Promise.reject(new Error("agentContext unavailable"));
      return host.client.agentContext(id, signal);
    },
    {
      staleTimeMs: 15_000,
      ...(ctxTags ? { tags: ctxTags } : {}),
      enabled: visible && Boolean(ctxKey),
    },
  );

  const idx = useMemo(() => indexAgents(agents), [agents]);
  const a = id ? idx.byId.get(id) : undefined;
  const openAgentMenu = useCallback(
    (agent: Agent, anchor: HTMLElement, point?: { x: number; y: number }) => {
      setMenuAgentId(agent.id);
      api.overlays.menu(anchor, agentMenuItems(api, agent, { surface: "inspector" }), {
        ...(point ? { point } : { align: "end" as const }),
        onClose: () => setMenuAgentId((cur) => (cur === agent.id ? null : cur)),
      });
    },
    [api],
  );

  const hostSources = useHostTree((s) => s.hostSources);
  const peers = useHostTree((s) => s.peerHosts);
  const executors = useHostTree((s) => s.executors);
  const workspacesById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  const agentWs = a ? workspacesById.get(a.workspaceId) : undefined;
  const agentHostSource = agentWs ? host.directory?.sourceForWorkspace(agentWs.id) : undefined;
  const agentHostKey = agentHostSource?.key ?? "local";
  const agentHostProfiles = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.agentProfiles ?? s.agentProfiles ?? EMPTY_AGENT_PROFILES,
  );
  const agentHostCredentials = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.vaultCredentials ?? s.vaultCredentials ?? EMPTY_VAULT_CREDENTIALS,
  );
  const agentHostBindings = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.executorBindings ?? s.executorBindings ?? EMPTY_EXECUTOR_BINDINGS,
  );
  const agentHostPools = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.accountPools ?? s.accountPools ?? EMPTY_ACCOUNT_POOLS,
  );
  const agentAuth = useMemo(() => {
    const canRun = !a?.nativeSubagent && hasAccountSwitchAccess(agentHostSource?.capabilities);
    return resolveAgentAuth({
      agent: a,
      workspace: agentWs,
      exec: a ? executors.find((e) => e.id === a.executor) : undefined,
      profiles: agentHostProfiles,
      credentials: agentHostCredentials,
      bindings: agentHostBindings,
      pools: agentHostPools,
      hostKey: agentHostKey,
      canRun,
      t,
    });
  }, [
    a,
    agentHostBindings,
    agentHostCredentials,
    agentHostKey,
    agentHostPools,
    agentHostProfiles,
    agentHostSource?.capabilities,
    agentWs,
    executors,
    t,
  ]);
  const assignmentIndexes = useMemo(() => {
    const incomingByTarget = new Map<string, Assignment>();
    const crossChildrenBySource = new Map<string, Agent[]>();
    const remoteChildrenBySource = new Map<string, Assignment[]>();
    for (const asgn of assignments ?? []) {
      const targetId = asgn.toAgent?.agentId;
      if (targetId && !incomingByTarget.has(targetId)) incomingByTarget.set(targetId, asgn);
      if (asgn.status === "cancelled") continue;
      const targetAgent = targetId ? idx.byId.get(targetId) : undefined;
      if (targetAgent) {
        const list = crossChildrenBySource.get(asgn.fromAgent.agentId);
        if (list) list.push(targetAgent);
        else crossChildrenBySource.set(asgn.fromAgent.agentId, [targetAgent]);
      } else if (asgn.scope === "cross-host") {
        // Preserve unpaired cross-Host delegated children instead of silently dropping them from AgentStructure.
        const list = remoteChildrenBySource.get(asgn.fromAgent.agentId);
        if (list) list.push(asgn);
        else remoteChildrenBySource.set(asgn.fromAgent.agentId, [asgn]);
      }
    }
    return { incomingByTarget, crossChildrenBySource, remoteChildrenBySource };
  }, [assignments, idx]);

  const relatedWorktrees = useMemo(() => {
    if (!visible || !a) return [];
    const idxOwn = buildAgentOwnershipIndex({
      agents,
      workspaces,
      assignments,
      t,
    });
    return idxOwn.relatedWorktreesByAgent.get(a.id) ?? [];
  }, [a, agents, assignments, t, visible, workspaces]);

  if (!a)
    return (
      <EmptyState
        surface="rail"
        scene="agent-tree"
        title={t("right.structureEmptyTitle")}
        body={t("right.structureEmpty")}
      />
    );
  const incomingAsgn = ctx?.assignment ?? assignmentIndexes.incomingByTarget.get(a.id) ?? null;
  const parent = a.parentId ? idx.byId.get(a.parentId) : undefined;
  const delegatedBy =
    !parent && incomingAsgn && incomingAsgn.fromAgent.agentId !== "operator"
      ? idx.byId.get(incomingAsgn.fromAgent.agentId)
      : undefined;
  const delegatedByTitle =
    delegatedBy?.title ??
    ctx?.parentAgentTitle ??
    (incomingAsgn && incomingAsgn.fromAgent.agentId !== "operator" ? incomingAsgn.fromAgent.agentId : null);

  // Anchor the tree at the topmost delegating ancestor (including cross-worktree Assignments).
  const treeRoot = (() => {
    let cur = rootOf(idx, a.id) ?? a;
    const guard = new Set<string>([cur.id]);
    while (true) {
      const inc = assignmentIndexes.incomingByTarget.get(cur.id);
      if (!inc || inc.fromAgent.agentId === "operator" || inc.status === "cancelled") break;
      const next = idx.byId.get(inc.fromAgent.agentId);
      if (!next || guard.has(next.id)) break;
      const nextRoot = rootOf(idx, next.id) ?? next;
      if (guard.has(nextRoot.id)) break;
      guard.add(nextRoot.id);
      cur = nextRoot;
    }
    return cur;
  })();

  const fork = a.forkOf ? idx.byId.get(a.forkOf) : undefined;
  const relatedAsgn =
    resolveLatestCoordinationAssignment(a, assignments) ??
    (treeRoot.id !== a.id ? resolveLatestCoordinationAssignment(treeRoot, assignments) : null);

  const remoteAssignmentStatusLabel = (status: Assignment["status"]): string => {
    switch (status) {
      case "pending_deps":
        return t("orch.status.pending_deps");
      case "queued":
        return t("orch.status.queued");
      case "pending_gate":
        return t("orch.status.pending_gate");
      case "running":
        return t("orch.status.running");
      case "blocked":
        return t("orch.status.waiting");
      case "completed":
        return t("orch.status.completed");
      case "partial":
        return t("orch.report.partial");
      case "failed":
        return t("orch.status.failed");
      case "cancelled":
        return t("orch.status.cancelled");
      default:
        return t("orch.status.unknown");
    }
  };

  const rows: ReactNode[] = [];
  const seenIds = new Set<string>();
  const node = (x: typeof a, d: number) => {
    if (seenIds.has(x.id)) return;
    seenIds.add(x.id);
    const xWs = workspacesById.get(x.workspaceId);
    const isCrossWs = x.workspaceId !== treeRoot.workspaceId;
    rows.push(
      <StructureAgentRow
        key={x.id}
        agent={x}
        depth={d}
        current={x.id === a.id}
        menuOpen={menuAgentId === x.id}
        branch={isCrossWs && xWs?.branch ? xWs.branch : null}
        label={label}
        onOpenMenu={openAgentMenu}
      />,
    );
    for (const k of idx.kids.get(x.id) ?? []) node(k, d + 1);
    for (const k of assignmentIndexes.crossChildrenBySource.get(x.id) ?? []) node(k, d + 1);
    for (const remoteAsgn of assignmentIndexes.remoteChildrenBySource.get(x.id) ?? []) {
      const peer = peers?.find((p) => p.hostId === remoteAsgn.targetHostId);
      const src = hostSources?.find((s) => s.host?.id === remoteAsgn.targetHostId || s.key === remoteAsgn.targetHostId);
      const hostLabel = peer?.alias || peer?.name || src?.alias || src?.name || remoteAsgn.targetHostId;
      rows.push(
        <button
          key={`remote:${remoteAsgn.id}`}
          type="button"
          role="treeitem"
          tabIndex={-1}
          aria-level={d + 2}
          className="struct-row struct-remote-row"
          style={{ paddingInlineStart: `${Math.min(d + 1, 5) * 14 + 8}px` }}
          onClick={() => api.openTab(graphKey(remoteAsgn.coordinationId), { dest: "workbench", beside: true })}
        >
          <Icon name="server" cls="xs" />
          <span className="ell">{remoteAsgn.title}</span>
          <HostChip source={src} fallbackName={hostLabel} />
          <span className={`tag${remoteAsgn.status === "blocked" || remoteAsgn.status === "failed" ? " err" : ""}`}>
            {remoteAssignmentStatusLabel(remoteAsgn.status)}
          </span>
        </button>,
      );
    }
  };
  node(treeRoot, 0);

  const adoption = ctx?.adoption ?? null;
  const access = ctx?.access ?? null;

  const statusTone: "running" | "attention" | "error" | "ok" | "muted" = a.archived
    ? "muted"
    : a.attention === "failure" || a.state === "failed"
      ? "error"
      : a.attention
        ? "attention"
        : a.state === "running"
          ? "running"
          : a.state === "done"
            ? "ok"
            : "muted";

  const originAgent = parent ?? delegatedBy ?? fork ?? null;
  const isForkOrigin = Boolean(!parent && !delegatedBy && fork);
  const originText = parent
    ? t(a.nativeSubagent ? "orch.subagent.spawnedBy" : "right.whyChild", { title: parent.title })
    : delegatedByTitle
      ? t("right.whyChild", { title: delegatedByTitle })
      : fork
        ? forkLineageLabel(t, a, fork.title)
        : t("right.originRoot");

  const showTreeCard = rows.length > 1 || Boolean(relatedAsgn);
  const showAccountRow =
    !a.nativeSubagent &&
    (agentAuth.hasExplicitOverride || agentAuth.canSwitch || !agentAuth.usesSharedLogin || agentAuth.reviewRequired);
  const accountDescription = [agentAuth.activeLabel, agentAuth.billingNotice].filter(Boolean).join(" · ");
  const accountValue = <AccountLabel auth={agentAuth} pending={Boolean(a.accountTransfer)} />;
  const { current: currentNative, prior: priorSessions, role: nativeRole } = agentNativeSessions(a);
  const totalNativeSessions = (currentNative ? 1 : 0) + priorSessions.length;

  const owned = collectAgentRuntimeSessions({ terminals, browserSessions, computerSessions }, a.id, t);
  const forks = agents.filter((other) => !other.archived && other.forkOf === a.id);

  const execTokens = [label.execName(a.executor), a.model, a.effort].filter((v): v is string => Boolean(v));

  return (
    <StructurePanel
      title={a.title}
      execTokens={execTokens}
      external={a.executor !== "ramulus"}
      tabKey={agentKey(a.id)}
      mark={<AgentMark agent={a} label={label.mark(a)} stateLabel={label.state(a)} />}
      state={label.state(a)}
      statusTone={statusTone}
      onMenu={(anchor, point) => openAgentMenu(a, anchor, point)}
      origin={
        originAgent ? (
          <button
            type="button"
            className="struct-origin-pill is-link"
            title={`${originText} · ${t("right.jumpToOrigin")}`}
            onClick={() => api.openTab(agentKey(originAgent.id), { dest: "workbench", beside: true })}
          >
            <Icon name={isForkOrigin ? "branch" : "reply"} cls="xs" />
            <span className="ell">{originText}</span>
            <Icon name="chev" cls="xs struct-origin-chev" />
          </button>
        ) : (
          <span className="struct-origin-pill" title={delegatedByTitle ? originText : t("right.whyRoot")}>
            <span className="ell">{originText}</span>
          </span>
        )
      }
      details={
        <>
          <div className="struct-hero-refs">
            {entityCopyItems(api, { kind: "agent", agentId: a.id }).map((item) => (
              <button
                type="button"
                key={item.label}
                aria-label={item.label}
                aria-description={item.preview}
                data-tip={item.label}
                onClick={item.run}
              >
                <Icon name={item.icon ?? "copyId"} cls="xs" />
                {item.previewContent ?? <code dir="ltr">{item.preview}</code>}
                <Icon name="copy" cls="xs" />
              </button>
            ))}
          </div>
          <div className="struct-hero-acts">
            <button
              type="button"
              className="struct-inspect-btn"
              aria-label={t("context.inspectAction")}
              data-tip={t("context.inspectAction")}
              onClick={() => {
                const agentPane = panes(api.group().root).find((p) => p.tabs[p.act] === agentKey(a.id))?.id;
                api.openTab(contextKey(a.id), {
                  dest: "workbench",
                  beside: agentPane ? { paneId: agentPane } : true,
                });
              }}
            >
              <Icon name="context" cls="xs" />
              <span>{t("context.inspectAction")}</span>
              {(() => {
                const cu = liveContextUsage;
                const u = liveUsage;
                const used =
                  cu?.contextTokens ?? (cu ? cu.inputTokens + cu.outputTokens : u ? u.inputTokens + u.outputTokens : 0);
                const win = cu?.contextWindow ?? u?.contextWindow ?? null;
                if (win && win > 0 && used > 0) {
                  return <span className="struct-inspect-pct num">{Math.round((used / win) * 100)}%</span>;
                }
                return null;
              })()}
              <Icon name="chev" cls="xs struct-inspect-chev" />
            </button>
          </div>
        </>
      }
      rows={showTreeCard ? rows : null}
      treeAction={
        <>
          {" "}
          {relatedAsgn ? (
            <button
              type="button"
              className="struct-head-btn"
              onClick={() => api.openTab(graphKey(relatedAsgn.coordinationId), { dest: "workbench", beside: true })}
            >
              <Icon name="diagram" cls="xs" />
              <span>{t("right.openGraph")}</span>
              <Icon name="arrowDiag" cls="xs" />
            </button>
          ) : null}{" "}
        </>
      }
    >
      {owned.length > 0 ? (
        <section className="struct-card" aria-label={t("sessions.agentOwned")}>
          <div className="struct-card-head">
            <Icon name="panels" cls="xs" />
            <strong>{t("sessions.agentOwned")}</strong>
            <span className="struct-count-pill num">{owned.length}</span>
          </div>
          <div className="struct-list">
            {owned.map((sess) => (
              <div key={sess.tabKey} className="struct-sess-row">
                <button
                  type="button"
                  className="struct-sess-open"
                  onClick={() => {
                    if (sess.kind === "terminal") {
                      const uiTerms = api.ui.getState().terms;
                      const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === sess.id)?.[0];
                      api.openTab(termKey(existingLocal ?? sess.id), { dest: "workbench", beside: true });
                      return;
                    }
                    api.openTab(sess.tabKey, { dest: "workbench", beside: true });
                  }}
                >
                  <Icon name={sess.icon} cls="xs" />
                  <span className="ell grow">{sess.title}</span>
                  <span className="struct-sess-state">{sess.stateLabel}</span>
                </button>
                <button
                  type="button"
                  className="ibtn sm"
                  data-tip={t("sessions.endSession")}
                  aria-label={t("sessions.endSession")}
                  onClick={() => {
                    if (sess.kind === "terminal") {
                      const uiTerms = api.ui.getState().terms;
                      const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === sess.id)?.[0];
                      killTerminalTab(api, existingLocal ?? sess.id);
                      return;
                    }
                    if (sess.kind === "browser") {
                      void api.host.client.browser
                        ?.closeSession(sess.id)
                        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
                      return;
                    }
                    if (sess.computer) void endComputerSession(api, sess.computer);
                  }}
                >
                  <Icon name="x" cls="xs" />
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {relatedWorktrees.length > 0 ? (
        <section className="struct-card" aria-label={t("wt.relatedWorktrees")}>
          <div className="struct-card-head">
            <Icon name="branch" cls="xs" />
            <strong>{t("wt.relatedWorktrees")}</strong>
            <span className="struct-count-pill num">{relatedWorktrees.length}</span>
          </div>
          <div className="struct-list">
            {relatedWorktrees.map((wt) => {
              const wtAgents = agents.filter((other) => !other.archived && other.workspaceId === wt.id);
              const isCreator = wt.createdByAgentId === a.id;
              return (
                <div key={wt.id} className="struct-sess-row">
                  <button
                    type="button"
                    className="struct-sess-open"
                    title={wt.path}
                    onClick={() => switchWorkspace(api, wt.id)}
                  >
                    <Icon name="branch" cls="xs" />
                    <span className="ell grow">{wt.branch || wt.name}</span>
                    <span className="struct-sess-state">
                      {wtAgents.length > 0
                        ? t("project.agentCount", { n: wtAgents.length })
                        : isCreator
                          ? t("wt.owner.createdTag")
                          : t("wt.owner.idleTag")}
                    </span>
                  </button>
                  {api.host.client.worktreeDiff && wt.id !== a.workspaceId ? (
                    <button
                      type="button"
                      className="ibtn sm"
                      data-tip={t("wt.compareWith", { branch: wt.branch || wt.name })}
                      aria-label={t("wt.compareWith", { branch: wt.branch || wt.name })}
                      onClick={() => api.openTab(wtDiffKey(a.workspaceId, wt.id), { dest: "workbench", beside: true })}
                    >
                      <Icon name="compare" cls="xs" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {forks.length > 0 ? (
        <section className="struct-card" aria-label={t("orch.inline.transfers")}>
          <div className="struct-card-head">
            <Icon name="branch" cls="xs" />
            <strong>{t("orch.inline.transfers")}</strong>
            <span className="struct-count-pill num">{forks.length}</span>
          </div>
          <div className="struct-list">
            {forks.map((f) => {
              const fWs = workspaces.find((w) => w.id === f.workspaceId);
              return (
                <button
                  key={f.id}
                  type="button"
                  className="struct-fork-row"
                  onClick={() => api.openTab(agentKey(f.id), { dest: "workbench", beside: true })}
                >
                  <span className="ell grow">{f.title}</span>
                  {fWs?.branch ? <span className="struct-fork-branch mono">{fWs.branch}</span> : null}
                  <Icon name="chev" cls="xs struct-fork-chev" />
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      <section className="struct-card struct-runtime-card" aria-label={t("right.runtime")}>
        <div className="struct-card-head">
          <Icon name="sliders" cls="xs" />
          <strong>{t("right.runtime")}</strong>
        </div>

        <div className="struct-kv-list">
          <div className="struct-kv-row">
            <span className="struct-kv-lbl">{t("right.permission")}</span>
            <span className="struct-perm-pill" data-perm={a.permissionMode} title={t(`perm.${a.permissionMode}.desc`)}>
              <Icon name={PERM_ICON[a.permissionMode]} cls="xs" />
              <span>{t(`perm.${a.permissionMode}`)}</span>
            </span>
          </div>

          {access && (access.scopeFence || access.allowedPeerHostIds.length > 0) ? (
            <div className="struct-pill-wrap">
              {access.scopeFence ? (
                <span className="orch-chip">
                  {t(`right.scopeFence.${access.scopeFence.kind}` as "right.scopeFence.spec")}
                </span>
              ) : null}
              {access.allowedPeerHostIds.length > 0 ? (
                <span className="orch-chip">
                  {t("right.allowedPeers")} · {access.allowedPeerHostIds.length}
                </span>
              ) : null}
            </div>
          ) : null}

          {showAccountRow ? (
            <div className="struct-kv-row">
              <span className="struct-kv-lbl">{t("newAgent.authOverride")}</span>
              {agentAuth.canSwitch ? (
                <button
                  type="button"
                  className={
                    agentAuth.hasExplicitOverride
                      ? "profile-warn-pill conv-auth-pill right-auth-pill"
                      : "pill conv-auth-pill right-auth-pill"
                  }
                  aria-label={`${t("conv.authSwitcherAria")} · ${accountDescription}`}
                  title={`${accountDescription} · ${t("conv.authSwitchTitle")}`}
                  onClick={(ev) =>
                    api.overlays.menu(ev.currentTarget, buildAgentAuthMenuItems(api, a, agentAuth), {
                      align: "end",
                      cls: "wide",
                    })
                  }
                >
                  {accountValue}
                  <Icon name="down" cls="xs" />
                </button>
              ) : (
                <span className="struct-account-val" title={accountDescription}>
                  {accountValue}
                </span>
              )}
            </div>
          ) : null}
        </div>

        {totalNativeSessions > 0 ? (
          <div className="struct-sessions-block">
            <div className="struct-subhead">
              <span>
                {totalNativeSessions > 1
                  ? t("right.nativeSessions")
                  : currentNative
                    ? t("right.native")
                    : t("right.priorSessions")}
              </span>
              {totalNativeSessions > 1 ? <span className="struct-count-pill num">{totalNativeSessions}</span> : null}
            </div>
            <div className="struct-sessions-list">
              {currentNative ? (
                <SessionIdBadge
                  variant="row"
                  executor={currentNative.executor}
                  executorName={label.execName(currentNative.executor)}
                  nativeId={currentNative.nativeId}
                  hostId={agentWs?.hostId ?? agentHostSource?.host?.id}
                  tag={nativeRole ?? (priorSessions.length > 0 ? t("right.sessionCurrent") : undefined)}
                  tagTone={nativeRole ? "muted" : "ok"}
                  active
                />
              ) : null}
              {priorSessions.map((s) => (
                <SessionIdBadge
                  key={nativeSessionKey(s)}
                  variant="row"
                  executor={s.executor}
                  executorName={label.execName(s.executor)}
                  nativeId={s.nativeId}
                  hostId={agentWs?.hostId ?? agentHostSource?.host?.id}
                  tag={s.resumable === false ? undefined : t("companion.session.resumable")}
                  tagTone="accent"
                  openHint={t("right.sessionOpenHint")}
                  onOpen={() => {
                    openRamulusUri(
                      api,
                      formatNativeSessionUri(s.executor, s.nativeId, agentWs?.hostId ?? agentHostSource?.host?.id),
                    );
                  }}
                />
              ))}
            </div>
          </div>
        ) : null}
      </section>

      {ctx ? (
        <section className="struct-card struct-adoption-card" aria-label={t("right.adoption")}>
          <div className="struct-card-head">
            <Icon name="sparkles" cls="xs" />
            <strong>{t("right.adoption")}</strong>
            {adoption ? (
              <span
                className={`orch-pill ${adoption.guidanceScenario === "default" ? "is-muted" : "is-run"} struct-head-pill`}
                title={t("right.guidanceScenario")}
              >
                {t(`right.scenario.${adoption.guidanceScenario ?? "default"}`)}
              </span>
            ) : null}
          </div>
          <div className="struct-adoption-body">
            {adoption && (adoption.suite || adoption.profile) ? (
              <div className="struct-kv-list is-tight">
                {adoption.suite ? (
                  <div className="struct-kv-row">
                    <span className="struct-kv-lbl">{t("right.suite")}</span>
                    <span className="orch-chip mono" title={`${adoption.suite.name} · ${adoption.suite.mode}`}>
                      <span>
                        {adoption.suite.name} · {adoption.suite.mode}
                      </span>
                    </span>
                  </div>
                ) : null}
                {adoption.profile ? (
                  <div className="struct-kv-row">
                    <span className="struct-kv-lbl">{t("right.profile")}</span>
                    <span className="orch-chip mono" title={`${adoption.profile.name}@${adoption.profile.version}`}>
                      <span>
                        {adoption.profile.name}@{adoption.profile.version}
                      </span>
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
            <SessionSkills key={a.id} agent={a} context={ctx} visible={visible} />
          </div>
          {adoption ? (
            <button
              type="button"
              className="struct-adoption-foot is-btn"
              title={`${t("context.inspectAction")} · ${t("right.guidanceTooltip", { n: adoption.l0Tokens })}`}
              aria-label={`${t("context.inspectAction")} · ${t("right.guidanceTokens", { n: adoption.l0Tokens })}`}
              onClick={() => {
                const agentPane = panes(api.group().root).find((p) => p.tabs[p.act] === agentKey(a.id))?.id;
                api.openTab(contextKey(a.id), {
                  dest: "workbench",
                  beside: agentPane ? { paneId: agentPane } : true,
                });
              }}
            >
              <span className="struct-adoption-foot-lbl">{t("right.guidanceFootprint")}</span>
              <span className="struct-adoption-foot-val num">
                {t("right.guidanceTokens", { n: adoption.l0Tokens })}
              </span>
              <span className="struct-adoption-cta">
                <span>{t("context.inspectShort")}</span>
                <Icon name="chev" cls="xs struct-adoption-foot-chev" />
              </span>
            </button>
          ) : null}
        </section>
      ) : null}
      {contextError ? (
        <button type="button" className="btn ghost" onClick={() => void reloadContext(true)}>
          {t("right.adoption")} · {t("common.retry")}
        </button>
      ) : null}
    </StructurePanel>
  );
});

function SharedStructure({ rows, current }: SharedInspector) {
  const api = useShell(),
    t = useT();
  const row = rows.find((r) => r.id === current);
  const [selected, select] = useState<string | null>(null);
  if (!row)
    return (
      <EmptyState
        surface="rail"
        scene="conversation"
        title={t("right.structureEmptyTitle")}
        body={t("right.structureEmpty")}
      />
    );
  const menu = (anchor: HTMLElement, point?: { x: number; y: number }) =>
    api.overlays.menu(anchor, agentMenuItems(api, row, { surface: "inspector" }), {
      ...(point ? { point } : { align: "end" }),
    });
  const state = t(row.attention ? attentionKey(row.attention) : stateKey(row.state));
  const tabKey = row.id;
  const mark = <CreatorMark row={row} state={state} />;
  const nodes: ReactNode[] = [];
  const children = new Map(
    row.thread.turns.flatMap((turn, i) =>
      (turn.children ?? []).map((child) => [child.id, { ...child, turnIndex: i + 1 }] as const),
    ),
  );
  const byParent = new Map<string | null, string[]>();
  for (const child of children.values()) {
    const parent = child.parent && children.has(child.parent) ? child.parent : null;
    const group = byParent.get(parent);
    if (group) group.push(child.id);
    else byParent.set(parent, [child.id]);
  }
  const seen = new Set<string>();
  function append(id: string | null, depth: number) {
    for (const key of byParent.get(id) ?? []) {
      const child = children.get(key);
      if (!child || seen.has(key)) continue;
      seen.add(child.id);
      nodes.push(
        <StructureRow
          key={child.id}
          tabKey={tabKey}
          agent={{
            title: child.title || t("team.child"),
            state: child.status === "completed" ? "done" : child.status,
            attention: null,
          }}
          current={selected === child.id}
          depth={depth}
          mark={<Icon name="agent" cls="sm" />}
          onSelect={() => {
            select(child.id);
            api.openTab(tabKey, { dest: "workbench" });
            requestConversationJump({ agentId: tabKey, targetPane: api.group().focus, turnIndex: child.turnIndex });
          }}
        />,
      );
      append(child.id, depth + 1);
    }
  }
  append(null, 1);
  for (const child of children.values()) if (!seen.has(child.id)) append(child.parent, 1);
  nodes.unshift(
    <StructureRow
      key={row.id}
      agent={row}
      tabKey={row.id}
      mark={mark}
      depth={0}
      current={!selected || !children.has(selected)}
      onOpenMenu={menu}
      onSelect={() => {
        select(null);
        api.openTab(row.id, { dest: "workbench" });
      }}
    />,
  );
  return (
    <StructurePanel
      title={row.title}
      mark={mark}
      state={state}
      tabKey={row.id}
      execTokens={sharedRuntimeLabel(row)}
      external
      statusTone={
        row.attention ? "attention" : row.state === "running" ? "running" : row.state === "done" ? "ok" : "error"
      }
      onMenu={menu}
      origin={<span className="struct-origin-pill">{t("team.by", { name: row.author })}</span>}
      rows={nodes.length > 1 ? nodes : null}
    />
  );
}

function StructurePanel({
  title,
  tabKey,
  mark,
  execTokens,
  external,
  state,
  statusTone,
  origin,
  onMenu,
  details,
  rows,
  treeAction,
  children,
}: {
  title: string;
  tabKey: string;
  rows: ReactNode[] | null;
  treeAction?: ReactNode;
  details?: ReactNode;
  mark: ReactNode;
  execTokens: string[];
  external: boolean;
  state: string;
  statusTone: string;
  origin: ReactNode;
  onMenu: (anchor: HTMLElement, point?: { x: number; y: number }) => void;
  children?: ReactNode;
}) {
  const t = useT();
  const execParts = execTokens.join(" · ");
  const execLead = execTokens.slice(0, -1).join(" · ");
  const execTail = execTokens[execTokens.length - 1] ?? "";

  return (
    <div className="struct-scroll">
      <section
        className="struct-card struct-hero"
        aria-label={title}
        draggable
        onDragStart={(ev) => ev.dataTransfer.setData(TAB_DRAG_TYPE, tabKey)}
        onContextMenu={(ev) => {
          ev.preventDefault();
          onMenu(ev.currentTarget, { x: ev.clientX, y: ev.clientY });
        }}
      >
        <div className="struct-hero-top">
          <span className="struct-hero-mark" aria-hidden="true">
            {mark}
          </span>
          <div className="struct-hero-copy">
            <h3 className="struct-hero-title" title={title}>
              {title}
            </h3>
            <div className="struct-hero-sub">
              <span className="struct-hero-exec" title={execParts}>
                {execLead ? `${execLead} · ` : ""}
                <span className="struct-hero-exec-tail">
                  {execTail}
                  {external ? (
                    <span
                      className="struct-info-hint"
                      data-tip={t("right.externalNote")}
                      title={t("right.externalNote")}
                    >
                      <Icon name="info" cls="xs" />
                    </span>
                  ) : null}
                </span>
              </span>
            </div>
          </div>
          <button
            type="button"
            className="ibtn sm struct-hero-more"
            aria-label={t("agent.actions")}
            aria-haspopup="menu"
            data-tip={t("agent.actions")}
            onClick={(ev) => onMenu(ev.currentTarget)}
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>

        <div className="struct-hero-pills">
          <span className="struct-status-pill" data-tone={statusTone}>
            <span className="struct-status-dot" aria-hidden="true" />
            <span>{state}</span>
          </span>

          {origin}
        </div>
        {details}
      </section>
      {rows && <StructureTree rows={rows} action={treeAction} />}
      {children}
    </div>
  );
}

function StructureTree({ rows, action }: { rows: ReactNode[]; action?: ReactNode }) {
  const t = useT();
  return (
    <section className="struct-card struct-tree-card" aria-label={t("right.treeSection")}>
      <div className="struct-card-head">
        <Icon name="tree" cls="xs" />
        <strong>{t("right.treeSection")}</strong>
        <span className="struct-count-pill num">{rows.length}</span>
        {action}
      </div>
      <div
        className="ftree struct-tree"
        role="tree"
        aria-label={t("right.structure")}
        onKeyDown={(ev) => treeKeyDown(ev)}
      >
        {rows}
      </div>
    </section>
  );
}
const StructureAgentRow = memo(function StructureAgentRow({
  agent: x,
  depth: d,
  current,
  menuOpen,
  branch,
  label,
  onOpenMenu,
}: {
  agent: Agent;
  depth: number;
  current: boolean;
  menuOpen: boolean;
  branch: string | null;
  label: ReturnType<typeof useAgentLabel>;
  onOpenMenu: (agent: Agent, anchor: HTMLElement, point?: { x: number; y: number }) => void;
}) {
  return (
    <StructureRow
      agent={x}
      tabKey={agentKey(x.id)}
      depth={d}
      current={current}
      menuOpen={menuOpen}
      branch={branch}
      mark={<AgentMark agent={x} label={label.mark(x)} stateLabel={label.state(x)} />}
      onOpenMenu={(anchor, point) => onOpenMenu(x, anchor, point)}
    />
  );
});
function StructureRow({
  agent: x,
  tabKey,
  depth: d,
  current,
  menuOpen,
  branch,
  mark,
  onOpenMenu,
  onSelect,
}: {
  agent: Pick<Agent, "title" | "state" | "attention"> & { archived?: boolean };
  tabKey: string;
  depth: number;
  current: boolean;
  menuOpen?: boolean;
  branch?: string | null;
  mark: ReactNode;
  onOpenMenu?: (anchor: HTMLElement, point?: { x: number; y: number }) => void;
  onSelect?: () => void;
}) {
  const api = useShell();
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const visualDepth = Math.min(d, MAX_VISUAL_DEPTH);

  const longPress = useTouchDragLongPress({
    dragToward: "left",
    getDragPayload: () => ({
      tabKey: tabKey,
      title: x.title,
      fromPaneId: null,
      mention: tabKey.startsWith("team:") ? null : parseTabKeyMention(tabKey, api.host.getState()),
      origin: "right-sheet",
    }),
    onLongPress: ({ x: px, y: py }) => {
      const el = rowRef.current;
      if (!el) return;
      onOpenMenu?.(el, { x: px, y: py });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  return (
    <div
      ref={rowRef}
      className={`row frow struct-row${x.archived ? " archived" : ""}${menuOpen ? " menu-open" : ""}`}
      role="treeitem"
      tabIndex={current ? 0 : -1}
      style={{ "--d": visualDepth } as CSSProperties}
      data-d={d}
      data-touch-drag=""
      data-pressing={longPress.pressing ? "true" : undefined}
      data-drag-armed={longPress.dragArmed ? "true" : undefined}
      aria-level={d + 1}
      aria-current={current ? true : undefined}
      draggable
      onDragStart={(ev) => ev.dataTransfer.setData(TAB_DRAG_TYPE, tabKey)}
      onPointerDown={(ev) => {
        if ((ev.target as Element | null)?.closest(".frow-acts")) return;
        longPress.onPointerDown(ev);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClick={(ev) => {
        if ((ev.target as Element).closest(".frow-acts")) return;
        if (onSelect) onSelect();
        else api.openTab(tabKey, { dest: "workbench", beside: true });
      }}
      onContextMenu={(ev) => {
        ev.preventDefault();
        onOpenMenu?.(ev.currentTarget, { x: ev.clientX, y: ev.clientY });
      }}
      onKeyDown={(ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          if (onSelect) onSelect();
          else api.openTab(tabKey, { dest: "workbench", beside: true });
        }
      }}
    >
      <TreeGuides visualDepth={visualDepth} />
      <span className="row-pill">
        <span className="id">{mark}</span>
        <span className="lbl">
          <span className="t" title={x.title}>
            {x.title}
          </span>
          {branch ? (
            <span className="struct-branch mono" title={branch}>
              <Icon name="branch" cls="xs" />
              <span className="ell">{branch}</span>
            </span>
          ) : null}
        </span>
        <span className="meta">
          {x.attention ? (
            <span style={{ color: "var(--status-attention)" }}>{t(attentionKey(x.attention))}</span>
          ) : (
            t(stateKey(x.state))
          )}
        </span>
        {onOpenMenu && (
          <span className="frow-acts">
            <button
              type="button"
              className="ibtn sm"
              tabIndex={-1}
              aria-label={t("agent.actions")}
              aria-haspopup="menu"
              onClick={(ev) => {
                ev.stopPropagation();
                onOpenMenu?.(ev.currentTarget);
              }}
            >
              <Icon name="more" cls="sm" />
            </button>
          </span>
        )}
      </span>
    </div>
  );
}
