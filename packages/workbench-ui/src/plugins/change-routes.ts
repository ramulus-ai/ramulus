import { boundedJson, type PluginChangeSlot, type PluginInstallation, storeRanking } from "@ramulus/core";
import type { T } from "../i18n.tsx";

export type ChangeScope = { slot: "workspace.panel" } | { slot: "selection" | "conversation.result"; paths: string[] };

export type ChangeRoute = {
  scope: ChangeScope;
  action: string;
  review: boolean;
};

export function changeScope(slot: PluginChangeSlot, paths?: readonly string[]): ChangeScope | null {
  if (slot === "workspace.panel") return paths === undefined ? { slot } : null;
  if (!paths?.length) return null;
  const unique = [...new Set(paths)];
  if (unique.length > 1000 || !boundedJson(unique, 2, 1001, 128 * 1024)) return null;
  for (const path of unique) {
    if (
      !path ||
      path.length > 4096 ||
      path.includes("\\") ||
      /^[A-Za-z]:/.test(path) ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      return null;
  }
  return { slot, paths: unique };
}

export function changeRoutes(
  item: PluginInstallation,
  workspaceId: string,
  scope: ChangeScope,
  options: { operator: boolean; paused: boolean; store: boolean },
): ChangeRoute[] {
  if (item.workspaceId !== workspaceId || item.status !== "active" || item.unavailable) return [];
  const builtin = storeRanking(item, workspaceId);
  if (!builtin && (options.store || item.origin === "builtin" || options.paused)) return [];
  const routes: ChangeRoute[] = [];
  const action = item.actions[0];
  if (
    action &&
    !item.unavailableActions?.includes(action) &&
    !item.selectionActions?.includes(action) &&
    (builtin || item.changeSlots?.includes(scope.slot)) &&
    (!item.entry || (item.view === "open" && action === "open"))
  )
    routes.push({ scope, action, review: false });
  if (options.operator && item.entry === "script" && item.origin === "private" && scope.slot === "selection") {
    for (const id of item.actions)
      if (!item.unavailableActions?.includes(id) && item.selectionActions?.includes(id))
        routes.push({ scope, action: id, review: true });
  }
  return routes;
}

/** An upgrade may keep its dialog. A reinstall cannot inherit a selection
 * or interactive controls, even when the Host reuses the installation ID. */
export function samePluginInstallation(a: PluginInstallation, b: PluginInstallation) {
  if (a.workspaceId !== b.workspaceId || a.origin !== b.origin || a.installationId !== b.installationId) return false;
  if (a.installedGeneration === undefined && b.installedGeneration === undefined) return true;
  return (
    a.installedGeneration === b.installedGeneration &&
    a.installedGeneration !== undefined &&
    a.installedGeneration > 0 &&
    a.installedGeneration <= Math.min(a.generation, b.generation)
  );
}

export function panelIdentity(item: PluginInstallation) {
  const action = item.actions[0];
  const installed = item.installedGeneration ?? (item.origin === "builtin" ? 1 : undefined);
  if (!action || !installed || installed > item.generation) return null;
  return [item.origin, item.installationId, installed, action].join("/");
}

export function pluginCopyId(installationId: string) {
  return installationId.slice(-8);
}

/** Credit is public display data. Commands always use the full installation ID and generation. */
export function pluginSourceLabel(t: T, item: PluginInstallation, includeCopy = true) {
  if (item.origin === "builtin") return t("library.suite.builtinTag");
  const source = item.sourceCredit ? pluginCreditLabel(t, item.sourceCredit) : t("plugins.privateScript");
  return includeCopy ? [source, pluginCopyId(item.installationId)].join(" · ") : source;
}

export function pluginCreditLabel(t: T, credit: NonNullable<PluginInstallation["sourceCredit"]>) {
  const source =
    credit.kind === "registry"
      ? [t("plugins.provenance.registry"), credit.attribution]
      : [t("plugins.provenance.author"), credit.repository];
  if (credit.adapted) source.push(t("plugins.provenance.adapted"));
  return source.join(" · ");
}

export function textActionLabel(t: T, item: PluginInstallation, actionId: string) {
  return [actionId, pluginSourceLabel(t, item)].join(" · ");
}
