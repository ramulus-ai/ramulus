// Guided dialogs & wizards for Spec creation, implementation dispatch, and independent verification.
// Uses shared Workbench .dlg.wiz, WizardOptionCard & WizardToggleList (zero naked <select>).
import type { HostStore } from "@ramulus/client";
import type {
  ExecutorId,
  Spec,
  SpecDispatchMode,
  SpecImplementTarget,
  SpecScope,
  SpecTemplate,
  Workspace,
} from "@ramulus/core";
import { useId, useMemo, useState } from "react";
import { runCommand, useHostTree } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import { ExecLogo } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import type { Overlays } from "../../ui/overlays.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { defaultExecutor, executorGate } from "../../workbench/model/composer.ts";

function useProjectWorkspaces(boundId?: string | null) {
  const live = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  return useMemo(() => {
    const all = live.filter((w) => !w.archived && !w.unavailable);
    if (boundId) return all.filter((w) => w.id === boundId);
    const personalIds = new Set(projects.filter((p) => p.personal).map((p) => p.id));
    const nonPersonal = all.filter((w) => !personalIds.has(w.projectId));
    return nonPersonal.length > 0 ? nonPersonal : all;
  }, [boundId, live, projects]);
}

function SpecWorkspaceField({
  workspaces,
  selected,
  onSelect,
  t,
}: {
  workspaces: readonly Workspace[];
  selected: Workspace | undefined;
  onSelect: (id: string) => void;
  t: T;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const w of workspaces) {
    if (names.has(w.name)) duplicates.add(w.name);
    names.add(w.name);
  }
  const label = (w: Workspace) => [w.name, w.branch, duplicates.has(w.name) && w.path].filter(Boolean).join(" · ");
  const rows = workspaces.filter((w) => !needle || `${label(w)} ${w.path}`.toLowerCase().includes(needle));
  const current = selected
    ? label(selected)
    : t(workspaces.length ? "draft.target.wsTitle" : "draft.target.noWorkspaces");
  return (
    <div className="field sp-wiz-field sp-workspace">
      <span className="lbl">{t("spec.wizard.workspaceField")}</span>
      {workspaces.length === 0 || (selected && workspaces.length === 1) ? (
        <span>{current}</span>
      ) : (
        <Disclosure variant="section" summary={current}>
          {workspaces.length > 6 || query ? (
            <input
              className="input"
              type="search"
              aria-label={t("draft.target.wsSearch")}
              placeholder={t("draft.target.wsSearch")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) e.preventDefault();
              }}
            />
          ) : null}
          <div className="sp-wiz-chips">
            {rows.map((w) => (
              <button
                key={w.id}
                type="button"
                className={`sp-pill${selected?.id === w.id ? " is-accent" : ""}`}
                aria-pressed={selected?.id === w.id}
                onClick={() => onSelect(w.id)}
              >
                {label(w)}
              </button>
            ))}
            {!rows.length ? <span className="sp-muted">{t("draft.target.wsEmpty")}</span> : null}
          </div>
        </Disclosure>
      )}
    </div>
  );
}

