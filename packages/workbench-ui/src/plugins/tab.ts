import { PLUGIN_HOME, type PluginInstallation } from "@ramulus/core";
import type { ShellApi } from "../shell/api.ts";
import { pluginPreview, storeBuild } from "./channel.ts";
import type { PluginTarget } from "./connection.ts";

// The persisted layout records the exact Host, execution workspace and
// installation lifetime. A label, permission or live view is never in the key.
export function pluginTabKey(target: PluginTarget, item: PluginInstallation) {
  const source = target.sourceHost;
  if (
    storeBuild ||
    !pluginPreview ||
    !source ||
    !target.operator ||
    target.workspaceId === PLUGIN_HOME ||
    target.workspaceId !== item.workspaceId ||
    !item.tab ||
    !item.installedGeneration ||
    item.installedGeneration > item.generation ||
    item.origin !== "private" ||
    item.entry !== "script" ||
    item.view !== "open" ||
    item.actions[0] !== "open" ||
    item.unavailableActions?.includes("open") ||
    item.status !== "active" ||
    item.unavailable
  )
    return null;
  return `plugin:${target.address}:${item.installationId}:${item.installedGeneration}:${encodeURIComponent(source.hostId)}:${encodeURIComponent(source.dataEpoch)}`;
}

export interface PluginTabState {
  title: string;
  // A click can open one view of this exact revision. Never replay the
  // request after a reload, permission change, safe-mode cycle or upgrade.
  request?: {
    session: AbortSignal;
    generation: number;
    digest: string;
    safetyRevision: number | undefined;
  };
}

export function openPluginTab(
  api: Pick<ShellApi, "ui" | "openTab">,
  target: PluginTarget,
  item: PluginInstallation,
  safetyRevision: number | undefined,
) {
  const key = pluginTabKey(target, item);
  if (!key || !target.online || target.session.aborted) return;
  const entry: PluginTabState = { title: item.title };
  if (!item.selectionActions?.includes("open"))
    entry.request = { session: target.session, generation: item.generation, digest: item.digest, safetyRevision };
  api.ui.getState().set((s) => ({ pluginTabs: { ...s.pluginTabs, [key]: entry } }));
  api.openTab(key, { dest: "workbench", forceWorkspace: true });
}
