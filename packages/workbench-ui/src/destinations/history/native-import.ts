import { newCommandId } from "@ramulus/client";
import type { CommandOf, NativeSessionSummary, Receipt } from "@ramulus/core";
import type { ShellApi } from "../../shell/api.ts";
import { agentKey } from "../../workbench/keys.ts";
import { useHistoryUi } from "./store.ts";

export type NativeHistoryImport = CommandOf<"agent.importNativeSession">;

export function nativeSessionImport(
  session: NativeSessionSummary,
  workspaceId: string,
  fallbackCwd?: string | null,
): NativeHistoryImport {
  const sourceCwd = session.cwd ?? fallbackCwd ?? null;
  return {
    type: "agent.importNativeSession",
    commandId: newCommandId(),
    workspaceId,
    nativeRef: { executor: session.executor, nativeId: session.nativeId },
    title: session.title,
    permissionMode: "auto",
    restoreIfArchived: true,
    ...(sourceCwd ? { sourceCwd } : {}),
  };
}

export function openImportedHistorySession(api: ShellApi, receipt: Receipt | null, close?: () => void): boolean {
  const agentId = receipt?.status === "accepted" ? receipt.result?.agentId : null;
  if (!agentId) return false;
  const existed = receipt?.result?.alreadyExisted === "true";
  useHistoryUi.getState().bumpRefresh();
  close?.();
  api.overlays.toast(api.t(existed ? "history.preview.alreadyImported" : "history.preview.imported"), { kind: "ok" });
  api.openTab(agentKey(agentId), { dest: "workbench" });
  return true;
}
