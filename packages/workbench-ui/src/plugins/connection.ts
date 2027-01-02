import { type HostClient, newCommandId, observePlugins, type PluginClient } from "@ramulus/client";
import {
  type CommandInput,
  type PluginChanges,
  type PluginCommand,
  type PluginSupport,
  splitHostScope,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useHostStore, useVisibleHostTree } from "../host.tsx";
import { isVirtualFileRoot } from "../model/file-reference.ts";
import { useTabHidden } from "../shell/context.ts";
import { pluginPreview, remotePluginBuild } from "./channel.ts";

export type PluginTarget = {
  id: string;
  address: string;
  workspaceName?: string | undefined;
  remoteName?: string | undefined;
  session: AbortSignal;
  editingSession: AbortSignal;
  workspaceId: string;
  client: HostClient;
  api: PluginClient;
  online: boolean;
  operator: boolean;
  activityHints?: boolean;
  scriptLoader?: boolean;
  sourceHost?: { hostId: string; dataEpoch: string } | undefined;
};

export function usePluginTarget(address: string | null) {
  const host = useHostStore();
  const hidden = useTabHidden();
  // A selection in the shared file viewer can belong to a private virtual root.
  const workspace = useVisibleHostTree((state) => state.workspaces.find((item) => item.id === address));
  const workspaceId = isVirtualFileRoot(address) || workspace?.role === "companion" ? null : address;
  const source = useVisibleHostTree(() => (workspaceId ? host.directory?.sourceForWorkspace(workspaceId) : undefined));
  const local = useVisibleHostTree((state) => (host.directory ? null : state.host));
  const connection = useVisibleHostTree((state) => (host.directory ? source?.connection : state.connection));
  const info = host.directory ? source?.host : local;
  const client = host.directory ? (source?.enabled ? host.directory.clientForHost?.(source.key) : null) : host.client;
  const operator = !source?.capabilities;
  const online = connection === "live";
  const activityHints = !!info?.compatibility?.features.includes("plugin-activity-hints-v1");
  const scriptLoader = !!info?.compatibility?.features.includes("plugin-script-loader-v1");
  const supported =
    pluginPreview && info?.compatibility?.features.includes("plugins-v1") && connection !== "unauthorized";
  const workspaceName = workspace?.name;
  const remoteName = source
    ? source.local
      ? undefined
      : source.alias || source.name || source.key
    : typeof location !== "undefined" &&
        /^https?:$/.test(location.protocol) &&
        !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
      ? location.host
      : undefined;
  const key = info ? `${info.id}/${info.dataEpoch}/${workspaceId}/${source?.authorization?.device ?? ""}` : "";
  const api = supported ? client?.plugins : undefined;
  const current = api?.session;
  const session = useSyncExternalStore(
    useCallback(
      (notify) => {
        current?.addEventListener("abort", notify, { once: true });
        return () => current?.removeEventListener("abort", notify);
      },
      [current],
    ),
    () => api?.session,
    () => undefined,
  );
  return useMemo<PluginTarget | null>(() => {
    if (hidden || !workspaceId || !supported || !client || !api || !session) return null;
    const scope = splitHostScope(workspaceId);
    if (!host.directory && scope.sourceKey) return null;
    return {
      id: key,
      address: workspaceId,
      workspaceName,
      remoteName,
      session,
      editingSession: api.editingSession,
      workspaceId: scope.rawId,
      client,
      api,
      online,
      operator,
      activityHints,
      scriptLoader,
      sourceHost: info?.id && info.dataEpoch ? { hostId: info.id, dataEpoch: info.dataEpoch } : undefined,
    };
  }, [
    key,
    workspaceId,
    workspaceName,
    remoteName,
    client,
    api,
    session,
    online,
    operator,
    activityHints,
    scriptLoader,
    supported,
    hidden,
    host.directory,
    info?.id,
    info?.dataEpoch,
  ]);
}

