// Git Worktree creation keeps optional settings behind a disclosure.
// supports multi-level sub-worktrees, new vs existing branch modes, true <worktreesRoot> path preview,
// detached-HEAD safe defaults, and outcome_unknown reconciliation.
import { newCommandId } from "@ramulus/client";
import type { CommandOf, EntityAvatar as EntityAvatarModel, Workspace, WorktreeSparsePlan } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { buildWorktreeForest, formatWorkspacePath } from "../model/tree.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EntityAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { WizardDone, WizardFooter, WizardOptionCard, WizardOptionGroup, WizardStep } from "../ui/Wizard.tsx";
import { openIdentityPickerDialog } from "./IdentityPickerDialog.tsx";
import { useWorktreeBase } from "./model/worktree-telemetry.ts";
import { WorktreeInstall } from "./WorktreeInstall.tsx";
import { scopedCheckoutInput, useWorktreeScope, WorktreeScopePicker } from "./WorktreeScopePicker.tsx";

export function openWorktreeWizard(api: ShellApi, sourceWorkspace: Workspace) {
  api.overlays.dialog((close) => <WorktreeWizardBody sourceWorkspace={sourceWorkspace} close={close} />, {
    title: api.t("wt.wizard.title"),
    cls: "wiz",
  });
}

function slugifyBranchPreview(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "worktree"
  );
}

