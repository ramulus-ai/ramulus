import { cacheScopeKey, type HostStore, type KnowledgeClient } from "@ramulus/client";
import { useEffect } from "react";
import { useHostResource } from "../../model/use-host-resource.ts";

interface KnowledgeRead<T> {
  ownerId: string;
  key: string;
  tags: readonly string[];
  fetch: (client: KnowledgeClient, signal: AbortSignal) => Promise<T>;
  sizeOf?: (value: T) => number;
  persist?: boolean;
}

// One knowledge command can publish both an index event and a book/change event. A
// cached document stays visible while those notifications coalesce into one read.
function waitForKnowledgeEvents(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 32);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function useKnowledgeResource<T>(host: HostStore, read: KnowledgeRead<T> | null) {
  const ownerId = read?.ownerId;
  const scope = ownerId ? host.scopeForResource?.(ownerId) : null;
  const scopeKey = scope ? cacheScopeKey(scope) : null;
  // Alternative HostStore implementations without a scope resolver can share in-memory reads
  // within their store. Only a resolved authority can read or persist durable projections.
  const identityFor = (key: string) => JSON.stringify([scopeKey, key]);
  const identity = read && (scopeKey || !host.scopeForResource) ? identityFor(read.key) : null;
  const client = host.client.knowledge;
  const key = read && identity && client ? `knowledgeView:${identity}` : null;
  const state = useHostResource(
    host,
    key,
    async (signal) => {
      // On a cold read, let same-commit subscribers attach before starting transport.
      if (key && host.resources.peek(key)) await waitForKnowledgeEvents(signal);
      else await Promise.resolve();
      signal.throwIfAborted();
      if (!read || !client) {
        throw new Error("Knowledge resource unavailable");
      }
      return read.fetch(client, signal);
    },
    {
      tags: read?.tags ?? [],
      ...(read?.sizeOf ? { sizeOf: read.sizeOf } : {}),
    },
  );
  const projectionKey = read?.persist !== false && key ? read?.key : null;
  const { data, error } = state;
  useEffect(() => {
    if (!data || error || !projectionKey || !ownerId) return;
    const currentScope = host.scopeForResource?.(ownerId);
    if (!currentScope || cacheScopeKey(currentScope) !== scopeKey) return;
    if (host.cache?.peekKnowledge?.(currentScope, projectionKey) !== data) {
      void host.cache?.putKnowledge?.(currentScope, projectionKey, data);
    }
  }, [data, error, host, ownerId, projectionKey, scopeKey]);
  const preview =
    !data && !error && projectionKey && scope ? host.cache?.peekKnowledge?.<T>(scope, projectionKey) : null;
  return { ...state, identity, identityFor, data: error ? null : (data ?? preview ?? null) };
}
