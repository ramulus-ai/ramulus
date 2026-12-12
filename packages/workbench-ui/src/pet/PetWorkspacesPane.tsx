// Pet right-sidebar "Projects / Worktrees" territory tab (`PetPanel` tab `"workspaces"`):
// Centers Pet as the subject while giving direct access to this Host's Projects, Git Worktree families,
// grouped workspace access grants (Read & write / Read-only / Not authorized), live Agents, Files, and Changes —
// opening files, diffs, and Agents directly inside Pet's Stage beside Pet Talk.
import {
  type Agent,
  type FileEntry,
  type PetDefaultWorkspacePolicy,
  type PetSummary,
  type PetWorkspaceAccess,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, Icon } from "../icons.tsx";
import { agentForList, agentStatusFilter, compareAgents, formatWorkspacePath } from "../model/tree.ts";
import { draftKey, keyType } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { SidebarFilter } from "../shell/TreeRow.tsx";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { agentKey, wsAndRest } from "../workbench/keys.ts";
import { useAgentLabel } from "../workbench/labels.ts";
import { ChangesPanel } from "../workbench/lazy-surfaces.ts";
import { findWorktreeFamily } from "../workbench/model/file-navigation.ts";
import { FilesPanel } from "../workbench/Right.tsx";
import { attachRefToPetComposer } from "./pet-composer-refs.ts";
import {
  buildPetWorkspacesModel,
  type EffectivePetWorkspaceAccess,
  type PetAccessGroup,
  type PetWorkspaceEntry,
  type ResolvedPetWorkspaceAccess,
} from "./pet-workspaces-model.ts";
import { rawPetId, usePetActions, useSelectedPetConfig } from "./use-pet.ts";

const WS_DETAIL_TABS = ["agents", "files", "changes"] as const;
type WsDetailTab = (typeof WS_DETAIL_TABS)[number];

const REVEAL_REVALIDATE_DELAY_MS = 180;

function accessBadgeTone(effective: EffectivePetWorkspaceAccess): "rw" | "ro" | "none" {
  if (effective === "workspace") return "rw";
  if (effective === "read-only") return "ro";
  return "none";
}

function accessLabelKey(effective: EffectivePetWorkspaceAccess) {
  if (effective === "workspace") return "pet.ws.access.rw" as const;
  if (effective === "read-only") return "pet.ws.access.ro" as const;
  return "pet.ws.access.none" as const;
}

function groupTitleKey(tier: EffectivePetWorkspaceAccess) {
  if (tier === "workspace") return "pet.ws.group.rw" as const;
  if (tier === "read-only") return "pet.ws.group.ro" as const;
  return "pet.ws.group.none" as const;
}

function policyShortLabelKey(policy: PetDefaultWorkspacePolicy) {
  if (policy === "all_workspaces") return "pet.ws.access.rw" as const;
  if (policy === "readonly_all") return "pet.ws.access.ro" as const;
  return "pet.ws.access.none" as const;
}

export interface PetWorkspacesPaneProps {
  pet: PetSummary;
  activeKey?: string | null | undefined;
  overlay: boolean;
  visible: boolean;
}