function WorktreeWizardBody({ sourceWorkspace, close }: { sourceWorkspace: Workspace; close: () => void }) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);

  // Strictly filter to real Git repositories/worktrees (eliminating non-Git false positives).
  const gitForest = useMemo(() => {
    const candidates = workspaces.filter((w) => !w.archived && !w.unavailable && w.git !== null && w.git !== undefined);
    return buildWorktreeForest(candidates);
  }, [workspaces]);

  const [advanced, setAdvanced] = useState(false);
  const [sourceId, setSourceId] = useState(sourceWorkspace.id);
  const source = gitForest.find((n) => n.ws.id === sourceId)?.ws ?? sourceWorkspace;
  const [branchMode, setBranchMode] = useState<"new" | "existing">("new");
  const [branch, setBranch] = useState("");
  const [existingBranch, setExistingBranch] = useState("");
  const [customBaseRef, setCustomBaseRef] = useState<string | null>(null);
  const base = useWorktreeBase(source, customBaseRef);
  const branchesRes = base.branches;
  const [name, setName] = useState("");
  const [customPath, setCustomPath] = useState("");
  const [avatar, setAvatar] = useState<EntityAvatarModel | null>(null);
  const [busy, setBusy] = useState(false);
  const [installPending, setInstallPending] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    command: CommandOf<"worktree.create">;
    plan: WorktreeSparsePlan | null;
    operationId: string | null;
    fenced: boolean;
  } | null>(null);
  const locked = busy || !!pending;
  const [customize, setCustomize] = useState(false);
  const [chooseSource, setChooseSource] = useState(false);
  const [created, setCreated] = useState<{
    workspaceId: string;
    branch: string;
    path: string;
    plan: WorktreeSparsePlan | null;
  } | null>(null);

  const availableExistingBranches = useMemo(() => {
    const local = branchesRes.data?.local ?? [];
    return local.filter((b) => !b.worktreePath);
  }, [branchesRes.data?.local]);

  useEffect(() => {
    if (branchMode === "existing" && !existingBranch && availableExistingBranches[0]) {
      setExistingBranch(availableExistingBranches[0].name);
    }
  }, [availableExistingBranches, branchMode, existingBranch]);

  const cleanBranch = (branchMode === "existing" ? existingBranch : branch).trim();
  const slug = slugifyBranchPreview(cleanBranch || name.trim());
  const defaultBaseDir = branchesRes.data?.defaultWorktreeDir;
  const effectivePath = customPath.trim() || (defaultBaseDir ? `${defaultBaseDir}/${slug}` : `${source.path}-${slug}`);
  const effectiveName = name.trim() || cleanBranch;

  const scopeRef = branchMode === "existing" ? (cleanBranch ? `refs/heads/${cleanBranch}` : "") : base.ref;
  const eligible = !!source.git && !source.git.repoSubpath;
  const scope = useWorktreeScope(source.id, scopeRef, eligible && !created);
  const canCreate = !locked && !!cleanBranch && !!scopeRef && (!scope.active || !!scope.plan);
  const scopeHint = !scope.active
    ? null
    : scope.plan
      ? t("wt.scope.count", { count: scope.plan.paths.length })
      : scope.options.loading || scope.options.refreshing || scope.preview.loading
        ? t("common.loading")
        : scope.options.error || !scope.supported
          ? t("wt.scope.unavailable")
          : scope.preview.error
            ? t("wt.scope.failed")
            : t("wt.scope.choose");
  const advancedSummary = [
    scopeHint,
    name.trim(),
    customPath.trim() ? formatWorkspacePath(customPath) : "",
    avatar ? t("avatar.mode.icon") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    const plan = scope.plan;
    const input = {
      sourceWorkspaceId: source.id,
      branch: cleanBranch,
      createBranch: branchMode === "new",
      ...(branchMode === "new" ? base.input : { baseRef: null }),
      path: customPath.trim() || null,
      name: effectiveName || null,
      projectId: source.projectId,
      ...(avatar ? { avatar } : {}),
      grantToCaller: false,
      ...scopedCheckoutInput(scope.reviewed),
    };
    const commandId = newCommandId();
    const res = await runCommand(api.host, "worktree.create", input, commandId);
    setBusy(false);
    const code = res.receipt?.error?.code;
    if (
      res.transportUnknown ||
      code === "outcome_unknown" ||
      code === "worktree_destination_fenced" ||
      (!res.error && !res.receipt?.result?.workspaceId)
    ) {
      setPending({
        command: { type: "worktree.create", commandId, ...input },
        plan,
        operationId: res.receipt?.result?.operationId ?? null,
        fenced: code === "worktree_destination_fenced",
      });
      return;
    }
    if (res.error) {
      if (code === "sparse_ref_changed") {
        setAdvanced(true);
        void scope.options.refresh();
        setError(t("wt.scope.moved"));
      } else setError(res.error);
      return;
    }
    const workspaceId = res.receipt?.result?.workspaceId;
    if (!workspaceId) return;
    setCreated({
      workspaceId,
      branch: cleanBranch,
      path: res.receipt?.result?.path ?? effectivePath,
      plan,
    });
  };

  const reconcileUnknown = async () => {
    if (!pending || reconciling) return;
    const { command, plan } = pending;
    setReconciling(true);
    try {
      const original = await api.host.recoverReceipt?.(command);
      let result = original?.result;
      if (
        original?.status === "rejected" &&
        original.error?.code !== "outcome_unknown" &&
        original.error?.code !== "worktree_destination_fenced"
      ) {
        setError(formatUserError(original.error ?? original.status));
        setPending(null);
        return;
      }
      if (original?.status !== "accepted" || !result?.workspaceId) {
        const operation = api.host
          .getState()
          .worktreeOps?.find(
            (op) => op.commandId === command.commandId && op.sourceWorkspaceId === command.sourceWorkspaceId,
          );
        const operationId = pending.operationId ?? result?.operationId ?? operation?.id;
        if (!operationId || operation?.status === "pending") {
          setError(t("wt.wizard.unknownBody"));
          return;
        }
        const res = await runCommand(api.host, "worktree.reconcile", { operationId }, newCommandId());
        if (res.error) {
          setError(res.error);
          return;
        }
        result = res.receipt?.result;
      }
      setPending(null);
      setError(null);
      if (result?.workspaceId && !pending.fenced && original?.error?.code !== "worktree_destination_fenced")
        setCreated({
          workspaceId: result.workspaceId,
          branch: command.branch,
          path: result.path ?? effectivePath,
          plan,
        });
      else api.overlays.toast(t("orch.reconciled"), { kind: "ok" });
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setReconciling(false);
    }
  };

  if (created) {
    return (
      <WizardDone
        cls="wt-wiz-result"
        icon="branch"
        title={t("wt.wizard.doneTitle")}
        sub={created.plan && !created.plan.install ? t("wt.scope.skipped") : undefined}
        detail={
          <>
            <Disclosure variant="card" summary={<span title={created.branch}>{created.branch}</span>} mono>
              <div className="wt-created-path">{created.path}</div>
            </Disclosure>
            {created.plan?.install && (
              <WorktreeInstall
                workspaceId={created.workspaceId}
                plan={created.plan}
                close={close}
                onPending={setInstallPending}
              />
            )}
          </>
        }
        actions={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (created.workspaceId) api.ui.getState().set(() => ({ ws: created.workspaceId }));
                close();
              }}
            >
              <Icon name="folder" cls="sm" />
              <span>{t("wt.wizard.openHere")}</span>
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={installPending}
              onClick={() => {
                close();
                if (created.workspaceId) api.actions.newAgent(created.workspaceId);
              }}
            >
              <Icon name="edit" cls="sm" />
              <span>{t("wt.wizard.newAgentHere")}</span>
            </button>
          </>
        }
      />
    );
  }

  return (
    <form
      className="wiz-form wt-wiz"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <WizardStep stepKey="branch">
        <div className="field">
          <WizardOptionGroup mode="radio" layout="grid" label={t("wt.wizard.mode")}>
            <WizardOptionCard
              compact
              disabled={locked}
              icon="plus"
              title={t("wt.wizard.modeNew")}
              selected={branchMode === "new"}
              onSelect={() => {
                setBranchMode("new");
                setError(null);
              }}
            />
            <WizardOptionCard
              compact
              disabled={locked}
              icon="branch"
              title={t("wt.wizard.modeExisting")}
              selected={branchMode === "existing"}
              onSelect={() => {
                setBranchMode("existing");
                setError(null);
              }}
            />
          </WizardOptionGroup>
        </div>

        {branchMode === "new" ? (
          <label className="field">
            <span className="lbl">{t("wt.wizard.branch")}</span>
            <input
              type="text"
              className="input mono"
              required
              disabled={locked}
              placeholder={t("wt.wizard.branchPlaceholder")}
              value={branch}
              onChange={(e) => {
                setBranch(e.target.value);
                setError(null);
              }}
            />
          </label>
        ) : (
          <div className="field">
            <span className="lbl">{t("wt.wizard.existingBranch")}</span>
            {availableExistingBranches.length > 0 ? (
              <div className="wt-wiz-source-scroll">
                <WizardOptionGroup mode="radio" layout="stack" label={t("wt.wizard.existingBranch")}>
                  {availableExistingBranches.map((b) => (
                    <WizardOptionCard
                      key={b.name}
                      compact
                      disabled={locked}
                      icon="branch"
                      title={b.name}
                      description={
                        b.upstream
                          ? `${b.upstream}${b.ahead || b.behind ? ` (+${b.ahead ?? 0}/-${b.behind ?? 0})` : ""}`
                          : undefined
                      }
                      selected={existingBranch === b.name}
                      onSelect={() => {
                        setExistingBranch(b.name);
                        setError(null);
                      }}
                    />
                  ))}
                </WizardOptionGroup>
              </div>
            ) : (
              <input
                type="text"
                className="input mono"
                required
                disabled={locked}
                placeholder={t("wt.wizard.noAvailableBranches")}
                value={existingBranch}
                onChange={(e) => {
                  setExistingBranch(e.target.value);
                  setError(null);
                }}
              />
            )}
          </div>
        )}
        <div className="wt-wiz-branch">
          <Icon name="branch" cls="sm" />
          <span className="ell" title={source.path}>
            {source.name}
          </span>
          {branchMode === "new" && (scopeRef || base.pending) && (
            <>
              <span aria-hidden="true">·</span>
              <span className="ell" title={scopeRef}>
                {base.pending ? t("common.loading") : t("draft.wt.fromHint", { ref: scopeRef })}
              </span>
            </>
          )}
        </div>
        {branchMode === "new" && base.unavailable && (
          <div className="notice err" role="alert">
            <span className="grow">{t("wt.base.unavailable")}</span>
            <button type="button" className="btn sm" onClick={() => void branchesRes.refresh()}>
              {t("common.retry")}
            </button>
          </div>
        )}
        <Disclosure
          className="wt-wiz-advanced"
          variant="section"
          open={advanced}
          onToggle={setAdvanced}
          summary={t("wt.wizard.advanced")}
          bodyClassName="wt-wiz-settings"
          trailing={
            !advanced && advancedSummary ? (
              <span className={scope.active && !scope.plan ? "wt-wiz-attention" : "ell"} title={advancedSummary}>
                {advancedSummary}
              </span>
            ) : undefined
          }
        >
          {gitForest.length > 1 ? (
            <Disclosure
              open={chooseSource}
              onToggle={setChooseSource}
              variant="section"
              summary={t("wt.wizard.sourceRepo")}
              trailing={<span className="ell">{source.name}</span>}
            >
              <div className="wt-wiz-source-scroll">
                <WizardOptionGroup mode="radio" layout="stack" label={t("wt.wizard.sourceRepo")}>
                  {gitForest.map(({ ws: w, depth, parentBranch }) => {
                    const src = api.host.directory?.sourceForWorkspace(w.id);
                    const hostLabel = src && !src.local ? `${src.name} · ` : "";
                    const lineage =
                      depth >= 1 && parentBranch ? ` · ${t("wt.lineageFrom", { branch: parentBranch })}` : "";
                    return (
                      <WizardOptionCard
                        key={w.id}
                        compact
                        disabled={locked}
                        leading={<WorkspaceAvatar workspace={w} size="lg" worktreeBadge />}
                        title={w.name}
                        description={`${hostLabel}${w.branch ?? "HEAD"}${lineage} · ${formatWorkspacePath(w.path)}`}
                        selected={w.id === source.id}
                        onSelect={() => {
                          if (w.id !== source.id) {
                            scope.reset();
                            setError(null);
                          }
                          setChooseSource(false);
                          if (w.id === source.id) return;
                          setSourceId(w.id);
                          setCustomBaseRef(null);
                          setExistingBranch("");
                        }}
                      />
                    );
                  })}
                </WizardOptionGroup>
              </div>
            </Disclosure>
          ) : null}

          {branchMode === "new" && (
            <label className="field">
              <span className="lbl">{t("wt.wizard.baseRef")}</span>
              <input
                type="text"
                className="input mono"
                value={customBaseRef ?? base.ref}
                placeholder={base.pending ? t("common.loading") : undefined}
                disabled={locked}
                onBlur={() => {
                  if (!customBaseRef?.trim()) setCustomBaseRef(null);
                }}
                onChange={(e) => {
                  setCustomBaseRef(e.target.value);
                  setError(null);
                }}
              />
            </label>
          )}
          {eligible && <WorktreeScopePicker scope={scope} disabled={locked} onEdit={() => setError(null)} />}
          <Disclosure
            variant="section"
            summary={t("wt.scope.customize")}
            trailing={
              <span className="ell" title={effectivePath}>
                {customPath.trim() || name.trim()}
              </span>
            }
            open={customize}
            onToggle={setCustomize}
            bodyClassName="wt-wiz-custom"
          >
            <div className="id-draft-bar">
              <EntityAvatar
                avatar={avatar}
                name={cleanBranch || effectiveName || source.name}
                seed={`${source.id}:${cleanBranch || effectiveName}`}
                githubOwner={source.git?.github?.owner ?? null}
                resourceId={source.id}
                isBranch
                worktreeBadge
                size="lg"
              />
              <div className="id-draft-copy">
                <b className="ell">{effectiveName || cleanBranch}</b>
                <span>{t("avatar.worktreeHint")}</span>
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={locked}
                onClick={() =>
                  openIdentityPickerDialog(api, {
                    kind: "worktree",
                    resourceId: source.id,
                    name: effectiveName || cleanBranch || source.name,
                    branch: cleanBranch || null,
                    seed: `${source.id}:${cleanBranch || effectiveName}`,
                    detectedGitHub: source.git?.github ?? null,
                    currentAvatar: avatar,
                    onSave: async (next) => {
                      setAvatar(next);
                      return null;
                    },
                  })
                }
              >
                <Icon name="palette" cls="xs" />
                <span>{t("avatar.customizeShort")}</span>
              </button>
            </div>
            <label className="field">
              <span className="lbl">{t("wt.wizard.name")}</span>
              <input
                type="text"
                className="input"
                placeholder={cleanBranch}
                value={name}
                disabled={locked}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="lbl">{t("wt.wizard.path")}</span>
              <input
                type="text"
                className="input mono"
                placeholder={effectivePath}
                value={customPath}
                disabled={locked}
                onChange={(e) => setCustomPath(e.target.value)}
              />
            </label>
          </Disclosure>
        </Disclosure>
        {pending ? (
          <div className="notice" role="status">
            <Icon name="info" cls="sm" />
            <span className="grow">
              <strong>{t("wt.wizard.unknownTitle")}</strong> — {error ?? t("wt.wizard.unknownBody")}
            </span>
            <button
              type="button"
              className="btn xs primary"
              disabled={reconciling}
              onClick={() => void reconcileUnknown()}
            >
              {reconciling ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t("orch.reconcile")}</span>
            </button>
          </div>
        ) : error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy || reconciling}
        primaryLabel={busy ? t("wt.wizard.creating") : t("wt.wizard.create")}
        primaryDisabled={!canCreate}
      />
    </form>
  );
}
