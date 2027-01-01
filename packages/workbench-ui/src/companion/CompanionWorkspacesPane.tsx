// Projects and their worktree families in the Companion inspector. The same workspace
// detail can also open as an independent Companion tab.
import "./companion-dest-styles.ts";
import { type Agent, type CompanionSummary, type FileEntry, unscopeIdentifier, type Workspace } from "@ramulus/core";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, Icon } from "../icons.tsx";
import { agentCopyItems, entityCopyItems } from "../model/entity-copy.ts";
import { agentForList, agentStatusFilter, formatWorkspacePath } from "../model/tree.ts";
import { draftKey, keyType } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { agentKey, wsAndRest } from "../workbench/keys.ts";
import { useAgentLabel } from "../workbench/labels.ts";
import { ChangesPanel } from "../workbench/lazy-surfaces.ts";
import { findWorktreeFamily } from "../workbench/model/file-navigation.ts";
import { FilesPanel } from "../workbench/Right.tsx";
import { newMatterFromPanel } from "./CompanionMatterDialog.tsx";
import { CompanionProjectTree } from "./CompanionProjectTree.tsx";
import { CompanionTabButton } from "./CompanionTabButton.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { workerDestination } from "./CompanionWorkerWorkspace.tsx";
import { attachRefToCompanionComposer } from "./companion-composer-refs.ts";
import { buildCompanionWorkspacesModel, type CompanionWorkspaceEntry } from "./companion-workspaces-model.ts";
import { workerDisplayStatus } from "./display-status.ts";
import { companionWorkspaceKey } from "./keys.ts";
import { useCompanionMatters, useCompanionWorkers } from "./use-companion.ts";

const WS_DETAIL_TABS = ["agents", "files", "changes"] as const;
type WsDetailTab = (typeof WS_DETAIL_TABS)[number];

const REVEAL_REVALIDATE_DELAY_MS = 180;

export interface CompanionWorkspacesPaneProps {
  workspaceId?: string;
  companion: CompanionSummary;
  activeKey?: string | null | undefined;
  overlay: boolean;
  visible: boolean;
}

