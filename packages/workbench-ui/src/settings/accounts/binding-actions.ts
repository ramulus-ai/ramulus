import { cacheScopeKey, type HostClient, HostRequestError, readBindingConflict } from "@ramulus/client";
import {
  type AccountPool,
  type AgentProfile,
  type ExecutorBinding,
  type ExecutorBindingScope,
  type ExecutorBindingTarget,
  type ExecutorInfo,
  type HostCredential,
  type Project,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { bindingConflictText } from "@ramulus/i18n/runtime";
import { createElement } from "react";
import { formatUserError } from "../../errors.ts";
import type { T } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { accountOwner, reviewStorage } from "../../workbench/model/account-owner.ts";
import { bindingReviews, PendingBindingReview, type ReviewedBinding, reviewBindingChange } from "./binding-review.ts";

interface BindingContext {
  api: ShellApi;
  targetClient: HostClient;
  executors: readonly ExecutorInfo[];
  bindings: readonly ExecutorBinding[];
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  pools: readonly Pick<AccountPool, "id" | "name">[];
  projects: readonly Project[];
  workspaces: readonly Workspace[];
}

export function bindingError(error: unknown, t: T) {
  if (error instanceof PendingBindingReview) return t("accountAction.checkChange", { id: error.commandId });
  if (error instanceof HostRequestError && error.code === "account_review_storage")
    return t("accountAction.storageUnavailable");
  if (error instanceof HostRequestError && error.code === "account_review_unsupported")
    return t("accountChoice.upgrade");
  const conflict = readBindingConflict(error);
  if (conflict) {
    const { title, lines } = bindingConflictText(t, conflict);
    return [title, ...lines].join("\n");
  }
  if (error instanceof HostRequestError && error.status === 409) return t("accountChoice.drift");
  return formatUserError(error, t);
}

export function bindingActions(context: BindingContext) {
  const { api, targetClient, executors, bindings, profiles, credentials, pools, projects, workspaces } = context;
  const { t, overlays, host } = api;
  const client = targetClient.bindings;
  const original = accountOwner(host, targetClient);
  const authority = original?.authority;
  const receipts = authority && client ? bindingReviews(client, authority) : undefined;
  const generation = receipts?.generation;
  const assertCurrent = () => {
    const current = accountOwner(host, targetClient);
    if (!current || current.authority !== authority || receipts?.generation !== generation)
      throw new HostRequestError(409, "account_authority_changed", "Host authorization changed");
    return current;
  };
  const storage = original && reviewStorage(host, original);
  function restore() {
    if (!storage || !receipts) return;
    return receipts.restore(storage.cache, storage.scope, assertCurrent);
  }
  const executorInfo = (id: string) => executors.find((item) => unscopeIdentifier(item.id) === id);
  const supportsReview = (executor?: ExecutorInfo) =>
    Boolean(client?.review && executor?.accountRoutingVersion && executor.accountLifecycle?.reviewedBindings);
  const supported = (id: string) => Boolean(original && supportsReview(executorInfo(id)));
  const scopeName = (scope: ExecutorBindingScope) => {
    if (scope.kind === "executor_default") return t("perm.source.executor");
    const name =
      scope.kind === "project"
        ? projects.find((item) => item.id === scope.projectId)?.name
        : workspaces.find((item) => item.id === scope.workspaceId)?.name;
    return [t(scope.kind === "project" ? "history.seg.project" : "history.seg.workspace"), name]
      .filter(Boolean)
      .join(" · ");
  };
  const bindingName = (target?: ExecutorBindingTarget) => {
    if (!target || target.kind === "native_default") return t("accounts.poolMemberNativeDefault");
    if (target.kind === "account_pool")
      return pools.find((item) => item.id === target.poolId)?.name ?? t("accountChoice.unknown");
    if (target.kind === "host_credential")
      return credentials.find((item) => item.id === target.credentialId)?.label ?? t("accountChoice.unknown");
    if (target.kind === "isolated_profile")
      return profiles.find((item) => item.id === target.profileId)?.name ?? t("accountChoice.unknown");
    return t("accountChoice.sharedLogin");
  };

  function assertReviewCurrent(executor: string) {
    const owner = assertCurrent();
    const { state } = owner;
    const current = reviewStorage(host, owner);
    if (
      !storage ||
      !current ||
      current.cache !== storage.cache ||
      cacheScopeKey(current.scope) !== cacheScopeKey(storage.scope)
    )
      throw new HostRequestError(503, "account_review_storage", "Binding review storage unavailable");
    const latest = state.executors.find((item) => unscopeIdentifier(item.id) === executor);
    if (!supportsReview(latest))
      throw new HostRequestError(409, "account_review_unsupported", "Reviewed bindings are unavailable");
    return state;
  }

  async function review(
    executor: string,
    selected: ExecutorBindingScope,
    target: ExecutorBindingTarget | null,
    isActive: () => boolean = () => true,
    beforeApply?: () => Promise<boolean>,
  ) {
    if (!client || !supported(executor))
      throw new HostRequestError(409, "account_review_unsupported", "Reviewed bindings are unavailable");
    assertCurrent();
    await restore();
    if (!isActive()) return;
    const current = assertCurrent();
    // Menu options can carry presentation fields. Send only the canonical scope.
    const scope: ExecutorBindingScope =
      selected.kind === "project"
        ? { kind: "project", projectId: selected.projectId }
        : selected.kind === "workspace"
          ? { kind: "workspace", workspaceId: selected.workspaceId }
          : { kind: "executor_default" };
    // A pool wizard can stay open across a conflict. Re-review the latest binding before assigning it.
    // Removal stays pinned to the exact row the operator selected.
    const rows = target ? (current.state.executorBindings ?? bindings) : bindings;
    const before = rows.find(
      (item) => item.executor === executor && JSON.stringify(item.scope) === JSON.stringify(scope),
    );
    return reviewBindingChange(
      client,
      executor,
      scope,
      before,
      target,
      async (preview) => {
        if (!isActive()) return false;
        const from = preview.binding?.inheritAuth ? preview.inherited : (preview.binding ?? preview.inherited);
        const to = target ?? preview.inherited?.target;
        const unaffected = rows.filter((item) => {
          const child = item.scope;
          if (item.inheritAuth || item.executor !== executor || item === before || child.kind === "executor_default")
            return false;
          return (
            scope.kind === "executor_default" ||
            (scope.kind === "project" &&
              child.kind === "workspace" &&
              workspaces.some((entry) => entry.id === child.workspaceId && entry.projectId === scope.projectId))
          );
        });
        const confirmed = await overlays.confirm({
          title: `${bindingName(from?.target)} → ${bindingName(to)}`,
          body: [
            t("accountChoice.impact", { scope: scopeName(scope), executor: executorInfo(executor)?.name ?? executor }),
            to?.kind === "host_credential" &&
              (credentials.find((c) => c.id === to.credentialId)?.kind === "custom_gateway"
                ? t("accountChoice.gateway")
                : t("accountChoice.cost")),
            (preview.binding?.customBinary || preview.binding?.environmentKeys.length) && t("accountAction.keepLaunch"),
            unaffected.length > 0 &&
              t("accountChoice.unchanged", { scopes: unaffected.map((item) => scopeName(item.scope)).join(" · ") }),
          ]
            .filter(Boolean)
            .join("\n"),
          ok: target ? t("common.save") : t("accountChoice.inherit"),
          focusCancel: true,
        });
        if (!confirmed || !isActive()) return false;
        if (beforeApply && !(await beforeApply())) return false;
        return isActive();
      },
      () => assertReviewCurrent(executor),
      authority,
    );
  }

  function report(error: unknown) {
    const conflict = readBindingConflict(error);
    if (conflict) {
      try {
        assertCurrent();
      } catch (changed) {
        overlays.toast(bindingError(changed, t), { kind: "err" });
        return;
      }
      const { title, lines } = bindingConflictText(t, conflict);
      overlays.dialog(
        () => lines.map((line, index) => createElement("p", { key: conflict.changes[index - 1]?.field ?? line }, line)),
        { title },
      );
      return;
    }
    overlays.toast(bindingError(error, t), {
      kind: "err",
      ...(error instanceof PendingBindingReview &&
        (error.record.request ? client?.recoverReview : client?.confirmReview) && {
          action: {
            label: t("accountAction.checkReceipt"),
            run: () => void check(error),
          },
        }),
    });
  }
  async function check(pending: PendingBindingReview) {
    try {
      const result = await pending.recover();
      saved(result, t("accountAction.confirmed"));
    } catch (error) {
      report(error);
    }
  }
  function saved(result: ReviewedBinding, message = t("set.saved")) {
    const undo = result.undo;
    overlays.toast(message, {
      kind: "ok",
      ...(undo && {
        action: {
          label: t("common.undo"),
          run: () => {
            void undo()
              .then((reverted) => {
                if (reverted) saved(reverted);
              })
              .catch(report);
          },
        },
      }),
    });
  }
  async function change(executor: string, scope: ExecutorBindingScope, target: ExecutorBindingTarget | null) {
    try {
      const result = await review(executor, scope, target);
      if (result) saved(result);
    } catch (error) {
      report(error);
    }
  }
  return {
    supported,
    review,
    change,
    saved,
    bindingName,
    receipts,
    restore,
    check,
    client,
    assertReviewCurrent,
    scopeName,
  };
}
