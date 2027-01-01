import { newCommandId } from "@ramulus/client";
import {
  additionalSparsePaths,
  type CommandOf,
  type Receipt,
  type Workspace,
  type WorktreeSparsePlan,
} from "@ramulus/core";
import { useId, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { worktreePackageDirectory } from "../state/worktree-draft.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardDone, WizardFooter, WizardStep } from "../ui/Wizard.tsx";
import { useWorktreeFileCheck, WorktreeFileCheck } from "./WorktreeFileCheck.tsx";
import { WorktreeInstall } from "./WorktreeInstall.tsx";
import { useWorktreeScope, WorktreeScopePicker } from "./WorktreeScopePicker.tsx";

type Expansion = {
  command: CommandOf<"worktree.sparse.add">;
  plan: WorktreeSparsePlan;
  operationId?: string | undefined;
};

export function openWorktreeExpansion(api: ShellApi, ws: Workspace) {
  api.overlays.dialog((close) => <WorktreeExpansion ws={ws} close={close} />, {
    title: api.t("wt.expand.title"),
    cls: "wiz",
  });
}

function WorktreeExpansion({ ws, close }: { ws: Workspace; close: () => void }) {
  const { host } = useShell();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Expansion | null>(null);
  const [done, setDone] = useState<{ plan: WorktreeSparsePlan; expanded: boolean; file?: string | undefined } | null>(
    null,
  );
  // The working copy can change outside Ramulus. Keep this dialog's snapshot
  // stable until the operator reviews it or the Host rejects a stale preview.
  const instance = useId();
  const checkout = useHostResource(
    host,
    done ? null : `sparseCheckout:${ws.id}:${instance}`,
    async (signal) => {
      if (!host.client.workspaceSparseCheckout) throw new Error("sparse_checkout_unavailable");
      return host.client.workspaceSparseCheckout(ws.id, signal);
    },
    { gcTimeMs: 15_000, staleTimeMs: 60_000 },
  );
  const current = checkout.data;
  const cone = current?.mode === "sparse" && current.coneMode === true ? current.paths : undefined;
  const loading = checkout.loading || checkout.refreshing;
  const file = useWorktreeFileCheck(ws);
  const scope = useWorktreeScope(ws.id, "HEAD", !!cone && !done && !file.open, undefined, cone);
  const checking = file.open && !file.review;
  const expand = !!scope.additions?.length;
  const checkOnly = !expand && !!scope.plan?.targets.length && !!scope.plan.install;
  const roots = file.review?.currentPaths ?? cone;
  const additions = file.review ? [file.review.directory] : (scope.additions ?? []);
  const tooLarge = !!roots && (roots.length > 128 || additionalSparsePaths([], [...roots, ...additions]).length > 128);
  const canSubmit =
    !busy &&
    !loading &&
    !checkout.error &&
    !tooLarge &&
    (file.open ? !!file.parsed && !file.loading : !!scope.plan && (expand || checkOnly));

  const refresh = async (message: string) => {
    setPending(null);
    setError(message);
    file.reset();
    await Promise.all([checkout.refresh(), !file.open && scope.options.refresh()]);
  };
  const finish = () => {
    host.invalidateWorkspaceFiles?.(ws.id);
    host.resources?.invalidate(`wt-family:${ws.hostId ?? "local"}:${ws.git?.repoKey}`);
  };
  const resolve = async (request: Expansion, receipt: Receipt | null) => {
    if (receipt && receipt.commandId !== request.command.commandId) {
      setPending(request);
      return;
    }
    if (
      receipt?.status === "accepted" &&
      receipt.result?.workspaceId === ws.id &&
      receipt.result.sparseMode === "sparse" &&
      (!request.command.review?.file || receipt.result.checkedFile === request.command.review.file)
    ) {
      finish();
      setDone({ plan: request.plan, expanded: true, file: request.command.review?.file });
    } else if (receipt?.status === "rejected" && receipt.error?.code !== "outcome_unknown") {
      await refresh(
        receipt.error?.code === "sparse_ref_changed"
          ? t(file.open ? "wt.file.changed" : "wt.expand.changed")
          : formatUserError(receipt.error),
      );
    } else {
      setPending({ ...request, operationId: receipt?.result?.operationId ?? request.operationId });
    }
  };
  const reconcile = async (request: Expansion) => {
    const receipt = await host.recoverReceipt?.(request.command);
    if (receipt && receipt.commandId !== request.command.commandId) return;
    if (receipt && receipt.error?.code !== "outcome_unknown") {
      await resolve(request, receipt);
      return;
    }
    const operation = host
      .getState()
      .worktreeOps?.find(
        (op) => op.kind === "sparse" && op.workspaceId === ws.id && op.commandId === request.command.commandId,
      );
    const operationId = request.operationId ?? receipt?.result?.operationId ?? operation?.id;
    if (!operationId || operation?.status === "pending") return;
    const result = await runCommand(host, "worktree.reconcile", { operationId });
    if (result.error) {
      setError(result.error);
      return;
    }
    const outcome = result.receipt?.result;
    if (outcome?.operationId !== operationId) return;
    if (outcome.status === "failed" || outcome.sparseOutcome === "unchanged" || outcome.sparseOutcome === "missing") {
      await refresh(t("wt.expand.changed"));
      return;
    }
    // A second reconciliation may only return a terminal status. Confirm the
    // actual cone before reporting success or suggesting a dependency install.
    const actual = await host.client.workspaceSparseCheckout?.(ws.id);
    if (!actual) return;
    if (
      actual.mode !== "sparse" ||
      !actual.coneMode ||
      additionalSparsePaths(actual.paths, request.plan.paths).length
    ) {
      await refresh(t("wt.expand.changed"));
      return;
    }
    const path = request.command.review?.file;
    if (path) {
      const actualFile = await host.client.workspaceSparseFile?.(ws.id, path);
      if (actualFile?.status !== "present" || actualFile.file !== path || actualFile.commit !== request.plan.commit) {
        await refresh(t("wt.file.changed"));
        return;
      }
    }
    finish();
    setDone({ plan: request.plan, expanded: true, file: path });
  };
  const submit = async () => {
    if (inFlight.current || (!pending && !canSubmit)) return;
    if (!pending && checking) {
      setError(null);
      file.check();
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      if (pending) return await reconcile(pending);
      const checked = file.review;
      const plan = checked
        ? { commit: checked.commit, paths: [checked.directory], targets: [], dependencies: [] }
        : scope.plan;
      if (!plan || !cone) return;
      if (checkOnly) {
        setDone({ plan, expanded: false });
        return;
      }
      const commandId = newCommandId();
      const input = {
        workspaceId: ws.id,
        paths: checked ? [] : scope.paths,
        ...(!checked && scope.packages.length ? { sparsePackages: scope.packages } : {}),
        review: {
          commit: plan.commit,
          currentPaths: checked?.currentPaths ?? cone,
          ...(checked ? { file: checked.file } : {}),
        },
      };
      const request: Expansion = { command: { type: "worktree.sparse.add", commandId, ...input }, plan };
      const result = await runCommand(host, request.command.type, input, commandId);
      if (result.error && !result.receipt && !result.transportUnknown) setError(result.error);
      else await resolve(request, result.receipt);
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (done) return <ExpansionResult workspaceId={ws.id} {...done} close={close} />;
  const locked = busy || !!pending;
  return (
    <div className="wiz-form wt-wiz">
      <WizardStep stepKey="expand">
        {error && (
          <div className="notice err" role="alert">
            {error}
          </div>
        )}
        {pending ? (
          <div className="notice" role="status">
            <Icon name="info" cls="sm" />
            {t("wt.expand.unknown")}
          </div>
        ) : loading ? (
          <span className="wt-scope-status" role="status">
            <span className="spin" />
            {t("common.loading")}
          </span>
        ) : checkout.error || !current ? (
          <div className="notice err" role="alert">
            <span className="grow">{t("wt.scope.unavailable")}</span>
            <button type="button" className="btn sm" onClick={() => void checkout.refresh()}>
              {t("common.retry")}
            </button>
          </div>
        ) : !cone ? (
          <p className="help">{t(current.mode === "full" ? "wt.expand.full" : "wt.expand.patterns")}</p>
        ) : (
          <>
            <Disclosure
              variant="section"
              summary={ws.branch ?? ws.name}
              mono
              trailing={t("wt.expand.current", { count: roots?.length ?? cone.length })}
              className="wt-wiz-advanced"
            >
              {(roots ?? cone).map((path) => (
                <div className="wt-scope-path mono" key={path}>
                  <Icon name="folder" cls="xs" />
                  {path}
                </div>
              ))}
            </Disclosure>
            {host.client.workspaceSparseFile && (
              <WorktreeFileCheck state={file} disabled={locked} onEdit={() => setError(null)} />
            )}
            {!file.open && <WorktreeScopePicker scope={scope} disabled={locked} onEdit={() => setError(null)} />}
            {tooLarge && (
              <div className="notice err" role="alert">
                {t("wt.expand.limit")}
              </div>
            )}
          </>
        )}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        cancelLabel={t("common.close")}
        primaryType="button"
        onPrimary={() => void submit()}
        primaryLabel={
          pending
            ? t("orch.reconcileTask")
            : !cone || checkout.error
              ? undefined
              : busy || file.loading
                ? t("common.loading")
                : t(checking ? "wt.file.check" : checkOnly ? "wt.expand.check" : "wt.expand.add")
        }
        primaryDisabled={pending ? busy : !canSubmit}
      />
    </div>
  );
}

function ExpansionResult({
  workspaceId,
  plan,
  expanded,
  file,
  close,
}: {
  workspaceId: string;
  plan: WorktreeSparsePlan;
  expanded: boolean;
  file?: string | undefined;
  close: () => void;
}) {
  const { host } = useShell();
  const t = useT();
  const [pending, setPending] = useState(false);
  const instance = useId();
  const check = useHostResource(
    host,
    plan.install && plan.targets.length ? `worktreeLinks:${workspaceId}:${instance}` : null,
    async (signal) => {
      if (!host.client.worktreeDependencies) throw new Error("dependency_check_unavailable");
      return host.client.worktreeDependencies(workspaceId, plan.targets.map(worktreePackageDirectory), signal);
    },
    { staleTimeMs: 60_000, gcTimeMs: 15_000 },
  );
  const data = check.data;
  const changed =
    data && (data.commit !== plan.commit || JSON.stringify(data.targets) !== JSON.stringify(plan.targets));
  const blocked = data?.status === "blocked" || (data?.status === "missing_links" && !data.install);
  const issue = blocked ? data?.issues[0] : undefined;
  return (
    <WizardDone
      cls="wt-expansion-result"
      title={t(expanded ? "wt.expand.done" : "wt.expand.included")}
      detail={
        file ? (
          <>
            <p className="wt-created-path">{file}</p>
            <p role="status">{t("wt.file.done")}</p>
          </>
        ) : plan.targets.length ? (
          !plan.install ? (
            <p className="help">{t("wt.expand.unsupported")}</p>
          ) : check.loading || check.refreshing ? (
            <span role="status" className="wt-install">
              <span className="spin" />
              {t("common.loading")}
            </span>
          ) : changed ? (
            <p role="alert">{t("wt.expand.changed")}</p>
          ) : check.error || !data || blocked ? (
            <div role="alert">
              <p>
                {t(
                  issue?.kind === "changed_input"
                    ? "wt.expand.modified"
                    : blocked
                      ? "wt.scope.blocked"
                      : "wt.expand.failed",
                )}
              </p>
              {issue?.path && <p className="wt-created-path">{issue.path}</p>}
              <button className="btn sm" type="button" onClick={() => void check.refresh()}>
                {t("common.retry")}
              </button>
            </div>
          ) : data.status === "missing_links" ? (
            <WorktreeInstall
              workspaceId={workspaceId}
              plan={{ ...plan, install: data.install }}
              onlyIfMissing
              onPending={setPending}
              close={close}
            />
          ) : (
            <p role="status">{t(data.status === "links_verified" ? "wt.expand.verified" : "wt.expand.none")}</p>
          )
        ) : undefined
      }
      actions={
        <button type="button" className="btn primary" disabled={pending} onClick={close}>
          {t("common.close")}
        </button>
      }
    />
  );
}