export const CompanionWorkspacesPane = memo(function CompanionWorkspacesPane({
  workspaceId,
  companion,
  activeKey,
  overlay,
  visible,
}: CompanionWorkspacesPaneProps) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const agentLabel = useAgentLabel();
  const { workers, startWorker } = useCompanionWorkers(companion.companionId);
  const { matters, createMatter } = useCompanionMatters(companion.companionId, {
    visible:
      visible &&
      !workspaceId &&
      workers.some((w) => w.workspaceRef && w.matterId && w.status !== "archived" && w.status !== "stopped"),
  });
  const canAssign = companion.status !== "archived" && companion.status !== "paused";
  const startTask = useCallback(
    (ws: Workspace) => newMatterFromPanel(api, companion, { createMatter }, startWorker, ws),
    [api, companion, createMatter, startWorker],
  );

  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const agents = useHostTree((s) => s.agents);
  const changesByWorkspace = useHostTree((s) => s.changesByWorkspace);
  const sidebarOrder = useUi((s) => s.prefs.sidebarOrder);

  const [selectedWsId, setSelectedWsId] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<WsDetailTab>("agents");
  const model = useMemo(
    () =>
      buildCompanionWorkspacesModel({
        companionHostId: companion.hostId,
        companionId: companion.companionId,
        workers,
        projects,
        workspaces,
        agents,
        changesByWorkspace,
        projectOrder: sidebarOrder.projects,
        workspaceOrder: sidebarOrder.workspaces,
      }),
    [
      agents,
      changesByWorkspace,
      companion.hostId,
      companion.companionId,
      workers,
      projects,
      sidebarOrder.projects,
      sidebarOrder.workspaces,
      workspaces,
    ],
  );

  const targetId = workspaceId ?? selectedWsId;
  const selectedEntry = useMemo(() => {
    if (!targetId) return null;
    for (const group of model.groups) {
      for (const project of group.projects) {
        const hit = project.workspaces.find(({ ws }) => ws.id === targetId);
        if (hit) return hit;
      }
    }
    return null;
  }, [model, targetId]);
  const selectedWs = selectedEntry?.ws ?? null;
  const selectedWsConnection = useHostTree(
    (s) => (selectedWs ? host.connectionForWorkspace?.(selectedWs.id) : null) ?? s.connection,
  );

  // Keep workspace changes live while viewing a drilled-in workspace's Files or Changes
  useEffect(() => {
    if (!visible || !selectedWs || selectedWs.unavailable || selectedWsConnection !== "live") return;
    if (subTab !== "files" && subTab !== "changes") return;
    return host.watchWorkspaceChanges?.(selectedWs.id);
  }, [host, selectedWs, selectedWsConnection, subTab, visible]);

  useEffect(() => {
    if (!visible || !selectedWs || selectedWs.unavailable || selectedWsConnection !== "live") return;
    const warm = Boolean(host.getState().changesByWorkspace[selectedWs.id]?.data);
    if (!warm) {
      host.loadWorkspaceChanges(selectedWs.id, { silent: true });
      return;
    }
    if (subTab !== "changes") return;
    const timer = setTimeout(() => {
      host.loadWorkspaceChanges(selectedWs.id, { silent: true });
    }, REVEAL_REVALIDATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [host, selectedWs, selectedWsConnection, subTab, visible]);

  const mentionWorkspace = useCallback(
    (ws: Workspace) => {
      triggerHaptic(api.platform, api.ui, "selection");
      const label = ws.branch ? `${ws.name} (${ws.branch})` : ws.name;
      attachRefToCompanionComposer(api, companion.companionId, {
        ref: { kind: "file", workspaceId: ws.id, path: "" },
        label,
        sub: formatWorkspacePath(ws.path) || ws.path,
        icon: ws.worktree ? "branch" : "folder",
        workspaceId: ws.id,
      });
      if (overlay) api.setRight(false);
    },
    [api, overlay, companion.companionId],
  );

  const mentionAgent = useCallback(
    (agent: Agent, ws: Workspace, withSummaryPrompt = true) => {
      triggerHaptic(api.platform, api.ui, "selection");
      attachRefToCompanionComposer(api, companion.companionId, {
        ref: {
          kind: "agent",
          hostId: ws.hostId || companion.hostId,
          agentId: unscopeIdentifier(agent.id),
          workspaceId: ws.id,
          title: agent.title,
        },
        label: agent.title,
        sub: ws.branch ? `${ws.name} (${ws.branch})` : ws.name,
        icon: "agent",
        workspaceId: ws.id,
        ...(withSummaryPrompt ? { promptText: t("companion.ws.summaryPrompt", { agent: agent.title }) } : {}),
      });
      if (overlay) api.setRight(false);
    },
    [api, overlay, companion.hostId, companion.companionId, t],
  );

  const openTab = useCallback(
    (key: string) => {
      triggerHaptic(api.platform, api.ui, "selection");
      api.openTab(key, { dest: "companion", beside: true });
      if (overlay) api.setRight(false);
    },
    [api, overlay],
  );

  const openAgentMenu = (anchor: HTMLElement, agent: Agent, ws: Workspace, point?: { x: number; y: number }) => {
    api.overlays.menu(
      anchor,
      [
        { label: t("companion.ws.openSplit"), icon: "splitR", run: () => openTab(agentKey(agent.id)) },
        {
          label: t("companion.ws.askSummary", { name: companion.name }),
          icon: "comment",
          disabled: companion.status === "archived",
          run: () => mentionAgent(agent, ws, true),
        },
        { sep: true },
        ...agentCopyItems(api, agent),
        { sep: true },
        {
          label: t("companion.ws.openInWorkbench"),
          icon: "panels",
          run: () => api.openTab(agentKey(agent.id), { dest: "workbench" }),
        },
      ],
      point ? { point } : { align: "end" },
    );
  };

  const openWorkspaceInWorkbench = useCallback(
    (ws: Workspace) => {
      const targetAgent = model.agentIndex.roots.get(ws.id)?.[0];
      if (targetAgent) {
        api.openTab(agentKey(targetAgent.id), { dest: "workbench" });
      } else {
        api.setWs(ws.id);
        api.go("workbench");
      }
      if (overlay) api.setRight(false);
    },
    [api, model.agentIndex, overlay],
  );

  const openWorkspaceMenu = useCallback(
    (anchor: HTMLElement, entry: CompanionWorkspaceEntry, point?: { x: number; y: number }) => {
      const { ws } = entry;
      const items: MenuItem[] = [
        ...(!workspaceId
          ? [
              {
                label: t("companion.ws.openSplit"),
                icon: "splitR" as const,
                run: () => openTab(companionWorkspaceKey(companion.companionId, ws.id)),
              },
            ]
          : []),
        {
          label: t("companion.ws.mention"),
          icon: "comment",
          disabled: companion.status === "archived",
          run: () => mentionWorkspace(ws),
        },
        { sep: true },
        {
          label: t("companion.ws.newAgent"),
          icon: "edit",
          disabled: Boolean(ws.unavailable),
          run: () => openTab(draftKey(ws.id)),
        },
        {
          label: t("companion.worker.start"),
          icon: "goal",
          disabled: !canAssign || Boolean(ws.unavailable),
          run: () => startTask(ws),
        },
        ...(ws.git && !ws.unavailable
          ? [
              {
                label: t("companion.ws.newWorktree"),
                icon: "branch" as const,
                run: () => void import("../workbench/WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, ws)),
              },
            ]
          : []),
        { sep: true },
        {
          label: t("companion.ws.openInWorkbench"),
          icon: "panels",
          run: () => openWorkspaceInWorkbench(ws),
        },
        ...entityCopyItems(api, { kind: "workspace", workspaceId: ws.id }),
        {
          label: t("file.copyFullPath"),
          preview: ws.path,
          icon: "copy",
          run: () =>
            void writeClipboardText(ws.path).then((ok) => {
              api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
            }),
        },
      ];
      api.overlays.menu(anchor, items, point ? { point } : { align: "end" });
    },
    [
      api,
      canAssign,
      startTask,
      mentionWorkspace,
      openTab,
      openWorkspaceInWorkbench,
      companion.companionId,
      companion.status,
      t,
      workspaceId,
    ],
  );

  function detail() {
    if (!selectedEntry || !selectedWs) {
      return <EmptyState surface="rail" scene="files" title={t("right.unavailableTitle")} />;
    }
    const ws = selectedWs;
    const wtFamily = findWorktreeFamily(ws, workspaces);
    const wsAgents = model.agentIndex.roots.get(ws.id) ?? [];
    const activeWsFilePath =
      activeKey && keyType(activeKey) === "file" && wsAndRest(activeKey).ws === ws.id
        ? wsAndRest(activeKey).rest
        : null;
    const changedCount = selectedEntry.changedFilesCount;

    const sendWsFileToCompanion = (entry: FileEntry) => {
      const name = entry.path.split("/").pop() || entry.path;
      attachRefToCompanionComposer(api, companion.companionId, {
        ref: { kind: "file", workspaceId: ws.id, path: entry.path },
        label: name,
        sub: ws.branch ? `${ws.name} (${ws.branch})` : ws.name,
        icon: entry.kind === "dir" ? "folder" : "file",
        workspaceId: ws.id,
      });
      if (overlay) api.setRight(false);
    };

    const askReviewChanges = () => {
      const wsLabel = ws.branch ? `${ws.name} (${ws.branch})` : ws.name;
      attachRefToCompanionComposer(api, companion.companionId, {
        ref: { kind: "diff", workspaceId: ws.id },
        label: t("companion.ref.diff", { name: ws.name }),
        sub: ws.branch ?? undefined,
        icon: "compare",
        workspaceId: ws.id,
        promptText: t("companion.ws.reviewPrompt", { workspace: wsLabel }),
      });
      if (overlay) api.setRight(false);
    };

    return (
      <div className="companion-page companion-ws-drill">
        <div className="companion-page-bar companion-ws-drill-bar">
          {!workspaceId && (
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("companion.panel.back")}
              data-tip={t("companion.panel.back")}
              onClick={() => setSelectedWsId(null)}
            >
              <Icon name="left" cls="sm" />
            </button>
          )}
          <div className="companion-ws-drill-id">
            {!workspaceId || !ws.branch ? (
              <b className="ell" title={ws.name}>
                {ws.name}
              </b>
            ) : null}
            {ws.branch ? (
              wtFamily.length > 1 ? (
                <button
                  type="button"
                  className="companion-ws-branch-btn"
                  data-tip={t("companion.ws.switchWorktree")}
                  aria-haspopup="menu"
                  onClick={(e) => {
                    const items: MenuItem[] = wtFamily.map((sib) => ({
                      label: sib.branch || sib.name,
                      sub: formatWorkspacePath(sib.path) || sib.path,
                      mark: <WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />,
                      checked: sib.id === ws.id,
                      run: () =>
                        workspaceId
                          ? api.openTab(companionWorkspaceKey(companion.companionId, sib.id), { dest: "companion" })
                          : setSelectedWsId(sib.id),
                    }));
                    api.overlays.menu(e.currentTarget, items, { align: "start" });
                  }}
                >
                  <Icon name="branch" cls="xs" />
                  <span className="ell">{ws.branch}</span>
                  <Icon name="down" cls="xs" />
                </button>
              ) : (
                <span className="companion-ws-branch-pill">
                  <Icon name="branch" cls="xs" />
                  <span className="ell">{ws.branch}</span>
                </span>
              )
            ) : null}
          </div>
          <div className="companion-ws-drill-acts">
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("companion.ws.mention")}
              data-tip={t("companion.ws.mention")}
              disabled={companion.status === "archived"}
              onClick={() => mentionWorkspace(ws)}
            >
              <Icon name="comment" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.more")}
              data-tip={t("common.more")}
              aria-haspopup="menu"
              onClick={(e) => openWorkspaceMenu(e.currentTarget, selectedEntry)}
            >
              <Icon name="more" cls="xs" />
            </button>
          </div>
        </div>

        <CompanionWsDetailSubtabs
          subTab={subTab}
          visible={visible}
          agentsCount={wsAgents.length}
          withWorkers={selectedEntry.workers.length > 0}
          changesCount={changedCount}
          onChange={setSubTab}
        />

        <KeepAlivePanels
          activeKey={subTab}
          order={WS_DETAIL_TABS}
          motion="horizontal"
          visible={visible}
          className="rb-pane-stack"
          entries={[
            {
              key: "agents",
              className: "companion-activity companion-ws-agents-pane",
              render: () => (
                <div className="companion-activity-body">
                  {selectedEntry.workers.length > 0 ? (
                    <div className="companion-ws-agent-list">
                      <div className="companion-ws-worker-heading">
                        <b>{t("companion.worker.title")}</b>
                        <span>{t("companion.worker.readonlyWorkspace")}</span>
                      </div>
                      {selectedEntry.workers.map((worker) => {
                        const { tabKey, open } = workerDestination(api, worker, overlay);
                        const status = workerDisplayStatus(worker);
                        return (
                          <CompanionTabButton
                            key={worker.workerId}
                            className="companion-ws-agent-row companion-ws-worker-row"
                            tabKey={tabKey}
                            dragTitle={worker.title}
                            onClick={open}
                          >
                            <CompanionWorkAvatar companion={companion} status={status} showMark={false} size={26} />
                            <span className="companion-ws-agent-copy">
                              <span className="companion-ws-agent-title ell">{worker.title}</span>
                              <span className="companion-ws-agent-sub ell">
                                {[t(`companion.worker.status.${status}`), worker.reportSummary || worker.latestProgress]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </span>
                            </span>
                            <Icon name="chev" cls="xs" />
                          </CompanionTabButton>
                        );
                      })}
                    </div>
                  ) : null}
                  {wsAgents.length === 0 && selectedEntry.workers.length === 0 ? (
                    <EmptyState surface="rail" scene="agent-tree" title={t("companion.ws.noAgents")} />
                  ) : (
                    <div className="companion-ws-agent-list">
                      {selectedEntry.workers.length > 0 && wsAgents.length > 0 ? (
                        <div className="companion-ws-worker-heading">
                          <b>{t("companion.ws.tab.agents")}</b>
                          <span className="num">{wsAgents.length}</span>
                        </div>
                      ) : null}
                      {wsAgents.map((rawAgent) => {
                        const ag = agentForList(rawAgent);
                        const isNeeds = agentStatusFilter(rawAgent) === "needs";
                        const isActiveTab = activeKey === agentKey(rawAgent.id);
                        return (
                          <div
                            key={rawAgent.id}
                            className={`companion-ws-agent-row${isActiveTab ? " is-active" : ""}${isNeeds ? " is-needs" : ""}`}
                          >
                            <CompanionTabButton
                              tabKey={agentKey(rawAgent.id)}
                              dragTitle={rawAgent.title}
                              className="companion-ws-agent-main"
                              onClick={() => openTab(agentKey(rawAgent.id))}
                              title={`${rawAgent.title} · ${agentLabel.state(ag)}`}
                            >
                              <span className="companion-ws-agent-mark" aria-hidden="true">
                                <AgentMark agent={ag} label={agentLabel.mark(ag)} stateLabel={agentLabel.state(ag)} />
                              </span>
                              <span className="companion-ws-agent-copy">
                                <span className="companion-ws-agent-title ell">{rawAgent.title}</span>
                                <span className="companion-ws-agent-sub ell">{agentLabel.state(ag)}</span>
                              </span>
                            </CompanionTabButton>
                            <div className="companion-ws-agent-acts">
                              <button
                                type="button"
                                className="ibtn sm"
                                aria-label={t("companion.ws.askSummary", { name: companion.name })}
                                data-tip={t("companion.ws.askSummary", { name: companion.name })}
                                disabled={companion.status === "archived"}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  mentionAgent(rawAgent, ws, true);
                                }}
                              >
                                <Icon name="comment" cls="xs" />
                              </button>
                              <button
                                type="button"
                                className="ibtn sm"
                                aria-label={t("common.more")}
                                aria-haspopup="menu"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openAgentMenu(e.currentTarget, rawAgent, ws);
                                }}
                              >
                                <Icon name="more" cls="xs" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="companion-ws-drill-footer companion-action-grid">
                    <button
                      type="button"
                      className={wsAgents.length === 0 ? "btn sm primary" : "btn sm"}
                      disabled={Boolean(ws.unavailable)}
                      onClick={() => openTab(draftKey(ws.id))}
                    >
                      <Icon name="edit" />
                      <span>{t("companion.ws.newAgent")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      aria-label={t("companion.worker.start")}
                      data-tip={t("companion.worker.start")}
                      disabled={!canAssign || Boolean(ws.unavailable)}
                      onClick={() => startTask(ws)}
                    >
                      <Icon name="goal" />
                      <span>{t("companion.ws.newTask")}</span>
                    </button>
                    {ws.git && !ws.unavailable ? (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          void import("../workbench/WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, ws))
                        }
                      >
                        <Icon name="branch" />
                        <span>{t("companion.ws.newWorktree")}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ),
            },
            {
              key: "files",
              className: "companion-files-subpane",
              render: (panelVisible) => (
                <FilesPanel
                  key={ws.id}
                  wsId={ws.id}
                  wsPath={ws.path}
                  archived={ws.archived}
                  unavailable={ws.unavailable ?? null}
                  activeFilePath={activeWsFilePath}
                  overlay={overlay}
                  visible={panelVisible}
                  openDest="companion"
                  onSendToChat={sendWsFileToCompanion}
                />
              ),
            },
            {
              key: "changes",
              className: "companion-files-subpane companion-ws-changes-pane",
              render: (panelVisible) => (
                <>
                  {changedCount > 0 ? (
                    <div className="companion-ws-changes-bar">
                      <span className="companion-ws-changes-summary num">
                        {changedCount === 1
                          ? t("companion.ws.changeOne")
                          : t("companion.ws.changesCount", { n: changedCount })}
                      </span>
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={companion.status === "archived"}
                        onClick={askReviewChanges}
                      >
                        <Icon name="comment" cls="xs" />
                        <span>{t("companion.ws.reviewChanges", { name: companion.name })}</span>
                      </button>
                    </div>
                  ) : null}
                  <ChangesPanel
                    key={ws.id}
                    workspace={ws}
                    activeKey={activeKey ?? null}
                    overlay={overlay}
                    visible={panelVisible}
                    openDest="companion"
                  />
                </>
              ),
            },
          ]}
        />
      </div>
    );
  }

  if (workspaceId) return detail();
  return (
    <KeepAlivePanels
      activeKey={selectedWs ? "detail" : "projects"}
      visible={visible}
      order={["projects", "detail"]}
      className="rb-pane-stack"
      motion="horizontal"
      entries={[
        {
          key: "projects",
          className: "companion-activity companion-ws-pane",
          render: () =>
            model.totalWorkspaces === 0 ? (
              <EmptyState
                surface="rail"
                scene="files"
                title={t("companion.ws.emptyTitle")}
                body={t("companion.ws.emptyBody", { name: companion.name })}
                actions={
                  <button type="button" className="btn sm primary" onClick={() => api.actions.addWorkspace()}>
                    <Icon name="folder" cls="xs" />
                    <span>{t("companion.ws.addWorkspace")}</span>
                  </button>
                }
              />
            ) : (
              <CompanionProjectTree
                companion={companion}
                overlay={overlay}
                matters={matters}
                model={model}
                workspaces={workspaces}
                activeKey={activeKey ?? null}
                onOpenTab={openTab}
                onSelectWs={(id) => {
                  setSelectedWsId(id);
                  setSubTab("agents");
                }}
                onOpenWsMenu={openWorkspaceMenu}
                onOpenAgentMenu={openAgentMenu}
              />
            ),
        },
        { key: "detail", className: "companion-files-pane", render: () => (selectedWs ? detail() : null) },
      ]}
    />
  );
});

function CompanionWsDetailSubtabs({
  subTab,
  visible,
  agentsCount,
  withWorkers,
  changesCount,
  onChange,
}: {
  subTab: WsDetailTab;
  visible: boolean;
  agentsCount: number;
  withWorkers: boolean;
  changesCount: number;
  onChange: (next: WsDetailTab) => void;
}) {
  const t = useT();
  const thumb = useSlidingThumb<HTMLFieldSetElement>(subTab, {
    active: visible,
    measureDeps: `${agentsCount}:${changesCount}:${withWorkers}`,
  });

  return (
    <div className="companion-panel-subtabs">
      <fieldset
        ref={thumb.trackRef}
        className="seg companion-panel-subtabs-seg companion-ws-subtabs-seg"
        aria-label={t("companion.panel.workspaces")}
      >
        <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        <button
          ref={thumb.setItemRef("agents")}
          type="button"
          aria-pressed={subTab === "agents"}
          onClick={() => onChange("agents")}
        >
          <Icon name={withWorkers ? "goal" : "agent"} cls="xs" />
          <span className="ell">{t(withWorkers ? "companion.ws.tab.work" : "companion.ws.tab.agents")}</span>
          {!withWorkers && agentsCount > 0 ? <span className="companion-seg-count num">{agentsCount}</span> : null}
        </button>
        <button
          ref={thumb.setItemRef("files")}
          type="button"
          aria-pressed={subTab === "files"}
          onClick={() => onChange("files")}
        >
          <Icon name="folder" cls="xs" />
          <span className="ell">{t("companion.ws.tab.files")}</span>
        </button>
        <button
          ref={thumb.setItemRef("changes")}
          type="button"
          aria-pressed={subTab === "changes"}
          onClick={() => onChange("changes")}
        >
          <Icon name="commit" cls="xs" />
          <span className="ell">{t("companion.ws.tab.changes")}</span>
          {changesCount > 0 ? <span className="companion-seg-count num">{changesCount}</span> : null}
        </button>
      </fieldset>
    </div>
  );
}
