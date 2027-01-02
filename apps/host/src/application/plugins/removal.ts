import { PluginDraft, PluginInstallation } from "@ramulus/core";
import type { AutomationBinding } from "./automation.ts";
import type { PluginPackage } from "./catalog.ts";
import type { PluginStore, PluginUpdate } from "./ports.ts";
import { clearRecent } from "./recent.ts";

/** Revoke stored execution grants before publishing a new generation. Only
 * the workspace taking part in a reviewed Bun swap may keep its worker. */
export function retireExecutionGrants(store: PluginStore, next?: PluginInstallation, preserveTrust?: string) {
  const installation = next?.installationId;
  const retire = new Set<string>();
  const revoked = new Map<string, Set<string>>();
  for (const kind of ["hostTrust", "toolAccess", "deviceAccess"] as const) {
    for (const row of store.records(kind, undefined, installation)) {
      // The storage filter is a prefix. Never revoke a similarly named plugin.
      if (installation !== undefined && row.id !== installation) continue;
      // A reviewed swap retains the worker, but clears its old Agent list.
      // Safe mode already broadcasts a single Host-wide revocation.
      if (next && row.owner === "local-operator") {
        const decision = row.data as { agents?: string[]; grants?: { agent: string }[]; devices?: string[] } | null;
        if (kind === "deviceAccess" && Array.isArray(decision?.devices)) {
          for (const device of decision.devices)
            store.notify(
              device,
              {
                type: "plugin.access.changed",
                workspaceId: row.workspace,
                resourceId: "workspace",
                status: "revoked",
                revision: next.generation,
              },
              false,
            );
        }
        // A legacy installation-wide list is only useful for invalidation.
        const grants = decision?.grants ?? (kind === "hostTrust" ? decision?.agents : undefined);
        if (Array.isArray(grants)) {
          const agents = revoked.get(row.workspace) ?? new Set<string>();
          for (const grant of grants) {
            const id = typeof grant === "string" ? grant : grant?.agent;
            if (typeof id === "string" && id) agents.add(id);
          }
          revoked.set(row.workspace, agents);
        }
      }
      if (kind === "hostTrust") {
        if (row.workspace === preserveTrust) continue;
        retire.add(row.workspace);
      }
      store.eraseRecord(row.workspace, kind, row.id);
    }
  }
  // The installation event wakes all streams, but only members receive it.
  // Persist one private invalidation per recipient in the same transaction.
  if (!next) return retire;
  for (const [workspaceId, agents] of revoked) {
    const update: PluginUpdate = {
      type: "plugin.access.changed",
      status: "revoked",
      workspaceId,
      resourceId: next.installationId,
      revision: next.generation,
    };
    for (const agent of agents) store.notify(`agent:${agent}`, update, false);
  }
  return retire;
}

/** Called by both uninstall and journal replay inside the same write
 * transaction. Keep a different installation's schedule and history intact. */
export function clearInstallationReferences(
  store: PluginStore,
  _workspace: string,
  id: string,
  subjects: readonly string[],
) {
  for (const subject of subjects) clearRecent(store, subject, id);
  for (const kind of ["automation", "turnHook"] as const) {
    for (const row of store.records(kind)) {
      if ((row.data as AutomationBinding | null)?.value?.installationId === id)
        store.eraseRecord(row.workspace, kind, row.id);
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
    retainedDraft: _retainedDraft,
    ...rest
  } = pkg;
  return {
    ...rest,
    subjects: [operator],
    installation: { ...pkg.installation, generation, status: "removed", pinned: false },
  };
}

/** A backup can already contain the uninstall, but predate a later deletion. */
export function clearRetainedDraft(store: PluginStore, workspace: string, id: string, generation: number) {
  const row = store.record(workspace, "installation", id);
  if (!row) return;
  const pkg = row.data as PluginPackage;
  if (pkg.installation.generation !== generation || pkg.installation.status !== "removed" || !pkg.retainedDraft) return;
  const { retainedDraft: _retainedDraft, ...data } = pkg;
  store.saveRecord({ ...row, data });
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
  retained?: (operator: string, draftOwner: string) => boolean,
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
  if (retained && store.totalDataBytes(id) > 0) {
    const draft = store.record(workspace, "draft", id);
    if (draft?.owner.startsWith("agent:") && retained(operator, draft.owner)) {
      // The stored draft also carries Host-only build and session metadata.
      const head = PluginDraft.strip().safeParse(draft.data).data;
      if (head?.draftId === id && head.workspaceId === workspace && head.revision > 0)
        data.retainedDraft = { owner: draft.owner, operator };
    }
  }
  store.saveRecord({ workspace, kind: "activation", id: `${id}.${generation}`, owner: "*", data }, true);
  store.saveRecord({ ...row, data });
  if (item.origin === "private") store.collectPrograms(workspace, id, Date.now());
  retireExecutionGrants(store, data.installation);
  clearInstallationReferences(store, workspace, id, pkg.subjects);
  for (const subject of pkg.subjects) {
    const change = { workspaceId: workspace, resourceId: id, revision: generation };
    if (subject === operator)
      store.notify(subject, { ...change, type: "plugin.installation.changed", status: "removed" });
    else store.notify(subject, { ...change, type: "plugin.access.changed", status: "revoked" }, true);
  }
}
