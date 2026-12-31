import { type PluginAction, PluginPrivateState } from "@ramulus/core";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import { reject } from "./context.ts";
import type { PluginStore } from "./ports.ts";

// All private data in this namespace is restricted to the same local operator.
// The guest can only see declared keys, never a storage handle or other namespaces.
export type StateSnapshot = { values: PluginPrivateState; revisions: Map<string, number> };
function storageId(pkg: PluginPackage, name: string) {
  const keys = pkg.script?.stateKeys;
  return keys && Object.hasOwn(keys, name) ? (keys[name] ?? name) : name;
}
function address(pkg: PluginPackage, subject: string, key: string) {
  return {
    workspace: pkg.installation.workspaceId,
    installation: pkg.installation.installationId,
    subject,
    key: `private.1.${storageId(pkg, key)}`,
  };
}
export function hasPrivateState(pkg: PluginPackage) {
  return !!pkg.script?.actions.some((a) => pkg.installation.actions.includes(a.id) && a.uses.includes("state.read"));
}
export function stateCompatible(previous: PluginPackage, next: PluginPackage) {
  const to = next.script?.state ?? {};
  const byId = new Map(Object.entries(to).map(([key, value]) => [storageId(next, key), typeof value]));
  return Object.entries(previous.script?.state ?? {}).every(([key, value]) => {
    const id = storageId(previous, key);
    return byId.get(id) === typeof value && (!Object.hasOwn(to, key) || storageId(next, key) === id);
  });
}

/** A storage ID always keeps its type. A replacement field can use a
 * separate ID so both generations can write without converting old values. */
export function canShareState(previous: PluginPackage, next: PluginPackage) {
  const fields = new Map(
    Object.entries(previous.script?.state ?? {}).map(([name, value]) => [storageId(previous, name), typeof value]),
  );
  return Object.entries(next.script?.state ?? {}).every(([name, value]) => {
    const before = fields.get(storageId(next, name));
    return !before || before === typeof value;
  });
}

/** Compare the names each generation exposes, without serializing saved values.
 * Bind the review to the actual storage revision, including currently hidden fields. */
export function stateChange(current: PluginPackage, candidate: PluginPackage, revision: string) {
  const fields = (pkg: PluginPackage) =>
    new Map(Object.keys(pkg.script?.state ?? {}).map((name) => [storageId(pkg, name), name]));
  const before = fields(current);
  const after = fields(candidate);
  const hidden: string[] = [];
  const visible: string[] = [];
  const renamed: { from: string; to: string }[] = [];
  for (const [id, from] of before) {
    const to = after.get(id);
    if (to === undefined) hidden.push(from);
    else if (from !== to) renamed.push({ from, to });
  }
  for (const [id, to] of after) if (!before.has(id)) visible.push(to);
  if (!hidden.length && !visible.length && !renamed.length) return undefined;
  const { workspaceId, installationId, generation, digest } = current.installation;
  const review = digestOf(
    JSON.stringify([
      workspaceId,
      installationId,
      generation,
      digest,
      candidate.installation.generation,
      candidate.installation.digest,
      revision,
      renamed,
      hidden,
      visible,
    ]),
  );
  return { renamed, hidden, visible, review };
}

/** Installation changes affect every workspace. Only the current workspace's
 * values are shown. Bind approval to the full revision set so a concurrent
 * write or a previously hidden field in another workspace cannot slip through. */
export function inspectInstallationState(pkg: PluginPackage, subject: string, store: PluginStore) {
  const { workspaceId, installationId } = pkg.installation;
  const current = inspectPrivateState(pkg, subject, store);
  const preserved = new Set<string>();
  const revisions = [];
  const scopes = new Set(store.dataScopes(installationId));
  scopes.add(workspaceId);
  for (const scope of [...scopes].sort()) {
    if (store.stateLocked(scope, installationId)) reject("state_conflict");
    const state =
      scope === workspaceId
        ? current
        : inspectPrivateState({ ...pkg, installation: { ...pkg.installation, workspaceId: scope } }, subject, store);
    revisions.push([scope, state.revision]);
    for (const id of Object.keys(state.details.preservedState ?? {})) preserved.add(id);
  }
  return { details: current.details, preserved, revision: digestOf(JSON.stringify(revisions)) };
}

/** A change in the visible schema is a projection over the same rows.
 * Validate both shapes in memory. Never replace values with a prior snapshot. */
