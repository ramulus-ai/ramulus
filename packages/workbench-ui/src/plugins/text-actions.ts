import type { PluginCatalog, PluginInstallation } from "@ramulus/core";
import type { PluginTarget } from "./connection.ts";

type Scope = Pick<PluginTarget, "session" | "id" | "workspaceId" | "online" | "operator">;

// Only the last successful choice, never the selected text or its result.
// A new session, workspace or installation cannot inherit this shortcut.
const recent = new WeakMap<AbortSignal, string>();

function identity(target: Scope, item: PluginInstallation, actionId: string) {
  return JSON.stringify([target.id, item.installationId, item.installedGeneration ?? item.generation, actionId]);
}

export function rememberTextAction(target: Scope, item: PluginInstallation, actionId: string) {
  if (!target.session.aborted) recent.set(target.session, identity(target, item, actionId));
}

export function textActions(target: Scope, catalog: PluginCatalog) {
  if (
    !target.online ||
    target.session.aborted ||
    !target.operator ||
    !catalog.canManage ||
    !catalog.safeMode ||
    catalog.safeMode.enabled
  )
    return [];
  const last = recent.get(target.session);
  return catalog.items
    .flatMap((item) => {
      if (
        item.workspaceId !== target.workspaceId ||
        item.status !== "active" ||
        item.origin !== "private" ||
        item.entry !== "script" ||
        item.unavailable
      )
        return [];
      return (item.textActions ?? []).flatMap(({ actionId, maxBytes }) =>
        item.actions.includes(actionId) && !item.unavailableActions?.includes(actionId)
          ? [{ item, actionId, maxBytes, preferred: last === identity(target, item, actionId) }]
          : [],
      );
    })
    .sort((a, b) => Number(b.preferred) - Number(a.preferred));
}