export function useDraftSupport(target: PluginTarget | null) {
  const [attempt, retry] = useState(0);
  const [response, setResponse] = useState<{ attempt: number; session: AbortSignal; value: PluginSupport | null }>();
  useEffect(() => {
    if (!target?.online) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([target.session, target.editingSession, controller.signal]);
    const finish = (value: PluginSupport | null) => {
      if (!signal.aborted) setResponse({ attempt, session: target.editingSession, value });
    };
    void target.api.capabilities(signal).then(finish, () => finish(null));
    return () => controller.abort();
  }, [target?.api, target?.session, target?.editingSession, target?.online, attempt]);
  const result =
    response?.attempt === attempt && response.session === target?.editingSession ? response.value : undefined;
  return {
    support: result ?? null,
    loading: result === undefined,
    failed: result === null,
    retry: () => retry((n) => n + 1),
  };
}

/** Allows a new authorized read of a private draft. Never reuse run handles. */
export function samePluginEditor(target: PluginTarget, origin: PluginTarget) {
  return (
    !origin.editingSession.aborted &&
    target.editingSession === origin.editingSession &&
    target.id === origin.id &&
    target.client === origin.client &&
    target.operator === origin.operator
  );
}

export async function sendPlugin<T extends PluginCommand["type"]>(
  target: PluginTarget,
  type: T,
  input: CommandInput<T>,
) {
  if (!target.online || target.session.aborted) throw new Error("offline");
  const id = newCommandId();
  const receipt = await target.client
    .command(type, input, id)
    .catch(() => (target.session.aborted ? null : target.client.getReceipt?.(id).catch(() => null)));
  if (target.session.aborted) throw new Error("scope_changed");
  if (!receipt || receipt.commandId !== id) throw new Error("outcome_unknown");
  if (receipt.status !== "accepted") throw new Error(receipt.error?.code ?? "rejected");
  return receipt.result ?? {};
}

// The device stream reports workspace-wide access changes. Even a later
// grant for the same version cannot authorize a previously opened result.
export function invalidatesSharedPanel({ events, reset }: PluginChanges) {
  return reset || events.some((event) => event.type === "plugin.access.changed");
}