function NewSpecWizardBody({
  defaultWorkspaceId,
  hostStore,
  overlays,
  t,
  onCreated,
  close,
}: {
  defaultWorkspaceId?: string | null | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (specId: string, primaryFile?: string) => void;
  close: () => void;
}) {
  const titleId = useId();
  const summaryId = useId();
  const subPathId = useId();
  const workspaces = useProjectWorkspaces();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [scope, setScope] = useState<SpecScope>(workspaces.length > 0 ? "project" : "global");
  const [workspaceId, setWorkspaceId] = useState<string>(
    () =>
      (defaultWorkspaceId && workspaces.some((w) => w.id === defaultWorkspaceId)
        ? defaultWorkspaceId
        : workspaces[0]?.id) ?? "",
  );
  const [saveInRepo, setSaveInRepo] = useState(false);
  const [inRepoSubPath, setInRepoSubPath] = useState("specs");
  const [template, setTemplate] = useState<SpecTemplate>("standard");
  const [busy, setBusy] = useState(false);

  const selectedWs = workspaces.find((w) => w.id === workspaceId);
  const canSubmit = !busy && !!title.trim() && (scope === "global" || !!selectedWs);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "spec.create", {
        scope,
        projectId: scope === "project" ? (selectedWs?.projectId ?? null) : null,
        workspaceId: scope === "project" ? (selectedWs?.id ?? null) : null,
        storageKind: scope === "project" && saveInRepo && selectedWs ? "in_repo" : "managed",
        ...(scope === "project" && saveInRepo ? { inRepoSubPath: inRepoSubPath.trim() || "specs" } : {}),
        title: title.trim(),
        template,
        summary: summary.trim(),
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      const specId = res.receipt?.result?.specId;
      const primaryFile = res.receipt?.result?.primaryFile;
      if (specId) onCreated?.(specId, primaryFile);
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
      <WizardStep stepKey="new-spec">
        <div className="field sp-wiz-field">
          <label htmlFor={titleId}>{t("spec.createChangeName")}</label>
          <input
            id={titleId}
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("spec.newSpec")}
            required
          />
        </div>

        <div className="field sp-wiz-field">
          <label htmlFor={summaryId}>{t("spec.wizard.extraLabel")}</label>
          <textarea
            id={summaryId}
            className="input"
            rows={2}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
          />
        </div>

        <WizardOptionGroup label={t("spec.wizard.scopeStep")} layout="grid">
          <WizardOptionCard
            icon="folder"
            title={t("spec.scope.project")}
            description={t("spec.storage.managed")}
            selected={scope === "project"}
            onSelect={() => setScope("project")}
          />
          <WizardOptionCard
            icon="globe"
            title={t("spec.scope.global")}
            description={t("spec.wizard.globalSharedDesc")}
            selected={scope === "global"}
            onSelect={() => setScope("global")}
          />
        </WizardOptionGroup>

        {scope === "project" ? (
          <SpecWorkspaceField workspaces={workspaces} selected={selectedWs} onSelect={setWorkspaceId} t={t} />
        ) : null}
        {scope === "project" && selectedWs ? (
          <>
            <WizardToggleList>
              <WizardToggleRow
                icon="branch"
                title={t("spec.wizard.inRepoToggle")}
                description={t("spec.wizard.inRepoDesc")}
                checked={saveInRepo}
                onChange={setSaveInRepo}
              />
            </WizardToggleList>

            {saveInRepo ? (
              <div className="field sp-wiz-field">
                <label htmlFor={subPathId}>{t("spec.wizard.subpathField")}</label>
                <input
                  id={subPathId}
                  className="input"
                  value={inRepoSubPath}
                  onChange={(e) => setInRepoSubPath(e.target.value)}
                  placeholder="specs"
                />
              </div>
            ) : null}
          </>
        ) : null}

        <WizardOptionGroup label={t("spec.kind")} layout="grid">
          <WizardOptionCard
            icon="spec"
            title={t("spec.wizard.templateStandard")}
            description="proposal · design · spec · tasks"
            badge={t("knowledge.recommended")}
            selected={template === "standard"}
            onSelect={() => setTemplate("standard")}
          />
          <WizardOptionCard
            icon="file"
            title={t("spec.wizard.templateSingle")}
            description="spec.md"
            selected={template === "single"}
            onSelect={() => setTemplate("single")}
          />
        </WizardOptionGroup>
      </WizardStep>
      <WizardFooter onCancel={close} primaryLabel={t("spec.newSpec")} primaryDisabled={!canSubmit} />
    </form>
  );
}

export function openNewSpecWizard(opts: {
  defaultWorkspaceId?: string | null | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (specId: string, primaryFile?: string) => void;
}): void {
  opts.overlays.dialog((close) => <NewSpecWizardBody {...opts} close={close} />, {
    title: opts.t("spec.wizard.newTitle"),
    cls: "wiz wide",
  });
}

