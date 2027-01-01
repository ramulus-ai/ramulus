import { type HostStore, newCommandId } from "@ramulus/client";
import type { CommandOf, Receipt, WorktreeSparsePlan } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { runCommand } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { worktreePackageDirectory } from "../state/worktree-draft.ts";
import { termKey } from "./keys.ts";

type InstallCommand = CommandOf<"worktree.deps.install" | "worktree.deps.prepare">;
const reviewLabels = {
  review: "wt.scope.review",
  cache_miss: "wt.scope.cacheMiss",
  custom_config: "wt.scope.customConfig",
  existing_modules: "wt.scope.existingModules",
} as const;
export type InstallIssue = "failed" | "blocked" | keyof typeof reviewLabels;
type InstallResult = "done" | "unknown" | InstallIssue;
type Status = "idle" | "running" | InstallResult;

export function installIssueLabel(issue: InstallIssue) {
  if (issue === "blocked") return "wt.scope.blocked";
  if (issue === "failed") return "wt.scope.installFailed";
  return reviewLabels[issue];
}

export function confirmWorktreeInstall(api: ShellApi, command: string) {
  return api.overlays.confirm({
    title: api.t("wt.scope.install"),
    body: (
      <>
        <div>{api.t("wt.scope.trust")}</div>
        <code className="wt-install-cmd">{command}</code>
      </>
    ),
    ok: api.t("wt.scope.install"),
  });
}

export function prepareWorktreeCommand(
  workspaceId: string,
  commit: string,
  packages: string[],
): CommandOf<"worktree.deps.prepare"> {
  return {
    type: "worktree.deps.prepare",
    commandId: newCommandId(),
    workspaceId,
    commit,
    packages: packages.map(worktreePackageDirectory),
  };
}

export function worktreeInstallCommand(
  workspaceId: string,
  commit: string,
  packages: string[],
): CommandOf<"worktree.deps.install"> {
  return {
    type: "worktree.deps.install",
    commandId: newCommandId(),
    workspaceId,
    commit,
    packages: packages.map(worktreePackageDirectory),
    offline: false,
    ignoreScripts: false,
  };
}

/** A launch receipt alone does not prove the checkout is ready. On reconnect,
 * look up the exact request and observe the same terminal without restarting it. */