export const PetWorkspacesPane = memo(function PetWorkspacesPane({
  pet,
  activeKey,
  overlay,
  visible,
}: PetWorkspacesPaneProps) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const agentLabel = useAgentLabel();
  const { config, hostDefaults, refresh: refreshConfig } = useSelectedPetConfig(pet.petId);
  const { grantWorkspace, setView } = usePetActions();

  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const agents = useHostTree((s) => s.agents);
  const changesByWorkspace = useHostTree((s) => s.changesByWorkspace);
  const sidebarOrder = useUi((s) => s.prefs.sidebarOrder);

  const [selectedWsId, setSelectedWsId] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<WsDetailTab>("agents");
  const [query, setQuery] = useState("");
  const [grantBusyWsId, setGrantBusyWsId] = useState<string | null>(null);

  const prevPetIdRef = useRef(pet.petId);
  // Reset drill-in selection when switching Pets
  useEffect(() => {
    if (prevPetIdRef.current === pet.petId) return;
    prevPetIdRef.current = pet.petId;
    setSelectedWsId(null);
    setSubTab("agents");
    setQuery("");
  }, [pet.petId]);

  const model = useMemo(
    () =>
      buildPetWorkspacesModel({
        petHostId: pet.hostId,
        projects,
        workspaces,
        agents,
        changesByWorkspace,
        grants: config?.workspaceGrants ?? null,
        hostDefaults,
        projectOrder: sidebarOrder.projects,
        workspaceOrder: sidebarOrder.workspaces,
        query,
      }),
    [
      agents,
      changesByWorkspace,
      config?.workspaceGrants,
      hostDefaults,
      pet.hostId,
      projects,
      query,
      sidebarOrder.projects,
      sidebarOrder.workspaces,
      workspaces,
    ],
  );

  const selectedEntry = useMemo<PetWorkspaceEntry | null>(() => {
    if (!selectedWsId) return null;
    for (const grp of model.groups) {
      for (const bucket of grp.projects) {
        const hit = bucket.workspaces.find((w) => w.ws.id === selectedWsId);
        if (hit) return hit;
      }
    }
    // Fallback if filtered out by query while drilled in
    const directWs = workspaces.find((w) => w.id === selectedWsId && !w.archived);
    if (!directWs) return null;
    const full = buildPetWorkspacesModel({
      petHostId: pet.hostId,
      projects,
      workspaces,
      agents,
      changesByWorkspace,
      grants: config?.workspaceGrants ?? null,
      hostDefaults,
    });
    for (const grp of full.groups) {
      for (const bucket of grp.projects) {
        const hit = bucket.workspaces.find((w) => w.ws.id === selectedWsId);
        if (hit) return hit;
      }
    }
    return null;
  }, [
    agents,
    changesByWorkspace,
    config?.workspaceGrants,
    hostDefaults,
    model.groups,
    pet.hostId,
    projects,
    selectedWsId,
    workspaces,
  ]);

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

  const handleGrantWorkspace = useCallback(
    async (ws: Workspace, access: PetWorkspaceAccess | null) => {
      if (grantBusyWsId) return;
      setGrantBusyWsId(ws.id);
      try {
        const res = await grantWorkspace(
          rawPetId(pet.petId),
          { scopeKind: "workspace", scopeId: ws.id, access },
          { hostId: pet.hostId },
        );
        if (res.error) {
          api.overlays.toast(res.error, { kind: "err" });
        } else {
          triggerHaptic(api.platform, api.ui, "selection");
          api.overlays.toast(t("pet.ws.grantUpdated"), { kind: "ok" });
          await refreshConfig();
        }
      } catch (err) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        setGrantBusyWsId(null);
      }
    },
    [api.overlays, api.platform, api.ui, grantBusyWsId, grantWorkspace, pet.hostId, pet.petId, refreshConfig, t],
  );

  const buildAccessMenuItems = useCallback(
    (ws: Workspace, access: ResolvedPetWorkspaceAccess): MenuItem[] => [
      {
        label: t("pet.ws.access.rw"),
        icon: "shield",
        checked: access.workspaceGrant === "workspace",
        run: () => void handleGrantWorkspace(ws, "workspace"),
      },
      {
        label: t("pet.ws.access.ro"),
        icon: "read",
        checked: access.workspaceGrant === "read-only",
        run: () => void handleGrantWorkspace(ws, "read-only"),
      },
      { sep: true },
      {
        label: t("pet.ws.access.inherit", { policy: t(policyShortLabelKey(model.defaultPolicy)) }),
        icon: "reset",
        checked: access.workspaceGrant === null,
        run: () => void handleGrantWorkspace(ws, null),
      },
    ],
    [handleGrantWorkspace, model.defaultPolicy, t],
  );

  const openAccessMenu = useCallback(
    (anchor: HTMLElement, ws: Workspace, access: ResolvedPetWorkspaceAccess) => {
      api.overlays.menu(anchor, buildAccessMenuItems(ws, access), { align: "end" });
    },
    [api.overlays, buildAccessMenuItems],
  );

  const mentionWorkspace = useCallback(
    (ws: Workspace) => {
      triggerHaptic(api.platform, api.ui, "selection");
      const label = ws.branch ? `${ws.name} (${ws.branch})` : ws.name;
      attachRefToPetComposer(api, pet.petId, {
        ref: { kind: "file", workspaceId: ws.id, path: "" },
        label,
        sub: formatWorkspacePath(ws.path) || ws.path,
        icon: ws.worktree ? "branch" : "folder",
        workspaceId: ws.id,
      });
      if (overlay) api.setRight(false);
    },
    [api, overlay, pet.petId],
  );

  const mentionAgent = useCallback(
    (agent: Agent, ws: Workspace, withSummaryPrompt = true) => {
      triggerHaptic(api.platform, api.ui, "selection");
      attachRefToPetComposer(api, pet.petId, {
        ref: {
          kind: "agent",
          hostId: ws.hostId || pet.hostId,
          agentId: unscopeIdentifier(agent.id),
          workspaceId: ws.id,
          title: agent.title,
        },
        label: agent.title,
        sub: ws.branch ? `${ws.name} (${ws.branch})` : ws.name,
        icon: "agent",
        workspaceId: ws.id,
        ...(withSummaryPrompt ? { promptText: t("pet.ws.summaryPrompt", { agent: agent.title }) } : {}),
      });
      if (overlay) api.setRight(false);
    },
    [api, overlay, pet.hostId, pet.petId, t],
  );

  const openAgentInPetStage = useCallback(
    (agent: Agent) => {
      triggerHaptic(api.platform, api.ui, "selection");
      api.openTab(agentKey(agent.id), { dest: "pet", beside: true });
      if (overlay) api.setRight(false);
    },
    [api, overlay],
  );

  const openWorkspaceInWorkbench = useCallback(
    (ws: Workspace) => {
      const targetAgent = agents.find((a) => a.workspaceId === ws.id && !a.archived && !a.parentId);
      if (targetAgent) {
        api.openTab(agentKey(targetAgent.id), { dest: "workbench" });
      } else {
        api.setWs(ws.id);
        api.go("workbench");
      }
      if (overlay) api.setRight(false);
    },
    [agents, api, overlay],
  );

  const openNewAgentInPetStage = useCallback(
    (ws: Workspace) => {
      triggerHaptic(api.platform, api.ui, "selection");
      api.openTab(draftKey(ws.id), { dest: "pet", beside: true });
      if (overlay) api.setRight(false);
    },
    [api, overlay],
  );

  const openWorkspaceMenu = useCallback(
    (anchor: HTMLElement, entry: PetWorkspaceEntry, point?: { x: number; y: number }) => {
      const { ws, access } = entry;
      const items: MenuItem[] = [
        {
          label: t("pet.ws.mention"),
          icon: "comment",
          disabled: pet.status === "archived",
          run: () => mentionWorkspace(ws),
        },
        ...foldSubmenu(t("pet.ws.access.set"), "shield", buildAccessMenuItems(ws, access)),
        { sep: true },
        {
          label: t("pet.ws.newAgent"),
          icon: "edit",
          disabled: Boolean(ws.unavailable),
          run: () => openNewAgentInPetStage(ws),
        },
        ...(ws.git && !ws.unavailable
          ? [
              {
                label: t("pet.ws.newWorktree"),
                icon: "branch" as const,
                run: () => void import("../workbench/WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, ws)),
              },
            ]
          : []),
        { sep: true },
        {
          label: t("pet.ws.openInWorkbench"),
          icon: "panels",
          run: () => openWorkspaceInWorkbench(ws),
        },
        {
          label: t("file.copyPath"),
          icon: "copy",
          run: () =>
            void writeClipboardText(ws.path).then((ok) => {
              api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
            }),
        },
      ];
      api.overlays.menu(anchor, items, point ? { point } : { align: "end" });
    },
    [api, buildAccessMenuItems, mentionWorkspace, openNewAgentInPetStage, openWorkspaceInWorkbench, pet.status, t],
  );

  // ── Level 2: Drilled-In Workspace Detail ──────────────────────────────────
  if (selectedEntry && selectedWs) {
    const ws = selectedWs;
    const access = selectedEntry.access;
    const tone = accessBadgeTone(access.effective);
    const wtFamily = findWorktreeFamily(ws, workspaces);
    const wsAgents = agents
      .filter((a) => a.workspaceId === ws.id && !a.archived && !a.parentId)
      .sort((a, b) => compareAgents(a, b, "attention"));
    const activeWsFilePath =
      activeKey && keyType(activeKey) === "file" && wsAndRest(activeKey).ws === ws.id
        ? wsAndRest(activeKey).rest
        : null;
    const changedCount = selectedEntry.changedFilesCount;

    const sendWsFileToPet = (entry: FileEntry) => {
      const name = entry.path.split("/").pop() || entry.path;
      attachRefToPetComposer(api, pet.petId, {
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
      attachRefToPetComposer(api, pet.petId, {
        ref: { kind: "diff", workspaceId: ws.id },
        label: t("pet.ref.diff", { name: ws.name }),
        sub: ws.branch ?? undefined,
        icon: "compare",
        workspaceId: ws.id,
        promptText: t("pet.ws.reviewPrompt", { workspace: wsLabel }),
      });
      if (overlay) api.setRight(false);
    };

    return (
      <div className="pet-page pet-ws-drill">
        <div className="pet-page-bar pet-ws-drill-bar">
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("pet.panel.back")}
            data-tip={t("pet.panel.back")}
            onClick={() => setSelectedWsId(null)}
          >
            <Icon name="left" cls="sm" />
          </button>
          <div className="pet-ws-drill-id">
            <b className="ell" title={ws.name}>
              {ws.name}
            </b>
            {ws.branch ? (
              wtFamily.length > 1 ? (
                <button
                  type="button"
                  className="pet-ws-branch-btn"
                  data-tip={t("pet.ws.switchWorktree")}
                  aria-haspopup="menu"
                  onClick={(e) => {
                    const items: MenuItem[] = wtFamily.map((sib) => ({
                      label: sib.branch || sib.name,
                      sub: formatWorkspacePath(sib.path) || sib.path,
                      mark: <WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />,
                      checked: sib.id === ws.id,
                      run: () => setSelectedWsId(sib.id),
                    }));
                    api.overlays.menu(e.currentTarget, items, { align: "start" });
                  }}
                >
                  <Icon name="branch" cls="xs" />
                  <span className="ell">{ws.branch}</span>
                  <Icon name="down" cls="xs" />
                </button>
              ) : (
                <span className="pet-ws-branch-pill">
                  <Icon name="branch" cls="xs" />
                  <span className="ell">{ws.branch}</span>
                </span>
              )
            ) : null}
          </div>
          <div className="pet-ws-drill-acts">
            <button
              type="button"
              className={`pet-ws-access-pill is-${tone}`}
              disabled={grantBusyWsId === ws.id}
              aria-haspopup="menu"
              data-tip={t("pet.ws.access.set")}
              onClick={(e) => openAccessMenu(e.currentTarget, ws, access)}
            >
              <span>{t(accessLabelKey(access.effective))}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("pet.ws.mention")}
              data-tip={t("pet.ws.mention")}
              disabled={pet.status === "archived"}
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

        {access.effective === "none" ? (
          <div className="pet-ws-ungranted-banner" role="status">
            <p>{t("pet.ws.ungrantedBanner", { name: pet.name })}</p>
            <div className="pet-ws-ungranted-acts">
              <button
                type="button"
                className="btn xs"
                disabled={grantBusyWsId === ws.id}
                onClick={() => void handleGrantWorkspace(ws, "read-only")}
              >
                {t("pet.ws.ungrantedGrantRo")}
              </button>
              <button
                type="button"
                className="btn xs primary"
                disabled={grantBusyWsId === ws.id}
                onClick={() => void handleGrantWorkspace(ws, "workspace")}
              >
                {t("pet.ws.ungrantedGrantRw")}
              </button>
            </div>
          </div>
        ) : null}

        <PetWsDetailSubtabs
          subTab={subTab}
          visible={visible}
          agentsCount={wsAgents.length}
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
              className: "pet-activity pet-ws-agents-pane",
              render: () => (
                <div className="pet-activity-body">
                  {wsAgents.length === 0 ? (
                    <EmptyState surface="rail" scene="agent-tree" title={t("pet.ws.noAgents")} />
                  ) : (
                    <div className="pet-ws-agent-list">
                      {wsAgents.map((rawAgent) => {
                        const ag = agentForList(rawAgent);
                        const isNeeds = agentStatusFilter(rawAgent) === "needs";
                        const isActiveTab = activeKey === agentKey(rawAgent.id);
                        return (
                          <div
                            key={rawAgent.id}
                            className={`pet-ws-agent-row${isActiveTab ? " is-active" : ""}${isNeeds ? " is-needs" : ""}`}
                          >
                            <button
                              type="button"
                              className="pet-ws-agent-main"
                              onClick={() => openAgentInPetStage(rawAgent)}
                              title={`${rawAgent.title} · ${agentLabel.state(ag)}`}
                            >
                              <span className="pet-ws-agent-mark" aria-hidden="true">
                                <AgentMark agent={ag} label={agentLabel.mark(ag)} stateLabel={agentLabel.state(ag)} />
                              </span>
                              <span className="pet-ws-agent-copy">
                                <span className="pet-ws-agent-title ell">{rawAgent.title}</span>
                                <span className="pet-ws-agent-sub ell">{agentLabel.state(ag)}</span>
                              </span>
                            </button>
                            <div className="pet-ws-agent-acts">
                              <button
                                type="button"
                                className="ibtn sm"
                                aria-label={t("pet.ws.askSummary", { name: pet.name })}
                                data-tip={t("pet.ws.askSummary", { name: pet.name })}
                                disabled={pet.status === "archived"}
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
                                  api.overlays.menu(
                                    e.currentTarget,
                                    [
                                      {
                                        label: t("pet.ws.openSplit"),
                                        icon: "splitR",
                                        run: () => openAgentInPetStage(rawAgent),
                                      },
                                      {
                                        label: t("pet.ws.askSummary", { name: pet.name }),
                                        icon: "comment",
                                        disabled: pet.status === "archived",
                                        run: () => mentionAgent(rawAgent, ws, true),
                                      },
                                      { sep: true },
                                      {
                                        label: t("pet.ws.openInWorkbench"),
                                        icon: "panels",
                                        run: () => api.openTab(agentKey(rawAgent.id), { dest: "workbench" }),
                                      },
                                    ],
                                    { align: "end" },
                                  );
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

                  <div className="pet-ws-drill-footer">
                    <button
                      type="button"
                      className={wsAgents.length === 0 ? "btn xs primary" : "btn xs"}
                      disabled={Boolean(ws.unavailable)}
                      onClick={() => openNewAgentInPetStage(ws)}
                    >
                      <Icon name="edit" cls="xs" />
                      <span>{t("pet.ws.newAgent")}</span>
                    </button>
                    {ws.git && !ws.unavailable ? (
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() =>
                          void import("../workbench/WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, ws))
                        }
                      >
                        <Icon name="branch" cls="xs" />
                        <span>{t("pet.ws.newWorktree")}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ),
            },
            {
              key: "files",
              className: "pet-files-subpane",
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
                  openDest="pet"
                  onSendToChat={sendWsFileToPet}
                />
              ),
            },
            {
              key: "changes",
              className: "pet-files-subpane pet-ws-changes-pane",
              render: (panelVisible) => (
                <>
                  {changedCount > 0 ? (
                    <div className="pet-ws-changes-bar">
                      <span className="pet-ws-changes-summary num">
                        {changedCount === 1 ? t("pet.ws.changeOne") : t("pet.ws.changesCount", { n: changedCount })}
                      </span>
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={pet.status === "archived"}
                        onClick={askReviewChanges}
                      >
                        <Icon name="comment" cls="xs" />
                        <span>{t("pet.ws.reviewChanges", { name: pet.name })}</span>
                      </button>
                    </div>
                  ) : null}
                  <ChangesPanel
                    key={ws.id}
                    workspace={ws}
                    activeKey={activeKey ?? null}
                    overlay={overlay}
                    visible={panelVisible}
                    openDest="pet"
                  />
                </>
              ),
            },
          ]}
        />
      </div>
    );
  }

  // ── Level 1: Territory Overview (Grouped by Authorization Tier) ───────────
  const policyKey = `pet.ws.policy.${model.defaultPolicy}` as const;

  return (
    <div className="pet-activity pet-ws-pane">
      <div className="pet-activity-body">
        <section className="pet-panel-card pet-ws-policy-card" aria-label={t("pet.panel.workspaces")}>
          <div className="pet-ws-policy-head">
            <span className="pet-ws-policy-ic" aria-hidden="true">
              <Icon name="branch" cls="sm" />
            </span>
            <div className="pet-ws-policy-copy">
              <b className="ell">{t("pet.ws.policyTitle", { name: pet.name })}</b>
              <span className="pet-ws-policy-sub ell">{t(policyKey)}</span>
            </div>
            <div className="pet-ws-policy-acts">
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("pet.ws.addWorkspace")}
                data-tip={t("pet.ws.addWorkspace")}
                onClick={() => api.actions.addWorkspace()}
              >
                <Icon name="plus" cls="xs" />
              </button>
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("pet.view.settings")}
                data-tip={t("pet.view.settings")}
                onClick={() => setView("settings", { petId: pet.petId })}
              >
                <Icon name="sliders" cls="xs" />
              </button>
            </div>
          </div>
        </section>

        {model.totalWorkspaces >= 4 || query ? (
          <SidebarFilter label={t("pet.ws.filterPlaceholder")} value={query} onChange={setQuery} />
        ) : null}

        {model.attentionAgents.length > 0 && !query.trim() ? (
          <section className="pet-panel-card is-attention" aria-label={t("pet.ws.needsAttention")}>
            <div className="pet-panel-card-head">
              <span className="pet-panel-card-title">
                <span className="pet-panel-dot is-attention" aria-hidden="true" />
                <span>{t("pet.ws.needsAttention")}</span>
              </span>
              <span className="pet-sec-count num">{model.attentionAgents.length}</span>
            </div>
            <div className="pet-sec-body">
              {model.attentionAgents.slice(0, 4).map(({ agent: rawAgent, workspace: ws }) => {
                const ag = agentForList(rawAgent);
                return (
                  <div key={rawAgent.id} className="pet-ws-agent-row is-needs">
                    <button
                      type="button"
                      className="pet-ws-agent-main"
                      onClick={() => openAgentInPetStage(rawAgent)}
                      title={`${rawAgent.title} · ${ws.name}`}
                    >
                      <span className="pet-ws-agent-mark" aria-hidden="true">
                        <AgentMark agent={ag} label={agentLabel.mark(ag)} stateLabel={agentLabel.state(ag)} />
                      </span>
                      <span className="pet-ws-agent-copy">
                        <span className="pet-ws-agent-title ell">{rawAgent.title}</span>
                        <span className="pet-ws-agent-sub ell">
                          {ws.branch ? `${ws.name} · ${ws.branch}` : ws.name}
                        </span>
                      </span>
                    </button>
                    <div className="pet-ws-agent-acts">
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("pet.ws.askSummary", { name: pet.name })}
                        data-tip={t("pet.ws.askSummary", { name: pet.name })}
                        disabled={pet.status === "archived"}
                        onClick={(e) => {
                          e.stopPropagation();
                          mentionAgent(rawAgent, ws, true);
                        }}
                      >
                        <Icon name="comment" cls="xs" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {model.totalWorkspaces === 0 ? (
          <EmptyState
            surface="rail"
            scene="files"
            title={t("pet.ws.emptyTitle")}
            body={t("pet.ws.emptyBody", { name: pet.name })}
            actions={
              <button type="button" className="btn sm primary" onClick={() => api.actions.addWorkspace()}>
                <Icon name="folder" cls="xs" />
                <span>{t("pet.ws.addWorkspace")}</span>
              </button>
            }
          />
        ) : model.groups.length === 0 ? (
          <div className="pet-ws-no-match">
            <p className="pet-quiet-note">{t("pet.ws.noFilterMatches")}</p>
            <button type="button" className="btn xs ghost" onClick={() => setQuery("")}>
              {t("wb.clearFilter")}
            </button>
          </div>
        ) : (
          model.groups.map((group) => (
            <PetAccessGroupCard
              key={group.tier}
              group={group}
              defaultOpen={Boolean(query.trim()) || group.tier !== "none" || model.authorizedCount === 0}
              allWorkspaces={workspaces}
              grantBusyWsId={grantBusyWsId}
              petArchived={pet.status === "archived"}
              onSelectWs={(wsId) => {
                setSelectedWsId(wsId);
                setSubTab("agents");
              }}
              onOpenAccessMenu={openAccessMenu}
              onMentionWs={mentionWorkspace}
              onOpenWsMenu={openWorkspaceMenu}
            />
          ))
        )}
      </div>
    </div>
  );
});

function PetAccessGroupCard({
  group,
  defaultOpen,
  allWorkspaces,
  grantBusyWsId,
  petArchived,
  onSelectWs,
  onOpenAccessMenu,
  onMentionWs,
  onOpenWsMenu,
}: {
  group: PetAccessGroup;
  defaultOpen: boolean;
  allWorkspaces: readonly Workspace[];
  grantBusyWsId: string | null;
  petArchived: boolean;
  onSelectWs: (wsId: string) => void;
  onOpenAccessMenu: (anchor: HTMLElement, ws: Workspace, access: ResolvedPetWorkspaceAccess) => void;
  onMentionWs: (ws: Workspace) => void;
  onOpenWsMenu: (anchor: HTMLElement, entry: PetWorkspaceEntry, point?: { x: number; y: number }) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const tone = accessBadgeTone(group.tier);

  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);

  return (
    <section className={`pet-panel-card pet-ws-group is-${tone}`} aria-label={t(groupTitleKey(group.tier))}>
      <button type="button" className="pet-ws-group-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={`pet-ws-group-dot is-${tone}`} aria-hidden="true" />
        <span className="pet-ws-group-title">{t(groupTitleKey(group.tier))}</span>
        <span className="pet-sec-count num">{group.workspaceCount}</span>
        {!open && group.attentionCount > 0 ? (
          <span className="pet-ws-sig is-att" aria-hidden="true" />
        ) : !open && group.runningCount > 0 ? (
          <span className="pet-ws-sig is-run" aria-hidden="true" />
        ) : null}
        <span className="pet-sec-chev" data-open={open ? "true" : undefined} aria-hidden="true">
          <Icon name="chev" cls="xs" />
        </span>
      </button>

      <SidebarCollapse open={open}>
        <div className="pet-ws-group-body">
          {group.projects.map(({ project, workspaces }) => (
            <div key={project.id} className="pet-ws-proj">
              <div className="pet-ws-proj-head">
                <ProjectAvatar project={project} workspaces={allWorkspaces} size="xs" />
                <span className="pet-ws-proj-name ell">{project.name}</span>
              </div>
              <div className="pet-ws-list">
                {workspaces.map((entry) => {
                  const { ws, access } = entry;
                  const wsTone = accessBadgeTone(access.effective);
                  const hasParentInGroup =
                    entry.isFamilyChild &&
                    workspaces.some(
                      (other) =>
                        other.ws.id !== ws.id &&
                        (other.ws.id === ws.originWorkspaceId ||
                          (!other.isFamilyChild &&
                            Boolean(ws.git?.repoKey) &&
                            other.ws.git?.repoKey === ws.git?.repoKey)),
                    );
                  const metaParts: string[] = [];
                  if (entry.agentCount > 0) {
                    metaParts.push(
                      entry.agentCount === 1 ? t("pet.ws.agentOne") : t("pet.ws.agentsCount", { n: entry.agentCount }),
                    );
                  }
                  if (entry.changedFilesCount > 0) {
                    metaParts.push(
                      entry.changedFilesCount === 1
                        ? t("pet.ws.changeOne")
                        : t("pet.ws.changesCount", { n: entry.changedFilesCount }),
                    );
                  }
                  const showBranch = Boolean(ws.branch && ws.branch !== ws.name);
                  const hasSubRow = showBranch || metaParts.length > 0;
                  return (
                    <div
                      key={ws.id}
                      className={`pet-ws-row${hasParentInGroup ? " is-child" : ""}${ws.unavailable ? " is-unav" : ""}`}
                    >
                      <button
                        type="button"
                        className="pet-ws-row-main"
                        onClick={() => onSelectWs(ws.id)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          onOpenWsMenu(e.currentTarget, entry, { x: e.clientX, y: e.clientY });
                        }}
                        title={ws.path}
                      >
                        <span className="pet-ws-row-ic" aria-hidden="true">
                          {entry.isFamilyChild ? (
                            <Icon name="branch" cls="xs" />
                          ) : (
                            <WorkspaceAvatar workspace={ws} size="xs" />
                          )}
                        </span>
                        <span className="pet-ws-row-copy">
                          <span className="pet-ws-row-top">
                            <span className="pet-ws-row-name ell">{ws.name}</span>
                          </span>
                          {hasSubRow ? (
                            <span className="pet-ws-row-meta">
                              {showBranch ? <span className="pet-ws-row-branch ell">{ws.branch}</span> : null}
                              {entry.attentionCount > 0 ? (
                                <span className="pet-ws-sig is-att" aria-hidden="true" />
                              ) : entry.runningCount > 0 ? (
                                <span className="pet-ws-sig is-run" aria-hidden="true" />
                              ) : null}
                              {metaParts.length > 0 ? <span className="ell">{metaParts.join(" · ")}</span> : null}
                            </span>
                          ) : null}
                        </span>
                      </button>

                      <div className="pet-ws-row-acts">
                        <button
                          type="button"
                          className={`pet-ws-access-pill is-${wsTone}`}
                          disabled={grantBusyWsId === ws.id}
                          aria-haspopup="menu"
                          data-tip={t("pet.ws.access.set")}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenAccessMenu(e.currentTarget, ws, access);
                          }}
                        >
                          <span>{t(accessLabelKey(access.effective))}</span>
                        </button>
                        <button
                          type="button"
                          className="ibtn sm pet-ws-mention-btn"
                          aria-label={t("pet.ws.mention")}
                          data-tip={t("pet.ws.mention")}
                          disabled={petArchived}
                          onClick={(e) => {
                            e.stopPropagation();
                            onMentionWs(ws);
                          }}
                        >
                          <Icon name="comment" cls="xs" />
                        </button>
                        <button
                          type="button"
                          className="ibtn sm pet-ws-more-btn"
                          aria-label={t("common.more")}
                          aria-haspopup="menu"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenWsMenu(e.currentTarget, entry);
                          }}
                        >
                          <Icon name="more" cls="xs" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </SidebarCollapse>
    </section>
  );
}

function PetWsDetailSubtabs({
  subTab,
  visible,
  agentsCount,
  changesCount,
  onChange,
}: {
  subTab: WsDetailTab;
  visible: boolean;
  agentsCount: number;
  changesCount: number;
  onChange: (next: WsDetailTab) => void;
}) {
  const t = useT();
  const thumb = useSlidingThumb<HTMLFieldSetElement>(subTab, {
    active: visible,
    measureDeps: `${agentsCount}:${changesCount}`,
  });

  return (
    <div className="pet-panel-subtabs">
      <fieldset
        ref={thumb.trackRef}
        className="seg pet-panel-subtabs-seg pet-ws-subtabs-seg"
        aria-label={t("pet.panel.workspaces")}
      >
        <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        <button
          ref={thumb.setItemRef("agents")}
          type="button"
          aria-pressed={subTab === "agents"}
          onClick={() => onChange("agents")}
        >
          <Icon name="agent" cls="xs" />
          <span>{t("pet.ws.tab.agents")}</span>
          {agentsCount > 0 ? <span className="pet-seg-count num">{agentsCount}</span> : null}
        </button>
        <button
          ref={thumb.setItemRef("files")}
          type="button"
          aria-pressed={subTab === "files"}
          onClick={() => onChange("files")}
        >
          <Icon name="folder" cls="xs" />
          <span>{t("pet.ws.tab.files")}</span>
        </button>
        <button
          ref={thumb.setItemRef("changes")}
          type="button"
          aria-pressed={subTab === "changes"}
          onClick={() => onChange("changes")}
        >
          <Icon name="commit" cls="xs" />
          <span>{t("pet.ws.tab.changes")}</span>
          {changesCount > 0 ? <span className="pet-seg-count num">{changesCount}</span> : null}
        </button>
      </fieldset>
    </div>
  );
}
