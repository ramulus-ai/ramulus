import type { HostClient, HostState } from "@ramulus/client";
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
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalHostStore, useOptionalHostTree } from "../host.tsx";
import { useStreamHidden } from "./use-now.ts";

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

/** Only the menu gets this projection. An executor can have unrelated workspace bindings. */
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

type Snapshot = { client: HostClient; scope: string; routes?: MagpieCatalog; failed: boolean; checked: number };
const lastCatalog = new WeakMap<HostClient, Omit<Snapshot, "client">>();

export function useMagpieBinding(
  exec: ExecutorInfo,
  workspaceId: string,
  agentId?: string,
  draft?: AgentAuthOverride | null,
) {
  const store = useOptionalHostStore();
  const directory = store?.directory;
  const hostKey = directory?.unscopeExecutorId?.(exec.id).hostKey;
  const client = directory ? (hostKey ? directory.clientForHost?.(hostKey) : undefined) : store?.client;
  const executor = rawExecutorKey(exec.id) ?? "";
  const stateFor = (s: HostState) => (directory ? (hostKey ? directory.hostState?.(hostKey) : undefined) : s);
  const credential = useOptionalHostTree((s) => {
    const state = stateFor(s);
    if (!state || (directory && workspaceId && directory.sourceForWorkspace?.(workspaceId)?.key !== hostKey)) return;
    return magpieBinding(state, executor, unscopeIdentifier(workspaceId), agentId && unscopeIdentifier(agentId), draft);
  }, undefined);
  return { client, hostKey, stateFor, credential };
}

export function useMagpieModels(
  exec: ExecutorInfo,
  workspaceId: string,
  agentId?: string,
  draft?: AgentAuthOverride | null,
) {
  const { client, hostKey, stateFor, credential } = useMagpieBinding(exec, workspaceId, agentId, draft);
  const live = useOptionalHostTree((s) => stateFor(s)?.connection === "live", false);
  const epoch = useOptionalHostTree((s) => stateFor(s)?.host?.dataEpoch, undefined);
  const id = credential?.id;
  const revision = credential?.configRevision ?? null;
  const scope = JSON.stringify([hostKey, epoch, id, revision]);
  const enabled = !!(client && client.magpie?.models && id);
  const hidden = useStreamHidden(enabled);
  const active = enabled && live && !hidden;
  const [result, setResult] = useState<Snapshot>();
  const request = useRef<(() => Promise<boolean>) | null>(null);
  const refresh = useCallback(() => request.current?.() ?? Promise.resolve(false), []);
  useEffect(() => {
    if (!active || !client || !client.magpie?.models || !id) return;
    const read = client.magpie.models;
    const abort = new AbortController();
    let pending: Promise<boolean> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cached = lastCatalog.get(client);
    let routes = cached?.scope === scope && Date.now() - cached.checked < 60_000 ? cached.routes : undefined;
    if (routes && cached) setResult({ client, scope, routes, failed: false, checked: cached.checked });
    let failures = 0;
    const load = (): Promise<boolean> => {
      if (pending) return pending;
      clearTimeout(timer);
      pending = read({ credentialId: id, revision }, abort.signal)
        .then((next) => {
          if (abort.signal.aborted) return false;
          failures = 0;
          if (!routes || JSON.stringify(next) !== JSON.stringify(routes)) routes = next;
          const snapshot = { scope, routes, failed: false, checked: Date.now() };
          lastCatalog.set(client, snapshot);
          setResult({ client, ...snapshot });
          return true;
        })
        .catch((error: unknown) => {
          if (abort.signal.aborted) return false;
          failures++;
          const status = (error as { status?: number } | null)?.status;
          if (status === 401 || status === 403 || status === 404 || status === 409) {
            routes = undefined;
            if (lastCatalog.get(client)?.scope === scope) lastCatalog.delete(client);
          }
          setResult({ client, scope, ...(routes ? { routes } : {}), failed: true, checked: Date.now() });
          return false;
        })
        .finally(() => {
          pending = undefined;
          if (!abort.signal.aborted) timer = setTimeout(load, Math.min(30_000, 5_000 * 2 ** failures));
        });
      return pending;
    };
    request.current = load;
    void load();
    window.addEventListener("focus", load);
    return () => {
      abort.abort();
      request.current = null;
      clearTimeout(timer);
      window.removeEventListener("focus", load);
    };
  }, [active, client, id, revision, scope]);
  const current = enabled && result?.client === client && result?.scope === scope ? result : undefined;
  const routes = current?.routes;
  return {
    exec: useMemo(() => (routes ? withMagpieModels(exec, routes) : exec), [exec, routes]),
    failed: !!current?.failed,
    enabled,
    refresh,
    loading: active && !current,
  };
}
