// Guided wizards & dialogs for Spec destination (.dlg.wiz, WizardOptionCard, WizardToggleList — zero naked <select>).
import type { HostStore } from "@ramulus/client";
import type { DocTask, ExecutorInfo, KnowledgeScope, SpecArchivePreview, SpecChange, Workspace } from "@ramulus/core";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { runCommand } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import { copyClientText } from "../../platform-io.ts";
import type { Overlays } from "../../ui/overlays.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { defaultExecutor, defaultModel, resolveModel } from "../../workbench/model/composer.ts";
import { UnifiedDiffView } from "../knowledge/KnowledgeMarkdownView.tsx";
import {
  KnowledgeAgentModelSection,
  KnowledgeWorkspaceField,
  useKnowledgeWorkspaces,
  useWorkspaceExecutors,
} from "../knowledge/KnowledgePickers.tsx";

function SpecSourceWizardBody({
  workspaces: fallbackWorkspaces,
  hostStore,
  overlays,
  t,
  onCreated,
  close,
}: {
  workspaces?: readonly Workspace[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (sourceId: string) => void;
  close: () => void;
}) {
  const labelId = useId();
  const subPathId = useId();
  const { projectWorkspaces, homeWorkspace } = useKnowledgeWorkspaces(fallbackWorkspaces);
  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(0);
  const [scope, setScope] = useState<KnowledgeScope>("global_bound");
  const [workspaceId, setWorkspaceId] = useState<string>(() => projectWorkspaces[0]?.id ?? "");
  const [label, setLabel] = useState("");
  const [labelEdited, setLabelEdited] = useState(false);
  const [subPath, setSubPath] = useState("ramulspec");
  const [busy, setBusy] = useState(false);

  const steps = useMemo(
    () => [
      { id: "scope", label: t("spec.wizard.scopeStep") },
      { id: "details", label: t("spec.wizard.targetStep") },
    ],
    [t],
  );

  const selectedWs = useMemo(() => {
    const exact = projectWorkspaces.find((w) => w.id === workspaceId);
    if (exact) return exact;
    if (homeWorkspace && homeWorkspace.id === workspaceId) return homeWorkspace;
    return projectWorkspaces[0];
  }, [homeWorkspace, projectWorkspaces, workspaceId]);

  useEffect(() => {
    if (!workspaceId && projectWorkspaces[0]) {
      setWorkspaceId(projectWorkspaces[0].id);
    }
  }, [projectWorkspaces, workspaceId]);

  useEffect(() => {
    if (labelEdited) return;
    if (scope === "global_shared") setLabel(t("spec.wizard.globalDefault"));
    else if (selectedWs) setLabel(t("spec.wizard.workspaceDefault", { name: selectedWs.name }));
  }, [labelEdited, scope, selectedWs, t]);

  const submit = async () => {
    if (busy) return;
    if (step === 0) {
      setStep(1);
      setHighest(1);
      return;
    }
    const cleanLabel =
      label.trim() || (selectedWs ? t("spec.wizard.workspaceDefault", { name: selectedWs.name }) : t("rail.spec"));
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "knowledge.source.mount", {
        domain: "spec",
        scope,
        projectId: scope === "global_shared" ? null : (selectedWs?.projectId ?? null),
        workspaceId: scope === "global_shared" ? null : (selectedWs?.id ?? null),
        label: cleanLabel,
        subPath: scope === "project" ? subPath.trim() || "ramulspec" : "",
        externalStoreRoot: null,
        linkedWorkspaceIds: [],
        linkedProjectIds: [],
        initializeIfMissing: true,
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      const sid = res.receipt?.result?.sourceId;
      if (sid) onCreated?.(sid);
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      <WizardRail steps={steps} current={step} highest={highest} onSelect={setStep} disabled={busy} />
      {step === 0 ? (
        <WizardStep stepKey="scope">
          <WizardHead title={t("spec.wizard.scopeHead")} sub={t("spec.wizard.scopeSub")} />
          <WizardOptionGroup label={t("spec.wizard.scopeStep")}>
            <WizardOptionCard
              icon="globe"
              title={t("spec.scope.globalBound")}
              badge={t("knowledge.recommended")}
              description={t("spec.wizard.globalBoundDesc")}
              selected={scope === "global_bound"}
              onSelect={() => setScope("global_bound")}
            />
            <WizardOptionCard
              icon="folder"
              title={t("spec.scope.projectRepo")}
              description={t("spec.wizard.projectDesc")}
              selected={scope === "project"}
              onSelect={() => setScope("project")}
            />
            <WizardOptionCard
              icon="spec"
              title={t("spec.scope.globalShared")}
              description={t("spec.wizard.globalSharedDesc")}
              selected={scope === "global_shared"}
              onSelect={() => setScope("global_shared")}
            />
          </WizardOptionGroup>
        </WizardStep>
      ) : (
        <WizardStep stepKey="details">
          <WizardHead title={t("spec.wizard.detailsHead")} />
          {scope !== "global_shared" ? (
            <KnowledgeWorkspaceField
              label={t("spec.wizard.workspaceField")}
              workspaceId={selectedWs?.id ?? ""}
              onChange={setWorkspaceId}
              hostStore={hostStore}
              overlays={overlays}
              t={t}
              fallbackWorkspaces={fallbackWorkspaces}
            />
          ) : null}
          <div className={scope === "project" ? "field-row" : undefined}>
            <div className="field kn-wiz-field">
              <label htmlFor={labelId}>{t("spec.wizard.labelField")}</label>
              <input
                id={labelId}
                className="input"
                value={label}
                onChange={(e) => {
                  setLabel(e.target.value);
                  setLabelEdited(true);
                }}
                placeholder={selectedWs ? t("spec.wizard.workspaceDefault", { name: selectedWs.name }) : t("rail.spec")}
              />
            </div>
            {scope === "project" ? (
              <div className="field kn-wiz-field">
                <label htmlFor={subPathId}>{t("spec.wizard.subpathField")}</label>
                <input
                  id={subPathId}
                  className="input"
                  value={subPath}
                  onChange={(e) => setSubPath(e.target.value)}
                  placeholder="ramulspec"
                />
              </div>
            ) : null}
          </div>
        </WizardStep>
      )}
      <WizardFooter
        onBack={step > 0 ? () => setStep(0) : undefined}
        onCancel={close}
        primaryLabel={step === 0 ? t("wizard.next") : t("spec.wizard.createBtn")}
        primaryArrow={step === 0}
        primaryDisabled={
          busy || (step === 1 && scope !== "global_shared" && (!selectedWs || Boolean(selectedWs.unavailable)))
        }
      />
    </form>
  );
}

export function openSpecSourceWizard(opts: {
  workspaces?: readonly Workspace[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (sourceId: string) => void;
}): void {
  opts.overlays.dialog((close) => <SpecSourceWizardBody {...opts} close={close} />, {
    title: opts.t("spec.wizard.sourceTitle"),
    cls: "wiz wide",
  });
}

function CreateSpecChangeBody({
  sourceId,
  hostStore,
  overlays,
  t,
  onCreated,
  close,
}: {
  sourceId: string;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (changeId: string) => void;
  close: () => void;
}) {
  const titleId = useId();
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<"quick" | "structured">("quick");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const clean = title.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "spec.change.create", {
        sourceId,
        title: clean,
        mode,
        summary: "",
        linkedWorkspaceId: null,
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      if (res.receipt?.result?.changeId) onCreated?.(res.receipt.result.changeId);
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      <WizardStep stepKey="create">
        <div className="field kn-wiz-field">
          <label htmlFor={titleId}>{t("spec.createChangeName")}</label>
          <input
            id={titleId}
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("spec.wizard.changePlaceholder")}
          />
        </div>
        <WizardOptionGroup label={t("spec.kind")}>
          <WizardOptionCard
            compact
            icon="file"
            title={t("spec.createChangeQuick")}
            badge={t("knowledge.recommended")}
            selected={mode === "quick"}
            onSelect={() => setMode("quick")}
          />
          <WizardOptionCard
            compact
            icon="spec"
            title={t("spec.createChangeStructured")}
            selected={mode === "structured"}
            onSelect={() => setMode("structured")}
          />
        </WizardOptionGroup>
      </WizardStep>
      <WizardFooter onCancel={close} primaryLabel={t("spec.newChange")} primaryDisabled={busy || !title.trim()} />
    </form>
  );
}

export function openCreateSpecChangeDialog(opts: {
  sourceId: string;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (changeId: string) => void;
}): void {
  opts.overlays.dialog((close) => <CreateSpecChangeBody {...opts} close={close} />, {
    title: opts.t("spec.createChangeTitle"),
    cls: "wiz",
  });
}

function SpecDispatchWizardBody({
  change,
  tasks,
  executors: fallbackExecutors,
  hostStore,
  overlays,
  t,
  onOpenAgent,
  close,
}: {
  change: SpecChange;
  tasks: readonly DocTask[];
  executors?: readonly ExecutorInfo[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onOpenAgent?: (agentId: string) => void;
  close: () => void;
}) {
  const extraId = useId();
  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(0);
  const [mode, setMode] = useState<"worktree_agent" | "single_agent" | "suite_dag" | "draft">("worktree_agent");
  const [selectedTasks, setSelectedTasks] = useState<Set<string>>(
    () => new Set(tasks.filter((x) => !x.checked).map((x) => x.key)),
  );
  const executors = useWorkspaceExecutors(hostStore, change.linkedWorkspaceId, fallbackExecutors);
  const initialExec = useMemo(() => defaultExecutor(executors, null), [executors]);
  const initialDef = useMemo(() => defaultModel(initialExec), [initialExec]);
  const [executorId, setExecutorId] = useState<string | null>(() => initialExec?.id ?? null);
  const [modelId, setModelId] = useState<string | null>(() => initialDef.model);
  const [effort, setEffort] = useState<string | null>(() => initialDef.effort);
  const [suiteName, setSuiteName] = useState("spec-driven");
  const [extra, setExtra] = useState("");
  const [busy, setBusy] = useState(false);

  const selectedExec = useMemo(
    () => (executorId ? executors.find((e) => e.id === executorId) : undefined) ?? initialExec,
    [executorId, executors, initialExec],
  );
  const resolved = useMemo(() => resolveModel(selectedExec, modelId, effort), [effort, modelId, selectedExec]);

  const handleAgentChange = useCallback(
    (next: { executor: string | null; model: string | null; effort: string | null }) => {
      setExecutorId(next.executor);
      setModelId(next.model);
      setEffort(next.effort);
    },
    [],
  );

  const steps = useMemo(
    () => [
      { id: "mode", label: t("spec.wizard.modeStep") },
      { id: "options", label: t("spec.wizard.optionsStep") },
    ],
    [t],
  );

  const toggleTask = (key: string, checked: boolean) => {
    setSelectedTasks((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const submit = async () => {
    if (busy) return;
    if (step === 0) {
      setStep(1);
      setHighest(1);
      return;
    }
    setBusy(true);
    try {
      // Ensure status transitions smoothly when approving & implementing.
      if (change.status === "draft" || change.status === "review") {
        await runCommand(hostStore, "spec.change.updateStatus", {
          changeId: change.id,
          status: "approved",
        });
      }
      const res = await runCommand(hostStore, "spec.task.dispatch", {
        changeId: change.id,
        mode,
        taskKeys: selectedTasks.size > 0 ? [...selectedTasks] : undefined,
        suiteName: mode === "suite_dag" ? suiteName : null,
        executor: selectedExec?.id ?? executorId,
        model: resolved.modelId ?? modelId,
        effort: resolved.effort ?? effort,
        extraInstructions: extra.trim(),
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      const draftPrompt = res.receipt?.result?.draftPrompt;
      if (mode === "draft" && draftPrompt) {
        await copyClientText(draftPrompt);
        overlays.toast(t("spec.wizard.draftTitle"), { kind: "ok" });
      } else if (res.receipt?.result?.agentId) {
        onOpenAgent?.(res.receipt.result.agentId);
      }
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      <WizardRail steps={steps} current={step} highest={highest} onSelect={setStep} disabled={busy} />
      {step === 0 ? (
        <WizardStep stepKey="mode">
          <WizardHead title={t("spec.wizard.dispatchHead")} sub={t("spec.wizard.dispatchSub")} />
          <WizardOptionGroup label={t("spec.wizard.modeStep")}>
            <WizardOptionCard
              icon="branch"
              title={t("spec.wizard.worktreeTitle")}
              badge={t("knowledge.recommended")}
              description={t("spec.wizard.worktreeDesc")}
              selected={mode === "worktree_agent"}
              onSelect={() => setMode("worktree_agent")}
            />
            <WizardOptionCard
              icon="agent"
              title={t("spec.wizard.singleTitle")}
              description={t("spec.wizard.singleDesc")}
              selected={mode === "single_agent"}
              onSelect={() => setMode("single_agent")}
            />
            <WizardOptionCard
              icon="suites"
              title={t("spec.wizard.suiteTitle")}
              description={t("spec.wizard.suiteDesc")}
              selected={mode === "suite_dag"}
              onSelect={() => setMode("suite_dag")}
            />
            <WizardOptionCard
              icon="copy"
              title={t("spec.wizard.draftTitle")}
              description={t("spec.wizard.draftDesc")}
              selected={mode === "draft"}
              onSelect={() => setMode("draft")}
            />
          </WizardOptionGroup>
        </WizardStep>
      ) : (
        <WizardStep stepKey="options">
          {mode !== "draft" ? (
            <KnowledgeAgentModelSection
              title={t("knowledge.picker.engineSection")}
              workspaceId={change.linkedWorkspaceId ?? ""}
              executors={executors}
              executorId={selectedExec?.id ?? executorId}
              modelId={resolved.modelId ?? modelId}
              effort={resolved.effort ?? effort}
              onChange={handleAgentChange}
              overlays={overlays}
              t={t}
            />
          ) : null}

          {mode === "suite_dag" ? (
            <div className="field kn-wiz-field">
              <span className="lbl">{t("spec.wizard.suiteLabel")}</span>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {["spec-driven", "parallel-fanout", "goal-driven", "pipeline"].map((s) => (
                  <button
                    key={s}
                    type="button"
                    data-suite={s}
                    className={`kn-pill${suiteName === s ? " is-accent" : ""}`}
                    onClick={() => setSuiteName(s)}
                  >
                    {suiteShortTitle(t, s)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {tasks.length > 0 ? (
            <div className="field kn-wiz-field">
              <span className="lbl">{t("spec.wizard.tasksLabel")}</span>
              <WizardToggleList>
                {tasks.slice(0, 12).map((tk) => (
                  <WizardToggleRow
                    key={tk.key}
                    title={tk.text}
                    checked={selectedTasks.has(tk.key)}
                    onChange={(v) => toggleTask(tk.key, v)}
                  />
                ))}
              </WizardToggleList>
            </div>
          ) : null}

          <div className="field kn-wiz-field">
            <label htmlFor={extraId}>{t("spec.wizard.extraLabel")}</label>
            <textarea
              id={extraId}
              className="input"
              rows={3}
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
            />
          </div>
        </WizardStep>
      )}
      <WizardFooter
        onBack={step > 0 ? () => setStep(0) : undefined}
        onCancel={close}
        primaryLabel={step === 0 ? t("wizard.next") : t("spec.wizard.dispatchBtn")}
        primaryArrow={step === 0}
        primaryDisabled={busy}
      />
    </form>
  );
}

export function openSpecDispatchWizard(opts: {
  change: SpecChange;
  tasks: readonly DocTask[];
  executors?: readonly ExecutorInfo[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onOpenAgent?: (agentId: string) => void;
}): void {
  opts.overlays.dialog((close) => <SpecDispatchWizardBody {...opts} close={close} />, {
    title: `${opts.t("spec.wizard.dispatchTitle")} · ${opts.change.title}`,
    cls: "wiz wide",
  });
}

function ArchivePreviewBody({
  change,
  hostStore,
  overlays,
  t,
  onArchived,
  close,
}: {
  change: SpecChange;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onArchived?: () => void;
  close: () => void;
}) {
  const [preview, setPreview] = useState<SpecArchivePreview | null>(null);
  const [mergeDeltas, setMergeDeltas] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void hostStore.client.knowledge
      ?.specArchivePreview(change.id)
      .then((p) => {
        if (alive) setPreview(p);
      })
      .catch(() => {
        if (alive) setPreview(null);
      });
    return () => {
      alive = false;
    };
  }, [change.id, hostStore]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "spec.change.archive", {
        changeId: change.id,
        mergeDeltas,
        summary: "",
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      overlays.toast(t("spec.status.archived"), { kind: "ok" });
      onArchived?.();
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      <WizardStep stepKey="archive">
        <WizardToggleList>
          <WizardToggleRow
            icon="archive"
            title={t("spec.archiveMergeDeltas")}
            checked={mergeDeltas}
            onChange={setMergeDeltas}
          />
        </WizardToggleList>

        {preview ? (
          preview.deltaMerges.length > 0 ? (
            <UnifiedDiffView files={preview.deltaMerges} />
          ) : (
            <div style={{ fontSize: "var(--text-nav)", color: "var(--secondary)" }}>{t("spec.archiveNoDeltas")}</div>
          )
        ) : (
          <div className="kn-scan-card">
            <span className="spin" />
            <span>…</span>
          </div>
        )}
      </WizardStep>
      <WizardFooter onCancel={close} primaryLabel={t("spec.archiveConfirm")} primaryDisabled={busy} />
    </form>
  );
}

export function openArchivePreviewDialog(opts: {
  change: SpecChange;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onArchived?: () => void;
}): void {
  opts.overlays.dialog((close) => <ArchivePreviewBody {...opts} close={close} />, {
    title: `${opts.t("spec.archivePreview")} · ${opts.change.title}`,
    cls: "wiz wide",
  });
}
