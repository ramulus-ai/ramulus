import type { HostState } from "@ramulus/client";
import {
  type AgentAuthOverride,
  type ExecutorInfo,
  effectiveAccountBinding,
  isExecutorCompatibleWithProvider,
  type MagpieCatalog,
  type ModelOption,
  rawExecutorKey,
  unscopeIdentifier,
} from "@ramulus/core";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useOptionalHostStore, useOptionalHostTree } from "../host.tsx";

const prefixes = new Map([
  ["codex", ""],
  ["claude", ""],
  ["kilo", "magpie/"],
  ["factory-droid", "custom:magpie/"],
  ["minimax-code", "custom_provider:magpie/"],
]);

export function magpieBinding(
  state: HostState,
  executor: string,
  workspaceId: string,
  agentId?: string,
  draft?: AgentAuthOverride | null,
) {
  if (!prefixes.has(executor) || !state.vaultCredentials?.some((c) => c.provider === "magpie")) return;
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  const agent = agentId ? state.agents.find((item) => item.id === agentId && item.workspaceId === workspaceId) : null;
  if ((agentId && !agent) || (workspaceId && !workspace) || draft === null) return;
  const override = agent?.executor === executor ? agent.authBindingOverride : draft;
  const target =
    override ??
    effectiveAccountBinding(state.executorBindings ?? [], executor, workspace?.id, workspace?.projectId)?.target;
  if (target?.kind !== "host_credential") return;
  const credential = state.vaultCredentials.find((c) => c.id === target.credentialId);
  if (
    !credential ||
    credential.provider !== "magpie" ||
    credential.kind !== "custom_gateway" ||
    credential.headerNames?.length ||
    credential.verifyStatus === "invalid" ||
    !isExecutorCompatibleWithProvider(executor, credential.provider, credential.kind, credential.baseUrl) ||
    (override?.kind === "host_credential" &&
      override.expectedRevision !== undefined &&
      override.expectedRevision !== (credential.configRevision ?? null))
  )
    return;
  return credential;
}

/** Only the current selection gets this projection. An executor can have unrelated workspace bindings. */
export function withMagpieModels(exec: ExecutorInfo, routes: MagpieCatalog): ExecutorInfo {
  const prefix = prefixes.get(rawExecutorKey(exec.id) ?? "");
  if (prefix === undefined) return exec;
  const native = new Map(exec.readiness.models.map((model) => [model.id, model]));
  const models = routes.map(({ id, efforts }): ModelOption => {
    const wire = prefix + id;
    const existing = native.get(wire);
    return {
      id: wire,
      label: `Magpie · ${id}`,
      defaultEffort: null,
      isDefault: false,
      efforts,
      effortsKnown: true,
      ...existing,
      provider: "magpie",
    };
  });
  return { ...exec, readiness: { ...exec.readiness, models, modelCount: models.length, modelsOmitted: false } };
}

export interface CatalogSelection {
  workspaceId?: string | undefined;
  agentId?: string | undefined;
  draftAuth?: AgentAuthOverride | null | undefined;
}

const unsubscribe = () => {};

/** An account catalog is a source for the normal executor picker. Never write
 * a workspace credential's models into the Host-wide native projection. */
export function useAccountCatalog(
  exec: ExecutorInfo | null | undefined,
  hostKey: string | undefined,
  { workspaceId, agentId, draftAuth }: CatalogSelection,
) {
  const store = useOptionalHostStore();
  const directory = store?.directory;
  const client = hostKey ? directory?.clientForHost?.(hostKey) : store?.client;
  const executor = exec && rawExecutorKey(exec.id);
  const credential = useOptionalHostTree((s) => {
    if (!executor || !workspaceId || !client?.magpie?.models) return;
    if (directory && (!hostKey || directory.sourceForWorkspace?.(workspaceId)?.key !== hostKey)) return;
    const state = directory && hostKey ? directory.hostState?.(hostKey) : s;
    return (
      state &&
      magpieBinding(state, executor, unscopeIdentifier(workspaceId), agentId && unscopeIdentifier(agentId), draftAuth)
    );
  }, undefined);
  const id = credential?.id;
  const revision = credential?.configRevision ?? null;
  const cache = store?.resources;
  const key =
    id && cache
      ? JSON.stringify(["account-models", hostKey, store?.scopeForResource?.(workspaceId), id, revision])
      : null;
  const subscribe = useCallback(
    (notify: () => void) => (key && cache ? cache.subscribe(key, notify) : unsubscribe),
    [cache, key],
  );
  const snapshot = useCallback(() => (key && cache ? cache.peek<MagpieCatalog>(key)?.data : undefined), [cache, key]);
  const routes = useSyncExternalStore(subscribe, snapshot, snapshot);
  const read = useMemo(() => {
    const models = client?.magpie?.models;
    if (!key || !id || !models || !cache) return;
    return async (signal?: AbortSignal) => {
      try {
        await cache.read(key, (request) => models({ credentialId: id, revision }, request), {
          // A cached value is already rendered. Await revalidation so the picker
          // can report an outage and discard a revoked credential on rejection.
          force: !!cache.peek(key),
          staleTimeMs: 0,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (!signal?.aborted && status && [401, 403, 404, 409].includes(status))
          cache.invalidate(key, { exact: true, hard: true });
        throw error;
      }
    };
  }, [cache, key, client, id, revision]);
  return {
    key,
    // Never preview a native list while waiting for a different account's models.
    exec: useMemo(() => (exec && read ? withMagpieModels(exec, routes ?? []) : exec), [exec, read, routes]),
    read,
    pending: !!read && !routes,
  };
}
