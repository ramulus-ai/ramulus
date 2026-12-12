import type { HostClient, ResourceCache } from "@ramulus/client";
import type { Turn, TurnCheckpoint } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const empty: ReadonlyMap<string, TurnCheckpoint> = new Map();
const EMPTY_SETTLED: readonly Turn[] = [];
const REVERT_RECHECK_MS = 60_000;

interface CachedTurnCheckpoints {
  rows: ReadonlyMap<string, TurnCheckpoint>;
  checkedUntil: Map<string, number>;
}

function cacheKeyOf(agentId: string): string {
  return `turnCheckpoints:${agentId}`;
}

export function useTurnCheckpoints(
  client: HostClient,
  agentId: string,
  turns: readonly Turn[] | undefined,
  visible: boolean,
  live: boolean,
  resources?: ResourceCache | null,
  delayMs = 0,
) {
  const scope = useMemo(() => {
    const cached = resources?.peek<CachedTurnCheckpoints>(cacheKeyOf(agentId))?.data;
    return {
      client,
      agentId,
      checkedUntil: cached ? new Map(cached.checkedUntil) : new Map<string, number>(),
      initialRows: cached ? new Map(cached.rows) : null,
    };
  }, [client, agentId, resources]);

  const [read, setRead] = useState<{ scope: typeof scope; rows: ReadonlyMap<string, TurnCheckpoint> } | null>(() =>
    scope.initialRows ? { scope, rows: scope.initialRows } : null,
  );

  // Depend on the settled turn set (ID + index) rather than the mutable `turns` array reference
  // so `turn.usage.updated` or live streaming updates on a running turn never abort or duplicate
  // an in-flight checkpoint fetch.
  const settledTurns = useMemo(() => {
    if (!turns?.length) return EMPTY_SETTLED;
    return turns.filter((turn) => turn.status !== "running");
  }, [turns]);
  const settledKey = useMemo(
    () => (settledTurns.length ? settledTurns.map((turn) => `${turn.id}:${turn.index}`).join(",") : ""),
    [settledTurns],
  );
  const settledTurnsRef = useRef(settledTurns);
  settledTurnsRef.current = settledTurns;
  const allTurnIdsRef = useRef<readonly string[]>([]);
  allTurnIdsRef.current = turns ? turns.map((turn) => turn.id) : [];

  useEffect(() => {
    if (!live) {
      scope.checkedUntil.clear();
      resources?.invalidate(cacheKeyOf(agentId), { hard: true, exact: true });
    } else if (visible) {
      const now = Date.now();
      for (const [id, expiry] of scope.checkedUntil) if (expiry <= now) scope.checkedUntil.delete(id);
    }
  }, [agentId, live, resources, scope, visible]);

  useEffect(() => {
    if (!visible || !live || !settledKey || !client.listAgentCheckpoints) return;
    const settled = settledTurnsRef.current;
    const missing = settled.filter((turn) => !scope.checkedUntil.has(turn.id));
    const firstMissing = missing[0];
    const lastMissing = missing[missing.length - 1];
    if (!firstMissing || !lastMissing) return;
    const controller = new AbortController();
    const range = { fromTurn: firstMissing.index, toTurn: lastMissing.index };
    const fetchCheckpoints = () => {
      if (controller.signal.aborted) return;
      void client.listAgentCheckpoints?.(agentId, controller.signal, range).then(
        (rows) => {
          if (controller.signal.aborted) return;
          // Retain both positive and empty results only for the loaded conversation window.
          const kept = new Set(allTurnIdsRef.current);
          for (const id of scope.checkedUntil.keys()) if (!kept.has(id)) scope.checkedUntil.delete(id);
          for (const turn of missing) scope.checkedUntil.set(turn.id, Infinity);
          // An actionable checkpoint can be reverted by another client. Revalidate it on a later visit.
          for (const cp of rows) {
            if (kept.has(cp.turnId) && cp.revertedAt === null)
              scope.checkedUntil.set(cp.turnId, Date.now() + REVERT_RECHECK_MS);
          }
          setRead((previous) => {
            const base = previous?.scope === scope ? previous.rows : (scope.initialRows ?? empty);
            const next = new Map(base);
            for (const id of next.keys()) if (!kept.has(id)) next.delete(id);
            for (const turn of missing) next.delete(turn.id);
            for (const cp of rows) if (kept.has(cp.turnId)) next.set(cp.turnId, cp);
            resources?.prime<CachedTurnCheckpoints>(
              cacheKeyOf(agentId),
              { rows: next, checkedUntil: new Map(scope.checkedUntil) },
              { tags: ["turnCheckpoints", `agent:${agentId}`], staleTimeMs: REVERT_RECHECK_MS },
            );
            return { scope, rows: next };
          });
        },
        () => {
          /* A later reveal or reconnect retries the unacknowledged range. */
        },
      );
    };
    const timer = delayMs > 0 ? setTimeout(fetchCheckpoints, delayMs) : null;
    if (timer === null) fetchCheckpoints();
    return () => {
      if (timer !== null) clearTimeout(timer);
      controller.abort();
    };
  }, [agentId, client, delayMs, live, resources, scope, settledKey, visible]);

  const markReverted = useCallback(
    (checkpoint: TurnCheckpoint, revertedAt: number | null) => {
      setRead((previous) => {
        const currentRows = previous?.scope === scope ? previous.rows : scope.initialRows;
        if (!currentRows || currentRows.get(checkpoint.turnId)?.id !== checkpoint.id) return previous;
        const nextRows = new Map(currentRows).set(checkpoint.turnId, { ...checkpoint, revertedAt });
        if (revertedAt !== null) scope.checkedUntil.set(checkpoint.turnId, Infinity);
        resources?.prime<CachedTurnCheckpoints>(
          cacheKeyOf(agentId),
          { rows: nextRows, checkedUntil: new Map(scope.checkedUntil) },
          { tags: ["turnCheckpoints", `agent:${agentId}`], staleTimeMs: REVERT_RECHECK_MS },
        );
        return { scope, rows: nextRows };
      });
    },
    [agentId, resources, scope],
  );

  const activeRows = read?.scope === scope ? read.rows : (scope.initialRows ?? empty);
  return { checkpointsByTurn: activeRows, markReverted };
}
