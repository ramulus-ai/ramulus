import { PluginInstallation } from "@ramulus/core";
import type { AutomationBinding } from "./automation.ts";
import type { PluginPackage } from "./catalog.ts";
import type { PluginStore } from "./ports.ts";
import { clearRecent } from "./recent.ts";

/** Called by both uninstall and journal replay inside the same write
 * transaction. Keep a different installation's schedule and history intact. */
export function clearInstallationReferences(
  store: PluginStore,
  workspace: string,
  id: string,
  subjects: readonly string[],
) {
  for (const subject of subjects) clearRecent(store, workspace, subject, id);
  for (const kind of ["automation", "turnHook"] as const) {
    for (const row of store.records(kind, workspace)) {
      if ((row.data as AutomationBinding | null)?.value?.installationId === id)
        store.eraseRecord(workspace, kind, row.id);
    }
  }
}

/** The operator can recover retained data or explicitly install again. No
 * previous grant, pin or approval follows the installation across removal. */
export function removedPackage(pkg: PluginPackage, operator: string, generation: number): PluginPackage {
  const {
    approvalRef: _approval,
    activationRef: _activation,
    activatedAt: _time,
    restoredGeneration: _restore,
    updateScope: _update,
    ...rest
  } = pkg;
  return {
    ...rest,
    subjects: [operator],
    installation: { ...pkg.installation, generation, status: "removed", pinned: false },
  };
}

/** Replay only a committed uninstall newer than the database snapshot. Keep
 * the generation in the history so the next installation cannot inherit a
 * stale lease, approval or rollback target. Never synthesize an identity. */
export function restoreRemoval(
  store: PluginStore,
  workspace: string,
  id: string,
  generation: number,
  owns: (subject: string) => boolean,
) {
  const row = store.record(workspace, "installation", id);
  if (!row) return;
  const pkg = row.data as PluginPackage;
  const item = PluginInstallation.parse(pkg.installation);
  const operator = pkg.subjects.find((id) => (id === "local-operator" || id.startsWith("browser:")) && owns(id));
  if (
    !operator ||
    row.owner !== "*" ||
    item.workspaceId !== workspace ||
    item.installationId !== id ||
    item.origin === "builtin" ||
    item.generation >= generation
  )
    throw Error("state_conflict");

  const data = removedPackage(pkg, operator, generation);
  store.saveRecord({ workspace, kind: "activation", id: `${id}.${generation}`, owner: "*", data }, true);
  store.saveRecord({ ...row, data });
  if (item.origin === "private") store.collectPrograms(workspace, id, Date.now());
  clearInstallationReferences(store, workspace, id, pkg.subjects);
  for (const subject of pkg.subjects) {
    const change = { workspaceId: workspace, resourceId: id, revision: generation };
    if (subject === operator)
      store.notify(subject, { ...change, type: "plugin.installation.changed", status: "removed" });
    else store.notify(subject, { ...change, type: "plugin.access.changed", status: "revoked" });
  }
}
