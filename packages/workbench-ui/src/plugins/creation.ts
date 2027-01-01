import type { HostStore } from "@ramulus/client";
import { splitHostScope } from "@ramulus/core";
import type { ComposerPrefs } from "../state/ui-store.ts";
import type { PluginTarget } from "./connection.ts";

// Only the gap between an accepted conversation and its first real draft is local.
// A fresh authorization or a page reload must never resurrect a creation request.
const requests = new WeakMap<AbortSignal, Set<string>>();
const key = (address: string, agentId: string) => JSON.stringify([address, splitHostScope(agentId).rawId]);

export function rememberCreation(
  host: HostStore,
  intent: NonNullable<ComposerPrefs["pluginCreation"]>,
  agentId: string,
) {
  const { address, hostId, dataEpoch } = intent;
  if (splitHostScope(address).sourceKey !== splitHostScope(agentId).sourceKey) return;
  const source = host.directory?.sourceForWorkspace(address);
  if (host.directory && (!source?.enabled || source.capabilities)) return;
  const current = source?.host ?? host.getState().host;
  if (!current || current.id !== hostId || current.dataEpoch !== dataEpoch) return;
  const client = source ? host.directory?.clientForHost?.(source.key) : host.client;
  const session = client?.plugins?.editingSession;
  if (!session || session.aborted) return;
  const active = requests.get(session) ?? new Set<string>();
  active.add(key(address, agentId));
  requests.set(session, active);
}

export function awaitingCreation(target: PluginTarget, agentId: string) {
  return !target.editingSession.aborted && !!requests.get(target.editingSession)?.has(key(target.address, agentId));
}

export function forgetCreation(target: PluginTarget, agentId: string) {
  requests.get(target.editingSession)?.delete(key(target.address, agentId));
}