type Snapshot = { seq: number };
type Data<T> = { session: AbortSignal; key: string; value: T };
export function usePluginProjection<T extends Snapshot>(
  target: PluginTarget | null,
  resource: string,
  load: (signal: AbortSignal) => Promise<T>,
  relevant: (updates: PluginChanges, data: T) => boolean | "retire" | "suspend" | { interim: T },
  listen = true,
) {
  const key = `${target?.id}/${resource}`;
  const [data, setData] = useState<Data<T> | null>(null);
  const [interruption, setInterruption] = useState<{
    session: AbortSignal;
    key: string;
    reason?: string | undefined;
  } | null>(null);
  const interrupted = interruption?.session === target?.session && interruption?.key === key ? interruption : null;
  const reader = useRef<() => void>(() => {});
  const refresh = useCallback(() => reader.current(), []);
  const check = useRef(relevant);
  check.current = relevant;
  useEffect(() => {
    if (!target?.online) return;
    const interrupt = (reason?: string) => setInterruption({ session: target.session, key, reason });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, target.session]);
    let unsubscribe: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let value: T | undefined;
    let inFlight = false;
    // A snapshot can refresh the display during a stream outage. Keep controls
    // paused until a reset from the resumed stream and its new snapshot.
    let streamInterrupted = false;
    // A Host read can itself emit an event (for example a stale test).
    // Only queue a second read for changes beyond the returned cursor.
    // Explicit refresh, reset and policy changes always require a fresh read.
    let pendingThrough = 0;
    let epoch = 0;
    const read = async (through = Infinity) => {
      if (signal.aborted) return;
      if (inFlight) {
        pendingThrough = Math.max(pendingThrough, through);
        return;
      }
      inFlight = true;
      const started = epoch;
      try {
        const snapshot = await load(signal);
        if (signal.aborted || started !== epoch) return;
        if (pendingThrough <= snapshot.seq) pendingThrough = 0;
        // Joining a stream with a newer cursor synchronously resets this read.
        // Subscribe before exposing the snapshot so a new panel can catch up
        // without retiring a view that has never been shown.
        if (!unsubscribe && listen)
          unsubscribe = observePlugins(target.api, target.workspaceId, snapshot.seq, (updates, ended) => {
            if (signal.aborted) return;
            streamInterrupted = !updates && !ended;
            if (!updates) {
              if (ended) {
                epoch++;
                pendingThrough = 0;
                value = undefined;
                unsubscribe = undefined;
                clearTimeout(retry);
                setData(null);
              }
              interrupt();
              return;
            }
            const action = value && check.current(updates, value);
            if (action === "retire") {
              // An installed view has lost its controls. A newer catalog can
              // mount a separate, freshly authorized read-only projection.
              controller.abort();
              unsubscribe?.();
              clearTimeout(retry);
              value = undefined;
              setData(null);
              return;
            }
            const revoked = updates.events.some((e) => e.type === "plugin.access.changed" && e.status === "revoked");
            const invalidated =
              updates.reset ||
              updates.events.some(
                (e) => e.type === "plugin.access.changed" || e.type === "plugin.installation.changed",
              );
            if (invalidated) epoch++;
            if (updates.reset || revoked || action === "suspend") {
              value = undefined;
              setData(null);
            } else if (typeof action === "object") {
              // Suspend only the withdrawn controls while the authoritative
              // snapshot is in flight. A reset or revocation always wins.
              value = action.interim;
              setData({ session: target.session, key, value });
            }
            if (
              remotePluginBuild &&
              resource === "list" &&
              updates.events.some((e) => e.type === "plugin.access.changed")
            ) {
              // Revoke above immediately. Wait for a batch of device changes to
              // settle before starting another catalog request in the WebView.
              pendingThrough = 0;
              clearTimeout(retry);
              retry = setTimeout(() => void read(), 150);
            } else if (!value || (inFlight && invalidated)) void read();
            else if (action) void read(invalidated ? Infinity : updates.seq);
          });
        if (signal.aborted || started !== epoch) return;
        value = snapshot;
        setData({ session: target.session, key, value });
        if (!streamInterrupted) setInterruption(null);
        clearTimeout(retry);
      } catch (error) {
        if (signal.aborted || started !== epoch) return;
        const status = error instanceof Error && "status" in error ? Number(error.status) : 0;
        if ([401, 403, 404, 409, 410].includes(status)) {
          // Keep controls suspended. A rejected read on a live connection
          // needs a different recovery hint from an interrupted transport.
          interrupt(
            status === 401 || status === 403 ? "permission_denied" : status === 409 ? "scope_changed" : "unavailable",
          );
          pendingThrough = 0;
          unsubscribe?.();
          unsubscribe = undefined;
          streamInterrupted = false;
          value = undefined;
          setData(null);
          clearTimeout(retry);
          return;
        }
        interrupt();
        clearTimeout(retry);
        retry = setTimeout(() => void read(), 8000);
      } finally {
        inFlight = false;
        if (pendingThrough && !signal.aborted) {
          pendingThrough = 0;
          void read();
        }
      }
    };
    reader.current = read;
    void read();
    return () => {
      controller.abort();
      unsubscribe?.();
      clearTimeout(retry);
    };
  }, [target, load, listen, key, resource]);
  return {
    data: target && !target.session.aborted && data?.session === target.session && data.key === key ? data.value : null,
    offline: !!interrupted || !target?.online || target.session.aborted,
    ...(interrupted?.reason && target?.online && !target.session.aborted ? { readFailure: interrupted.reason } : {}),
    refresh,
  };
}

export function usePluginMutation() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const active = useRef(false);
  const perform = useCallback(async (operation: () => Promise<unknown>) => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await operation();
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : null;
      setFailure(typeof code === "string" ? code : error instanceof Error ? error.message : "rejected");
    } finally {
      active.current = false;
      setBusy(false);
    }
  }, []);
  const clearFailure = useCallback(() => {
    if (!active.current) setFailure(null);
  }, []);
  return { busy, failure, perform, clearFailure };
}
