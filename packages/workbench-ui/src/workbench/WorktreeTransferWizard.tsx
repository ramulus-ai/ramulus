// Guided `.dlg.wiz` wizards for Worktree Transfer (`worktree.transfer`) and manual Agent Delegation (`agent.delegate`).
import "./creation-dialogs.css";
import type { Agent, Workspace } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { agentKey } from "./keys.ts";
import { findWorktreeFamily } from "./model/file-navigation.ts";

function slugifySuggestion(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean ? `feat/${clean}` : `feat/wt-${Date.now().toString(36).slice(-4)}`;
}

function WorktreeTransferModal({
  sourceAgent,
  initialCarry,
  fromPaneId,
  close,
}: {
  sourceAgent: Agent;
  initialCarry?: "none" | "copy" | "move" | undefined;
  fromPaneId?: string | undefined;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const changesByWs = useHostTree((s) => s.changesByWorkspace);

  const sourceWs = workspaces.find((w) => w.id === sourceAgent.workspaceId) ?? null;
  const family = useMemo(
    () => (sourceWs ? findWorktreeFamily(sourceWs, workspaces).filter((w) => !w.archived && !w.unavailable) : []),
    [sourceWs, workspaces],
  );
  const existingSiblings = useMemo(
    () => family.filter((w) => w.id !== sourceAgent.workspaceId),
    [family, sourceAgent.workspaceId],
  );

  const dirtyCount = changesByWs[sourceAgent.workspaceId]?.data?.files.length ?? 0;

  const [targetKind, setTargetKind] = useState<"new" | "existing">("new");
  const [targetWsId, setTargetWsId] = useState<string>(existingSiblings[0]?.id ?? "");
  const [branch, setBranch] = useState<string>(() => slugifySuggestion(sourceAgent.title));
  const [baseRef, setBaseRef] = useState<string>(sourceWs?.branch ?? "");
  const carryTouchedRef = useRef(Boolean(initialCarry));
  const [carryChanges, setCarryChanges] = useState<"none" | "copy" | "move">(
    initialCarry ?? (dirtyCount > 0 ? "move" : "none"),
  );

  // Ensure working-tree dirty state is loaded even when the right-hand Changes tab has not been opened.
  useEffect(() => {
    api.host.loadWorkspaceChanges?.(sourceAgent.workspaceId, { force: true, silent: true });
  }, [api.host, sourceAgent.workspaceId]);

  useEffect(() => {
    if (!carryTouchedRef.current && dirtyCount > 0) {
      setCarryChanges("move");
    }
  }, [dirtyCount]);
  const [forkMode, setForkMode] = useState<"auto" | "context_carry">("auto");
  const [initialPrompt, setInitialPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit =
    !busy && (targetKind === "new" ? Boolean(sourceWs?.git && branch.trim().length > 0) : Boolean(targetWsId));

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const res = await runCommand(api.host, "worktree.transfer", {
      sourceAgentId: sourceAgent.id,
      targetWorkspaceId: targetKind === "existing" ? targetWsId : null,
      createWorktree:
        targetKind === "new"
          ? {
              sourceWorkspaceId: sourceAgent.workspaceId,
              branch: branch.trim(),
              createBranch: true,
              baseRef: baseRef.trim() || null,
              carryChanges,
              includeUntracked: true,
              runBootstrap: true,
            }
          : null,
      mode: forkMode,
      ...(initialPrompt.trim() ? { initialPrompt: initialPrompt.trim() } : {}),
    });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    const newAgentId = res.receipt?.result?.agentId;
    const outBranch = res.receipt?.result?.branch ?? (targetKind === "new" ? branch.trim() : "");
    const warn = res.receipt?.result?.sourceCleanupWarning;
    api.overlays.toast(
      warn
        ? `${t("wt.transfer.doneToast", { branch: outBranch || "Worktree" })} · ${warn}`
        : t("wt.transfer.doneToast", { branch: outBranch || "Worktree" }),
      { kind: warn ? "info" : "ok" },
    );
    close();
    if (newAgentId) {
      api.openTab(agentKey(newAgentId), {
        dest: "workbench",
        beside: fromPaneId ? { paneId: fromPaneId } : true,
      });
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <WizardHead title={t("wt.transfer.title")} sub={t("wt.transfer.sub")} />

      <WizardStep stepKey="transfer">
        {existingSiblings.length > 0 ? (
          <WizardOptionGroup label={t("orch.delegateWiz.target")} layout="grid">
            <WizardOptionCard
              icon="branch"
              title={t("wt.transfer.modeNew")}
              description={t("wt.transfer.modeNewDesc", { source: sourceWs?.branch || sourceWs?.name || "HEAD" })}
              selected={targetKind === "new"}
              onSelect={() => setTargetKind("new")}
            />
            <WizardOptionCard
              icon="folder"
              title={t("wt.transfer.modeExisting")}
              description={t("wt.transfer.modeExistingDesc", { n: existingSiblings.length })}
              selected={targetKind === "existing"}
              onSelect={() => setTargetKind("existing")}
            />
          </WizardOptionGroup>
        ) : null}

        {targetKind === "new" ? (
          <>
            <div className="wiz-field-grid">
              <label className="wiz-field">
                <span className="wiz-field-lbl">{t("wt.transfer.branch")}</span>
                <input
                  type="text"
                  className="input mono"
                  value={branch}
                  placeholder={t("wt.transfer.branchPlaceholder")}
                  onChange={(e) => setBranch(e.currentTarget.value)}
                />
              </label>
              <label className="wiz-field">
                <span className="wiz-field-lbl">{t("wt.transfer.baseRef")}</span>
                <input
                  type="text"
                  className="input mono"
                  value={baseRef}
                  placeholder={sourceWs?.branch || "HEAD"}
                  onChange={(e) => setBaseRef(e.currentTarget.value)}
                />
              </label>
            </div>

            {dirtyCount > 0 ? (
              <WizardOptionGroup label={t("wt.transfer.carry", { n: dirtyCount })} layout="grid">
                <WizardOptionCard
                  icon="check"
                  title={t("wt.transfer.carryClean")}
                  description={t("wt.transfer.carryCleanDesc")}
                  selected={carryChanges === "none"}
                  onSelect={() => {
                    carryTouchedRef.current = true;
                    setCarryChanges("none");
                  }}
                />
                <WizardOptionCard
                  icon="copy"
                  title={t("wt.transfer.carryCopy")}
                  description={t("wt.transfer.carryCopyDesc")}
                  selected={carryChanges === "copy"}
                  onSelect={() => {
                    carryTouchedRef.current = true;
                    setCarryChanges("copy");
                  }}
                />
                <WizardOptionCard
                  icon="fwd"
                  title={t("wt.transfer.carryMove")}
                  description={t("wt.transfer.carryMoveDesc")}
                  selected={carryChanges === "move"}
                  onSelect={() => {
                    carryTouchedRef.current = true;
                    setCarryChanges("move");
                  }}
                />
              </WizardOptionGroup>
            ) : null}
          </>
        ) : (
          <WizardOptionGroup label={t("wt.transfer.modeExisting")} layout="grid">
            {existingSiblings.map((sib) => (
              <WizardOptionCard
                key={sib.id}
                leading={<WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />}
                title={sib.branch || sib.name}
                description={sib.name !== sib.branch ? sib.name : undefined}
                selected={targetWsId === sib.id}
                onSelect={() => setTargetWsId(sib.id)}
              />
            ))}
          </WizardOptionGroup>
        )}

        <WizardOptionGroup label={t("wt.transfer.context")} layout="grid">
          <WizardOptionCard
            icon="sparkles"
            title={t("wt.transfer.modeAuto")}
            description={t("wt.transfer.modeAutoDesc")}
            selected={forkMode === "auto"}
            onSelect={() => setForkMode("auto")}
          />
          <WizardOptionCard
            icon="context"
            title={t("wt.transfer.modeCarry")}
            description={t("wt.transfer.modeCarryDesc")}
            selected={forkMode === "context_carry"}
            onSelect={() => setForkMode("context_carry")}
          />
        </WizardOptionGroup>

        <label className="wiz-field">
          <span className="wiz-field-lbl">{t("wt.transfer.prompt")}</span>
          <textarea
            className="input"
            rows={2}
            value={initialPrompt}
            placeholder={t("wt.transfer.promptPlaceholder")}
            onChange={(e) => setInitialPrompt(e.currentTarget.value)}
          />
        </label>

        {error ? (
          <div className="wiz-err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>

      <WizardFooter
        onCancel={close}
        primaryLabel={busy ? t("wt.transfer.working") : t("wt.transfer.submit")}
        primaryArrow={!busy}
        primaryDisabled={!canSubmit}
      />
    </form>
  );
}

function DelegateAgentModal({
  sourceAgent,
  fromPaneId,
  close,
}: {
  sourceAgent: Agent;
  fromPaneId?: string | undefined;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const library = useHostTree((s) => s.library);
  const host = useHostTree((s) => s.host);
  const basePeers = useHostTree((s) => s.peerHosts);
  const sourceHostKey = api.host.directory?.sourceForWorkspace(sourceAgent.workspaceId)?.key;
  const peers = (sourceHostKey ? api.host.directory?.hostState?.(sourceHostKey)?.peerHosts : undefined) ?? basePeers;

  const sourceWs = workspaces.find((w) => w.id === sourceAgent.workspaceId) ?? null;
  const enabledPeers = useMemo(
    () => (peers ?? []).filter((p) => p.enabled && (!p.paired || p.delegationWorkspaceIds?.length)),
    [peers],
  );
  const localHostId = host?.id ?? sourceWs?.hostId ?? "";
  const [targetHostId, setTargetHostId] = useState<string>(localHostId);
  const [recommending, setRecommending] = useState(false);
  const [recommendationNote, setRecommendationNote] = useState<string | null>(null);
  const isRemoteHostTarget = Boolean(targetHostId && localHostId && targetHostId !== localHostId);

  const candidates = useMemo(() => {
    if (!sourceWs) return [] as Workspace[];
    if (isRemoteHostTarget) {
      const peer = enabledPeers.find((p) => p.hostId === targetHostId);
      const allowedSet = peer?.delegationWorkspaceIds?.length ? new Set(peer.delegationWorkspaceIds) : null;
      return workspaces.filter(
        (w) =>
          !w.archived &&
          !w.unavailable &&
          w.hostId === targetHostId &&
          (!allowedSet || allowedSet.has(w.id.includes("~") ? w.id.slice(w.id.indexOf("~") + 1) : w.id)),
      );
    }
    return workspaces.filter(
      (w) =>
        !w.archived &&
        !w.unavailable &&
        w.hostId === sourceWs.hostId &&
        (w.projectId === sourceWs.projectId || (sourceWs.git?.repoKey && w.git?.repoKey === sourceWs.git.repoKey)),
    );
  }, [enabledPeers, isRemoteHostTarget, sourceWs, targetHostId, workspaces]);

  const profiles = useMemo(() => {
    const out: Array<{ name: string; desc?: string }> = [];
    for (const e of library) {
      if (!e.disabled && e.resource.kind === "profile") {
        out.push({
          name: e.resource.name,
          ...("description" in e.resource && typeof e.resource.description === "string"
            ? { desc: e.resource.description }
            : {}),
        });
      }
    }
    return out;
  }, [library]);

  const [targetWsId, setTargetWsId] = useState(sourceAgent.workspaceId);
  const [createWt, setCreateWt] = useState(false);
  const [branch, setBranch] = useState(() => slugifySuggestion("task"));
  const [profile, setProfile] = useState<string>("");
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [gate, setGate] = useState<"auto" | "human">("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedWs = candidates.find((w) => w.id === targetWsId) ?? candidates[0] ?? sourceWs;
  const effectiveTargetWsId = selectedWs?.id ?? targetWsId;
  const rawTargetWsId =
    isRemoteHostTarget && effectiveTargetWsId.includes("~")
      ? effectiveTargetWsId.slice(effectiveTargetWsId.indexOf("~") + 1)
      : effectiveTargetWsId;
  const canCreateWt = Boolean(selectedWs?.git);
  const canSubmit = !busy && objective.trim().length > 0 && (!createWt || branch.trim().length > 0);

  const autoPickBestHost = async () => {
    if (recommending || !api.host.client.schedulingRecommend) return;
    setRecommending(true);
    setRecommendationNote(null);
    try {
      const rec = await api.host.client.schedulingRecommend({
        executor: sourceAgent.executor,
        workspaceId: sourceAgent.workspaceId,
        allowedPeerHostIds: enabledPeers.map((p) => p.hostId),
      });
      setTargetHostId(rec.hostId);
      const nextWs = workspaces.find((w) => !w.archived && !w.unavailable && w.hostId === rec.hostId);
      if (nextWs) setTargetWsId(nextWs.id);
      setRecommendationNote(
        t("orch.crossHost.recommendedHost", {
          host: rec.hostName,
          reason: rec.reasons.slice(0, 2).join(", ") || "ready",
        }),
      );
    } catch {
      setRecommendationNote(t("orch.crossHost.noRecommendation"));
    } finally {
      setRecommending(false);
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const effectiveTitle = title.trim() || objective.trim().slice(0, 72);
    const res = await runCommand(api.host, "agent.delegate", {
      fromAgentId: sourceAgent.id,
      ...(isRemoteHostTarget ? { targetHostId } : {}),
      targetWorkspaceId: rawTargetWsId,
      ...(createWt && canCreateWt
        ? {
            createWorktree: {
              sourceWorkspaceId: rawTargetWsId,
              branch: branch.trim(),
              createBranch: true,
              baseRef: selectedWs?.branch ?? null,
              carryChanges: "none" as const,
              includeUntracked: true,
              runBootstrap: true,
            },
          }
        : {}),
      title: effectiveTitle,
      profile: profile || null,
      executor: sourceAgent.executor,
      model: sourceAgent.model,
      effort: sourceAgent.effort,
      permissionMode: sourceAgent.permissionMode,
      dependsOn: [],
      gate,
      context: {
        objective: objective.trim(),
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    api.overlays.toast(t("orch.delegateWiz.doneToast", { title: effectiveTitle }), { kind: "ok" });
    close();
    const childId = res.receipt?.result?.agentId;
    if (childId) {
      api.openTab(agentKey(childId), {
        dest: "workbench",
        beside: fromPaneId ? { paneId: fromPaneId } : true,
      });
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <WizardHead title={t("orch.delegateWiz.title")} sub={t("orch.delegateWiz.sub")} />

      <WizardStep stepKey="delegate">
        {enabledPeers.length > 0 ? (
          <div className="field">
            <div className="wiz-field-row">
              <span className="wiz-field-lbl">{t("create.ws.hostLabel")}</span>
              {api.host.client.schedulingRecommend ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={recommending}
                  onClick={() => void autoPickBestHost()}
                >
                  {recommending ? <span className="spin" /> : <Icon name="sparkles" cls="xs" />}
                  <span>{t("orch.crossHost.autoPickHost")}</span>
                </button>
              ) : null}
            </div>
            <WizardOptionGroup label={t("create.ws.hostLabel")} layout="grid">
              <WizardOptionCard
                compact
                icon="monitor"
                title={host?.name || t("host.localService")}
                description={t("create.ws.hostLocal")}
                selected={!isRemoteHostTarget}
                onSelect={() => {
                  setTargetHostId(localHostId);
                  setTargetWsId(sourceAgent.workspaceId);
                }}
              />
              {enabledPeers.map((peer) => {
                const cap = peer.capacity;
                const desc = cap
                  ? cap.slots.hostLimit !== null
                    ? `${t("sb.hostLoadSlots", { active: cap.slots.hostUsed, limit: cap.slots.hostLimit })} · ${cap.platform.os}`
                    : `${t("sb.hostLoad", { active: cap.slots.hostUsed })} · ${cap.platform.os}`
                  : peer.connection === "live"
                    ? t("orch.crossHost.peerOnline")
                    : t("orch.crossHost.peerOffline");
                return (
                  <WizardOptionCard
                    key={peer.hostId}
                    compact
                    icon="server"
                    title={peer.alias || peer.name}
                    description={desc}
                    selected={targetHostId === peer.hostId}
                    onSelect={() => {
                      setTargetHostId(peer.hostId);
                      const firstPeerWs = workspaces.find(
                        (w) => !w.archived && !w.unavailable && w.hostId === peer.hostId,
                      );
                      if (firstPeerWs) setTargetWsId(firstPeerWs.id);
                    }}
                  />
                );
              })}
            </WizardOptionGroup>
            {recommendationNote ? <span className="help">{recommendationNote}</span> : null}
          </div>
        ) : null}

        {candidates.length > 1 ? (
          <div className="wiz-scroll wiz-ws-grid-scroll">
            <WizardOptionGroup label={t("orch.delegateWiz.target")} layout="grid">
              {candidates.slice(0, 8).map((w) => (
                <WizardOptionCard
                  key={w.id}
                  compact
                  leading={<WorkspaceAvatar workspace={w} size="sm" />}
                  title={w.branch || w.name}
                  description={w.id === sourceAgent.workspaceId ? t("draft.wt.current") : w.name}
                  selected={effectiveTargetWsId === w.id}
                  onSelect={() => setTargetWsId(w.id)}
                />
              ))}
            </WizardOptionGroup>
          </div>
        ) : null}

        {canCreateWt ? (
          <WizardToggleList>
            <WizardToggleRow
              icon="branch"
              title={isRemoteHostTarget ? t("orch.crossHost.remoteWorktree") : t("orch.delegateWiz.newWtToggle")}
              description={t("orch.delegateWiz.newWtDesc")}
              checked={createWt}
              onChange={setCreateWt}
            />
          </WizardToggleList>
        ) : null}

        {createWt && canCreateWt ? (
          <label className="wiz-field">
            <span className="wiz-field-lbl">{t("wt.transfer.branch")}</span>
            <input
              type="text"
              className="input mono"
              value={branch}
              placeholder={t("wt.transfer.branchPlaceholder")}
              onChange={(e) => setBranch(e.currentTarget.value)}
            />
          </label>
        ) : null}

        <label className="wiz-field">
          <span className="wiz-field-lbl">{t("orch.delegateWiz.taskTitle")}</span>
          <input
            type="text"
            className="input"
            value={title}
            placeholder={t("orch.delegateWiz.taskTitlePlaceholder")}
            onChange={(e) => setTitle(e.currentTarget.value)}
          />
        </label>

        <label className="wiz-field">
          <span className="wiz-field-lbl">{t("orch.delegateWiz.objective")}</span>
          <textarea
            className="input"
            rows={3}
            value={objective}
            placeholder={t("orch.delegateWiz.objectivePlaceholder")}
            onChange={(e) => setObjective(e.currentTarget.value)}
          />
        </label>

        {profiles.length > 0 ? (
          <WizardOptionGroup label={t("orch.delegateWiz.profile")} layout="grid">
            <WizardOptionCard
              icon="agent"
              title={t("orch.delegateWiz.profileDefault")}
              selected={profile === ""}
              onSelect={() => setProfile("")}
            />
            {profiles.slice(0, 5).map((p) => (
              <WizardOptionCard
                key={p.name}
                icon="sparkles"
                title={p.name}
                description={p.desc}
                selected={profile === p.name}
                onSelect={() => setProfile(p.name)}
              />
            ))}
          </WizardOptionGroup>
        ) : null}

        <WizardOptionGroup label={t("orch.delegateWiz.gate")} layout="grid">
          <WizardOptionCard
            icon="play"
            title={t("orch.delegateWiz.gateAuto")}
            selected={gate === "auto"}
            onSelect={() => setGate("auto")}
          />
          <WizardOptionCard
            icon="shield"
            title={t("orch.delegateWiz.gateHuman")}
            selected={gate === "human"}
            onSelect={() => setGate("human")}
          />
        </WizardOptionGroup>

        {error ? (
          <div className="wiz-err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>

      <WizardFooter
        onCancel={close}
        primaryLabel={t("orch.delegateWiz.submit")}
        primaryArrow={!busy}
        primaryDisabled={!canSubmit}
      />
    </form>
  );
}

export function openWorktreeTransferWizard(
  api: ShellApi,
  sourceAgent: Agent,
  opts?: { initialCarry?: "none" | "copy" | "move" | undefined; fromPaneId?: string | undefined },
) {
  api.overlays.dialog(
    (close) => (
      <WorktreeTransferModal
        sourceAgent={sourceAgent}
        initialCarry={opts?.initialCarry}
        fromPaneId={opts?.fromPaneId}
        close={close}
      />
    ),
    { title: api.t("wt.transfer.title"), cls: "wiz" },
  );
}

export function openDelegateWizard(api: ShellApi, sourceAgent: Agent, opts?: { fromPaneId?: string | undefined }) {
  api.overlays.dialog(
    (close) => <DelegateAgentModal sourceAgent={sourceAgent} fromPaneId={opts?.fromPaneId} close={close} />,
    { title: api.t("orch.delegateWiz.title"), cls: "wiz" },
  );
}