export async function runWorktreeInstall(
  host: HostStore,
  command: InstallCommand,
  signal: AbortSignal,
  mode: "start" | "recover",
  onTerminal?: (id: string) => void,
): Promise<InstallResult> {
  const { type, commandId, ...input } = command;
  try {
    let receipt: Receipt | null;
    if (mode === "recover") {
      receipt = (await host.recoverReceipt?.(command, signal)) ?? null;
    } else {
      const result = await runCommand(host, type, input, commandId);
      if (!result.receipt && result.error && !result.transportUnknown) return "failed";
      receipt = result.receipt;
    }
    if (signal.aborted || !receipt || receipt.commandId !== commandId || receipt.error?.code === "outcome_unknown")
      return "unknown";
    if (receipt.status !== "accepted") {
      return receipt.error?.code === "dependency_install_blocked" ||
        receipt.error?.code === "dependency_revision_changed"
        ? "blocked"
        : "failed";
    }
    if (type === "worktree.deps.prepare") {
      if (receipt.result?.workspaceId !== input.workspaceId || receipt.result.commit !== input.commit) return "unknown";
      if (receipt.result.status === "review_required") {
        const reason = receipt.result.reason;
        if (reason === "verification_failed") return "blocked";
        return reason === "cache_miss" || reason === "custom_config" || reason === "existing_modules"
          ? reason
          : "review";
      }
      if (receipt.result.status !== "prepared" && receipt.result.status !== "reused") return "unknown";
      const check = await host.client.worktreeDependencies?.(input.workspaceId, input.packages, signal);
      if (!check || signal.aborted) return "unknown";
      return check.commit === input.commit && (check.status === "links_verified" || check.status === "no_local_links")
        ? "done"
        : "blocked";
    }
    if (
      "onlyIfMissing" in input &&
      input.onlyIfMissing &&
      receipt.result?.status === "links_verified" &&
      receipt.result.workspaceId === input.workspaceId &&
      receipt.result.commit === input.commit
    )
      return "done";
    const id = receipt.result?.terminalId;
    if (!id || receipt.result?.workspaceId !== input.workspaceId || receipt.result.commit !== input.commit)
      return "unknown";
    onTerminal?.(id);
    for await (const message of host.client.streamTerminal(id, signal)) {
      if (signal.aborted) return "unknown";
      if (message.type !== "exit") continue;
      if (message.exitCode !== 0) return message.exitCode == null ? "unknown" : "failed";
      const checked = await host.client.worktreeDependencies?.(input.workspaceId, input.packages, signal);
      if (signal.aborted || !checked) return "unknown";
      return checked.commit === input.commit &&
        (checked.status === "links_verified" ||
          (!("onlyIfMissing" in input && input.onlyIfMissing) && checked.status === "no_local_links"))
        ? "done"
        : "blocked";
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

export function WorktreeInstall({
  workspaceId,
  plan,
  close,
  onPending,
  onlyIfMissing,
}: {
  workspaceId: string;
  plan: WorktreeSparsePlan;
  close: () => void;
  onPending: (pending: boolean) => void;
  onlyIfMissing?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const [status, setStatus] = useState<Status>("idle");
  const [terminal, setTerminal] = useState<string | null>(null);
  const request = useRef<InstallCommand | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => () => lifetime.current?.abort(), []);
  const source = api.host.directory?.sourceForWorkspace(workspaceId);
  if (!plan.install || (source?.capabilities && !source.capabilities.includes("operate"))) return null;
  const start = async () => {
    if (!plan.install || lifetime.current || status === "done") return;
    const recover = status === "unknown";
    const controller = new AbortController();
    lifetime.current = controller;
    const { signal } = controller;
    try {
      if (status === "idle") {
        request.current = prepareWorktreeCommand(workspaceId, plan.commit, plan.targets);
      } else if (!recover) {
        if (!(await confirmWorktreeInstall(api, plan.install.command)) || signal.aborted) return;
        request.current = {
          ...worktreeInstallCommand(workspaceId, plan.commit, plan.targets),
          ...(onlyIfMissing ? { onlyIfMissing: true } : {}),
        };
        setTerminal(null);
      }
      if (!request.current) return;
      setStatus("running");
      onPending(true);
      const outcome = await runWorktreeInstall(
        api.host,
        request.current,
        signal,
        recover ? "recover" : "start",
        setTerminal,
      );
      if (signal.aborted) return;
      setStatus(outcome);
      onPending(outcome === "unknown");
    } finally {
      lifetime.current = null;
    }
  };
  const messages = {
    idle: onlyIfMissing ? t("wt.expand.missing") : "",
    running: t("wt.scope.installing"),
    done: t(onlyIfMissing ? "wt.expand.verified" : "wt.scope.installed"),
    unknown: t("wt.scope.unknown"),
  };
  const message =
    status === "idle" || status === "running" || status === "done" || status === "unknown"
      ? messages[status]
      : t(installIssueLabel(status));
  return (
    <div className="wt-install" role="status">
      {status === "running" && <span className="spin" />}
      {status === "done" && <Icon name="check" cls="sm" />}
      {message && <span>{message}</span>}
      {status !== "blocked" && status !== "running" && status !== "done" && (
        <button type="button" className="btn sm" onClick={() => void start()}>
          {status === "idle" && <Icon name="download" cls="xs" />}
          {status === "unknown"
            ? t("orch.reconcileTask")
            : status === "failed"
              ? t("common.retry")
              : t("wt.scope.install")}
        </button>
      )}
      {terminal && status !== "done" && (
        <button
          type="button"
          className="btn sm ghost"
          onClick={() => {
            const local = Object.entries(api.ui.getState().terms).find(([, tab]) => tab.terminalId === terminal)?.[0];
            close();
            api.openTab(termKey(local ?? terminal), { dest: "workbench" });
          }}
        >
          {t("wt.bootstrap.openTerminal")}
        </button>
      )}
    </div>
  );
}
