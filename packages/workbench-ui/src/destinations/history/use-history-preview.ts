import { cacheScopeKey, HostRequestError } from "@ramulus/client";
import { type Conversation, type HistorySessionSummary, parseSessionIdentifier, splitHostScope } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useOverlays } from "../../ui/overlays.tsx";
import { useHistoryScope } from "./use-history-pages.ts";

type PreviewPage = { kind: "ramulus"; data: Conversation };

type PreviewResult = PreviewPage | { kind: "unavailable"; error: HostRequestError };

interface EarlierPages {
  key: string;
  firstOldestTurn: number;
  page: PreviewPage;
}

const PREVIEW_POLICY = { staleTimeMs: 30_000 };

function prependEarlier(current: PreviewPage, earlier: PreviewPage): PreviewPage {
  const { hasMore, oldestTurnIndex } = earlier.data;
  const turnIds = new Set(current.data.turns.map((turn) => turn.id));
  const itemIds = new Set(current.data.items.map((item) => item.id));
  return {
    kind: "ramulus",
    data: {
      ...current.data,
      turns: [...earlier.data.turns.filter((turn) => !turnIds.has(turn.id)), ...current.data.turns],
      items: [...earlier.data.items.filter((item) => !itemIds.has(item.id)), ...current.data.items],
      hasMore,
      oldestTurnIndex,
    },
  };
}

export function useHistoryPreview(session: HistorySessionSummary, jumpTurn: number | null) {
  const host = useHostStore();
  const overlays = useOverlays();
  const t = useT();

  const parsedKey = parseSessionIdentifier(session.key, { allowBareAgentId: true, allowUnknownExecutorPrefix: false });
  const resourceId = session.key.replace(/^ramulus:/, "");
  const sourceRef = parsedKey?.sourceScope ?? splitHostScope(resourceId).sourceKey;
  const connection = useHostTree((state) => {
    if (!state.hostSources) return state.connection;
    const source = state.hostSources.find((entry) =>
      sourceRef ? entry.reference === sourceRef : entry.key === session.hostId || entry.host?.id === session.hostId,
    );
    if (!source || source.connection === "unauthorized") return "unauthorized";
    return source.enabled ? source.connection : "reconnecting";
  });
  const access = useHistoryScope();
  const unauthorized = !access || connection === "unauthorized";
  const offline = connection === "reconnecting";
  const agentId = session.agentId;
  const scope = host.scopeForResource?.(resourceId);
  const baseKey =
    !unauthorized && agentId
      ? `history-preview:${session.key}:${JSON.stringify([access, scope ? cacheScopeKey(scope) : session.hostId])}`
      : null;
  const key = baseKey ? `${baseKey}:head:${jumpTurn ?? "tail"}` : null;
  const enabled = Boolean(key && !offline && connection === "live");

  const readPage = async (signal: AbortSignal, beforeTurn?: number): Promise<PreviewResult> => {
    try {
      if (!agentId) throw new Error(t("history.preview.emptyTurns"));
      const cursor = beforeTurn != null ? { beforeTurn } : jumpTurn != null ? { aroundTurn: jumpTurn } : {};
      const data = await host.client.conversation(agentId, {
        ...cursor,
        limit: beforeTurn != null ? 30 : 40,
        signal,
      });
      return { kind: "ramulus", data };
    } catch (error) {
      if (error instanceof HostRequestError && [401, 403, 404, 410].includes(error.status)) {
        // Record an authoritative denial in place of the cached content, including on reopening the preview.
        return { kind: "unavailable", error };
      }
      throw error;
    }
  };

  const cached = useHostResource(host, key, readPage, { ...PREVIEW_POLICY, enabled });
  const resourceData = cached.data;
  const error = unauthorized
    ? t("err.unauthorized")
    : resourceData?.kind === "unavailable"
      ? formatUserError(resourceData.error, t)
      : (cached.error ?? (offline && !resourceData ? t("err.hostDisconnected") : null));
  const initial = error || resourceData?.kind === "unavailable" ? null : resourceData;
  const loading = Boolean(key && !initial && !error);
  const [earlier, setEarlier] = useState<EarlierPages | null>(null);
  const existingEarlier =
    earlier?.key === key && earlier?.firstOldestTurn === initial?.data.oldestTurnIndex ? (earlier?.page ?? null) : null;
  const page = useMemo(
    () => (initial && existingEarlier ? prependEarlier(initial, existingEarlier) : initial),
    [existingEarlier, initial],
  );

  const pagingRef = useRef<AbortController | null>(null);
  const pagingScopeRef = useRef<{ enabled: boolean; key: string | null }>({ enabled, key });
  const [loadingOlder, setLoadingOlder] = useState(false);
  useEffect(() => {
    if (pagingScopeRef.current.enabled !== enabled || pagingScopeRef.current.key !== key) {
      pagingScopeRef.current = { enabled, key };
      setLoadingOlder(false);
    }
    return () => {
      pagingRef.current?.abort();
      pagingRef.current = null;
    };
  }, [enabled, key]);

  useEffect(() => {
    if (!initial) setEarlier(null);
  }, [initial]);

  const loadOlder = async () => {
    const firstOldestTurn = initial?.data.oldestTurnIndex;
    const beforeTurn = page?.data.oldestTurnIndex;
    if (
      !enabled ||
      !key ||
      !baseKey ||
      firstOldestTurn == null ||
      beforeTurn == null ||
      !page?.data.hasMore ||
      pagingRef.current
    ) {
      return;
    }
    const controller = new AbortController();
    pagingRef.current = controller;
    setLoadingOlder(true);
    try {
      const older = await host.resources.read(
        `${baseKey}:before:${beforeTurn}`,
        (signal) => readPage(signal, beforeTurn),
        {
          ...PREVIEW_POLICY,
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted) return;
      if (older.kind === "unavailable") {
        host.resources.prime(key, older, PREVIEW_POLICY);
        return;
      }
      setEarlier({
        key,
        firstOldestTurn,
        page: existingEarlier ? prependEarlier(existingEarlier, older) : older,
      });
    } catch (err) {
      if (!controller.signal.aborted) overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      if (!controller.signal.aborted) {
        pagingRef.current = null;
        setLoadingOlder(false);
      }
    }
  };

  return { page, loading, loadingOlder, loadOlder, canLoadOlder: enabled, offline, error };
}
