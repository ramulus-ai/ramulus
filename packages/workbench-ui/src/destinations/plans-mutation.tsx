import { type HostStore, newCommandId } from "@ramulus/client";
import type { Receipt } from "@ramulus/core";
import { useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { type PlanCommand, type PlanSubmission, useUi, useUiStore } from "../state/ui-store.ts";

type WithoutId<T> = T extends unknown ? Omit<T, "commandId"> : never;
export type PlanInput = WithoutId<PlanCommand>;

/**
 * Returns whether the active client can manage automations and resolve runs in a Workspace.
 * Local Host workspaces and paired remote Host workspaces carrying `operate` capability are allowed.
 */
export function canManagePlansWorkspace(host: HostStore, workspaceId: string): boolean {
  if (host.directory) {
    const source = host.directory.sourceForWorkspace(workspaceId);
    if (!source) return false;
    if (source.local || !source.capabilities) return true;
    return source.capabilities.includes("operate");
  }
  if (host.canWriteWorkspace) return host.canWriteWorkspace(workspaceId);
  return host.isLocalWorkspace?.(workspaceId) ?? true;
}

interface PlanSubject {
  workspaceId: string;
  title: string;
  key: string;
}

export function usePlanMutation(host: HostStore, subject: PlanSubject, onReceipt?: (receipt: Receipt) => void) {
  const ui = useUiStore();
  const { key, workspaceId, title } = subject;
  const live = useHostTree((state) => (host.connectionForWorkspace?.(workspaceId) ?? state.connection) === "live");
  const pending = useUi((state) => state.planSubmissions[key]);
  const busy = pending?.sending ?? false;
  const uncertain = busy ? null : (pending?.command ?? null);
  const [failure, setFailure] = useState<{ message: string; receipt: Receipt | null } | null>(null);
  const [unrecorded, setUnrecorded] = useState(false);

  function remember(submission: PlanSubmission | null) {
    ui.getState().set((state) => {
      const planSubmissions = { ...state.planSubmissions };
      if (submission) planSubmissions[key] = submission;
      else delete planSubmissions[key];
      return { planSubmissions };
    });
  }

  function connected() {
    return (host.connectionForWorkspace?.(workspaceId) ?? host.getState().connection) === "live";
  }

  async function submit(input?: PlanInput) {
    const existing = ui.getState().planSubmissions[key];
    if (!connected() || existing?.sending || (input && existing)) return;
    const command = input ? { ...input, commandId: newCommandId() } : existing?.command;
    if (!command) return;
    remember({ workspaceId, title, command, sending: true });
    setUnrecorded(false);
    setFailure(null);
    const { type, commandId, ...payload } = command;
    const result = await runCommand(host, type, payload, commandId);
    remember(
      result.transportUnknown || (existing && !result.receipt) ? { workspaceId, title, command, sending: false } : null,
    );
    if (result.error) setFailure({ message: result.error, receipt: result.receipt });
    if (result.receipt) onReceipt?.(result.receipt);
  }

  async function checkReceipt() {
    const original = ui.getState().planSubmissions[key];
    if (!connected() || !original || original.sending) return;
    if (!host.recoverReceipt) {
      setUnrecorded(true);
      return;
    }
    remember({ ...original, sending: true });
    let receipt: Receipt | null;
    try {
      receipt = await host.recoverReceipt(original.command);
    } catch (error) {
      remember(original);
      setFailure({ message: formatUserError(error), receipt: null });
      return;
    }
    if (!receipt) {
      setUnrecorded(true);
      remember(original);
      return;
    }
    remember(null);
    setFailure(
      receipt.status === "rejected" ? { message: formatUserError(receipt.error ?? receipt.status), receipt } : null,
    );
    onReceipt?.(receipt);
  }

  return {
    live,
    busy,
    failure,
    uncertain,
    unrecorded,
    locked: !live || !!pending,
    submit,
    checkReceipt,
    setFailure,
  };
}

export function PlanMutationStatus({ mutation }: { mutation: ReturnType<typeof usePlanMutation> }) {
  const t = useT();
  if (!mutation.failure && !mutation.uncertain && !mutation.busy) return null;
  return (
    <div className={mutation.busy ? "notice" : "notice err"} role="status">
      <span>
        {mutation.busy
          ? t("plans.waitingReceipt")
          : mutation.unrecorded
            ? t("plans.missingReceipt")
            : (mutation.failure?.message ?? t("plans.unconfirmedReceipt"))}
      </span>
      {mutation.uncertain && (
        <button
          type="button"
          className="btn sm"
          disabled={mutation.busy || !mutation.live}
          onClick={() => void (mutation.unrecorded ? mutation.submit() : mutation.checkReceipt())}
        >
          {t(mutation.unrecorded ? "plans.resubmit" : "plans.checkResult")}
        </button>
      )}
    </div>
  );
}