function SpecDispatchWizardBody({
  spec,
  mode,
  hostStore,
  overlays,
  t,
  onOpenAgent,
  close,
}: {
  spec: Spec;
  mode: SpecDispatchMode;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onOpenAgent?: (agentId: string) => void;
  close: () => void;
}) {
  const extraId = useId();
  const liveSpec = useHostTree((s) => s.specs?.find((item) => item.id === spec.id));
  const workspaces = useProjectWorkspaces(spec.workspaceId);
  const [workspaceId, setWorkspaceId] = useState(() => spec.workspaceId ?? workspaces[0]?.id ?? "");
  const selectedWs = workspaces.find((w) => w.id === workspaceId);
  const inventory = useHostTree((s) =>
    selectedWs ? (hostStore.executorsForWorkspace?.(workspaceId) ?? s.executors) : s.executors,
  );
  const executors = inventory.filter((ex) => executorGate(ex).enabled);
  const [target, setTarget] = useState<SpecImplementTarget>(executors.length ? "worktree_agent" : "draft");
  const [suiteName, setSuiteName] = useState("spec-driven");
  const [picked, setPicked] = useState<ExecutorId | null>(null);
  const executorId = picked ?? defaultExecutor(executors, null)?.id ?? executors[0]?.id;
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);

  const isImplement = mode === "implement";
  const isVerify = mode === "verify";
  const draft = isImplement && target === "draft";
  const active = liveSpec?.status === "active" && liveSpec.workspaceId === spec.workspaceId;
  const canSubmit = !busy && active && !!selectedWs && (draft || executors.some((ex) => ex.id === executorId));

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "spec.dispatch", {
        specId: spec.id,
        mode,
        target: isImplement ? target : "single_agent",
        workspaceId: selectedWs.id,
        suiteName: isImplement && target === "suite_dag" ? suiteName : null,
        executor: draft ? null : (executorId ?? null),
        instructions: instructions.trim(),
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      const draftPrompt = res.receipt?.result?.draftPrompt;
      if (draftPrompt) {
        await copyClientText(draftPrompt);
        overlays.toast(t("spec.wizard.draftTitle"), { kind: "ok" });
      }
      const agentId = res.receipt?.result?.agentId;
      if (agentId) onOpenAgent?.(agentId);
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
      <WizardStep stepKey={mode}>
        <WizardHead
          title={
            isVerify
              ? t("spec.wizard.verifyTitle")
              : isImplement
                ? t("spec.wizard.dispatchHead")
                : t("spec.reviseWithAgent")
          }
          sub={
            isVerify
              ? t("spec.wizard.verifySub")
              : isImplement
                ? t("spec.wizard.dispatchSub")
                : t("spec.planningBoundary")
          }
        />

        {isImplement ? (
          <WizardOptionGroup label={t("spec.wizard.modeStep")} layout="grid">
            <WizardOptionCard
              icon="branch"
              title={t("spec.wizard.worktreeTitle")}
              description={t("spec.wizard.worktreeDesc")}
              badge={t("knowledge.recommended")}
              disabled={!executors.length}
              selected={target === "worktree_agent"}
              onSelect={() => setTarget("worktree_agent")}
            />
            <WizardOptionCard
              icon="agent"
              title={t("spec.wizard.singleTitle")}
              description={t("spec.wizard.singleDesc")}
              disabled={!executors.length}
              selected={target === "single_agent"}
              onSelect={() => setTarget("single_agent")}
            />
            <WizardOptionCard
              icon="spec"
              title={t("spec.wizard.suiteTitle")}
              description={t("spec.wizard.suiteDesc")}
              disabled={!executors.length}
              selected={target === "suite_dag"}
              onSelect={() => setTarget("suite_dag")}
            />
            <WizardOptionCard
              icon="copy"
              title={t("spec.wizard.draftTitle")}
              description={t("spec.wizard.draftDesc")}
              selected={target === "draft"}
              onSelect={() => setTarget("draft")}
            />
          </WizardOptionGroup>
        ) : null}

        {isImplement && target === "suite_dag" ? (
          <div className="field sp-wiz-field">
            <span className="lbl">{t("spec.wizard.suiteLabel")}</span>
            <div className="sp-wiz-chips">
              {["spec-driven", "parallel-fanout", "pipeline"].map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`sp-pill${suiteName === s ? " is-accent" : ""}`}
                  onClick={() => setSuiteName(s)}
                >
                  {suiteShortTitle(t, s)}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <SpecWorkspaceField
          workspaces={workspaces}
          selected={selectedWs}
          onSelect={(id) => {
            setWorkspaceId(id);
            setPicked(null);
          }}
          t={t}
        />

        {!active ? (
          <div className="notice err" role="alert">
            {t("spec.emptyTitle")}
          </div>
        ) : null}
        {!executors.length ? (
          <div className="notice" role="status">
            {t("plans.executor.empty")}
          </div>
        ) : null}
        {!draft && executors.length > 0 ? (
          <div className="field sp-wiz-field">
            <span className="lbl">{t("knowledge.picker.agentField")}</span>
            <div className="sp-wiz-chips">
              {executors.map((ex) => (
                <button
                  key={ex.id}
                  type="button"
                  className={`sp-pill${executorId === ex.id ? " is-accent" : ""}`}
                  aria-pressed={executorId === ex.id}
                  onClick={() => setPicked(ex.id)}
                >
                  <ExecLogo executor={ex.id} />
                  <span>{ex.name}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="field sp-wiz-field">
          <label htmlFor={extraId}>{t("spec.wizard.extraLabel")}</label>
          <textarea
            id={extraId}
            className="input"
            rows={3}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </div>
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryLabel={
          draft
            ? t("spec.wizard.draftTitle")
            : isVerify
              ? t("spec.wizard.verifyBtn")
              : isImplement
                ? t("spec.wizard.dispatchBtn")
                : t("spec.reviseWithAgent")
        }
        primaryDisabled={!canSubmit}
      />
    </form>
  );
}

export function openSpecDispatchWizard(opts: {
  spec: Spec;
  mode: SpecDispatchMode;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onOpenAgent?: (agentId: string) => void;
}): void {
  const heading =
    opts.mode === "verify"
      ? opts.t("spec.wizard.verifyTitle")
      : opts.mode === "implement"
        ? opts.t("spec.wizard.dispatchTitle")
        : opts.t("spec.reviseWithAgent");
  opts.overlays.dialog((close) => <SpecDispatchWizardBody {...opts} close={close} />, {
    title: `${heading} · ${opts.spec.title}`,
    cls: "wiz wide",
  });
}