export function upgradeState(
  current: PluginPackage,
  next: PluginPackage,
  subject: string,
  store: PluginStore,
  proposalId: string,
) {
  const before = inspectInstallationState(current, subject, store);
  if (!canShareState(current, next)) reject("state_conflict");
  const after = inspectInstallationState(next, subject, store);
  const reopens = Object.keys(next.script?.state ?? {}).some((key) => before.preserved.has(storageId(next, key)));
  const review =
    !stateCompatible(current, next) || reopens
      ? stateChange(current, next, digestOf(JSON.stringify([subject, proposalId, after.revision])))
      : undefined;
  return { revision: after.revision, review };
}

/** The removed generation fences stale reviews. Never infer consent from the
 * presence of a saved value or reuse an earlier operator's approval. */
export function retainedData(store: PluginStore, previous?: PluginPackage["installation"]) {
  if (previous?.status !== "removed") return {};
  return { retainedBytes: store.totalDataBytes(previous.installationId) };
}

export function checkRetainedData(
  store: PluginStore,
  previous: PluginPackage["installation"] | undefined,
  reviewed: number | undefined,
  choice: "restore" | "discard" | undefined,
) {
  const { retainedBytes } = retainedData(store, previous);
  if (reviewed !== retainedBytes) reject("generation_conflict");
  if (retainedBytes ? !choice : choice !== undefined) reject("consent_expired");
}

function decodeStored(value: string) {
  if (value === "true") return true;
  if (value === "false") return false;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || String(n) !== value) reject("state_conflict");
  return n;
}

/** A rollback only changes the visible schema. Keep newer values in the
 * same namespace for export and the next upgrade, outside the guest snapshot. */
export function inspectPrivateState(pkg: PluginPackage, subject: string, store: PluginStore) {
  const { installationId: installation, workspaceId: workspace } = pkg.installation;
  const rows = store.privateFields({ installation, workspace, subject });
  const current = new Set(Object.keys(pkg.script?.state ?? {}).map((key) => storageId(pkg, key)));
  const preserved: PluginPrivateState = {};
  for (const { key, value } of rows) {
    const id = key.slice("private.1.".length);
    if (!current.has(id)) {
      if (!/^[a-z][A-Za-z0-9-]{0,47}$/.test(id) || id === "constructor" || id === "prototype") reject("state_conflict");
      preserved[id] = decodeStored(value);
    }
  }
  if (current.size + Object.keys(preserved).length > 64) reject("quota_exceeded");
  const { values } = loadPrivateState(pkg, subject, store);
  const revision = digestOf(JSON.stringify(rows.map((r) => [r.key, r.revision])));
  return {
    revision,
    details: {
      privateState: values,
      ...(pkg.script?.stateKeys ? { stateKeys: pkg.script.stateKeys } : {}),
      ...(Object.keys(preserved).length ? { preservedState: preserved } : {}),
    },
  };
}

export function loadPrivateState(pkg: PluginPackage, subject: string, store?: PluginStore): StateSnapshot {
  if (!pkg.script?.state) reject("permission_denied");
  const values = PluginPrivateState.parse(pkg.script.state);
  const revisions = new Map<string, number>();
  for (const [key, initial] of Object.entries(values)) {
    const stored = store?.state(address(pkg, subject, key));
    revisions.set(key, stored?.revision ?? 0);
    if (!stored) continue;
    const value = decodeStored(stored.value);
    if (typeof value !== typeof initial) reject("state_conflict");
    values[key] = value;
  }
  return { values, revisions };
}

/** Validate even a compromised executor's response. Read sets are compared in
 * full so a write derived from a stale sibling key cannot be committed. */
export function commitPrivateState(
  pkg: PluginPackage,
  subject: string,
  action: PluginAction,
  snapshot: StateSnapshot,
  changed: PluginPrivateState,
  store?: PluginStore,
): StateSnapshot {
  const writes = PluginPrivateState.safeParse(changed);
  if (
    !action.uses.includes("state.write") ||
    !action.uses.includes("state.read") ||
    !writes.success ||
    Object.entries(writes.data).some(
      ([key, value]) => !Object.hasOwn(snapshot.values, key) || typeof snapshot.values[key] !== typeof value,
    )
  )
    reject("permission_denied");
  const revisions = new Map(snapshot.revisions);
  if (store) {
    for (const [key, revision] of revisions)
      if ((store.state(address(pkg, subject, key))?.revision ?? 0) !== revision) reject("state_conflict");
    for (const [key, value] of Object.entries(writes.data)) {
      if (snapshot.values[key] === value) continue;
      const revision = revisions.get(key);
      if (revision === undefined) reject("permission_denied");
      try {
        revisions.set(key, store.setState(address(pkg, subject, key), revision, String(value)));
      } catch (error) {
        if (error instanceof Error && error.message === "quota_exceeded") reject("quota_exceeded");
        throw error;
      }
    }
  }
  return { values: { ...snapshot.values, ...writes.data }, revisions };
}
