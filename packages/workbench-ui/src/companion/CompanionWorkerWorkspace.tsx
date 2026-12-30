import {
  type CompanionSummary,
  type CompanionWorkerSession,
  type CompanionWorkerWorkspaceRef,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { useMemo } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { graphKey } from "../workbench/keys.ts";
import { CompanionTabButton } from "./CompanionTabButton.tsx";
import { companionProjectWorkspaces } from "./companion-workspaces-model.ts";
import { companionMatterDropKey, companionWorkspaceKey, openCompanionViewTab } from "./keys.ts";

export function useWorkerWorkspaces(owner: CompanionSummary | null) {
  const workspaces = useHostTree((s) => s.workspaces);
  const hostId = owner?.hostId;
  const companionId = owner?.companionId;
  return useMemo(() => {
    const index = new Map<string, Workspace>();
    if (hostId && companionId) {
      for (const ws of companionProjectWorkspaces(workspaces, hostId, companionId)) {
        index.set(unscopeIdentifier(ws.id), ws);
      }
    }
    return index;
  }, [workspaces, hostId, companionId]);
}

// Retain the Host's local ID and an optional label, never a client-specific
// source prefix or an absolute path from the operator's machine.
export function workerWorkspaceRef(ws: Workspace): CompanionWorkerWorkspaceRef {
  return {
    workspaceId: unscopeIdentifier(ws.id),
    ...(ws.branch && ws.branch.length <= 240 ? { branch: ws.branch } : {}),
  };
}

export function WorkerWorkspaceLink({
  companionId,
  reference,
  workspaces,
}: {
  companionId: string;
  reference: CompanionWorkerWorkspaceRef;
  workspaces: ReadonlyMap<string, Workspace>;
}) {
  const t = useT();
  const api = useShell();
  const tier = useFormTier();
  const ws = workspaces.get(reference.workspaceId);
  const available = ws && !ws.unavailable;
  const name = ws?.name ?? reference.branch ?? reference.path ?? reference.workspaceId;
  const label = t("companion.worker.readonlyWorkspace");
  const title = [label, name, ws?.branch !== name && ws?.branch, ws?.path, !available && t("ws.unavailableTag")]
    .filter(Boolean)
    .join(" · ");
  const content = (
    <>
      <Icon name={ws?.git || reference.branch ? "branch" : "folder"} cls="xs" />
      <span className="ell">{name}</span>
      <span className="companion-worker-access">{available ? label : t("ws.unavailableTag")}</span>
      {available ? <Icon name="arrowDiag" cls="xs" /> : null}
    </>
  );
  if (!available)
    return (
      <span className="companion-worker-ref" title={title}>
        {content}
      </span>
    );
  const key = companionWorkspaceKey(companionId, ws.id);
  return (
    <CompanionTabButton
      tabKey={key}
      dragTitle={name}
      className="companion-worker-ref"
      data-tip={title}
      onClick={() => {
        api.openTab(key, { dest: "companion", beside: true });
        if (tier === "mobile" || tier === "medium-sheet") api.setRight(false);
      }}
    >
      {content}
    </CompanionTabButton>
  );
}

/** A Worker is not an Agent. Route to the owning matter or graph and
 * reveal standalone tasks in Work, where their real controls live. */
export function workerDestination(api: ShellApi, worker: CompanionWorkerSession, overlay: boolean) {
  const { companionId, matterId, coordinationId, workerId } = worker;
  const tabKey = matterId
    ? companionMatterDropKey(companionId, matterId, workerId)
    : coordinationId
      ? graphKey(coordinationId)
      : undefined;
  return {
    tabKey,
    open: () => {
      if (matterId) {
        api.ui.getState().set(() => ({ companionWorkerTarget: { companionId, matterId, workerId } }));
        openCompanionViewTab(api, "matters", { companionId, matterSlug: matterId });
      } else if (tabKey) api.openTab(tabKey, { dest: "companion", beside: true });
      else {
        api.ui.getState().set(() => ({ companionWorkerTarget: { companionId, workerId } }));
        api.setRtab("work");
        return;
      }
      if (overlay) api.setRight(false);
    },
  };
}
