import type { ModelEffortOptions } from "@ramulus/core";
import { useCallback, useMemo } from "react";
import { useHostStore } from "../host.tsx";
import { useHostResource } from "../model/use-host-resource.ts";

export function useModelEffortOptions(workspaceId: string, executor: string | undefined, model: string | null) {
  const host = useHostStore();
  const read = host.client.modelEffortOptions;
  const key = read && executor && model ? `effort:${workspaceId}:${executor}:${model}` : null;
  const tags = useMemo(() => ["executors", `effort:${workspaceId}`], [workspaceId]);
  const { data, loading, error, refresh } = useHostResource<ModelEffortOptions>(
    host,
    key,
    (signal) => {
      if (!read || !executor || !model) return Promise.reject(new Error("modelEffortOptions unavailable"));
      return read(workspaceId, executor, model, signal);
    },
    {
      staleTimeMs: 5 * 60_000,
      tags,
      enabled: Boolean(key),
    },
  );
  const retry = useCallback(() => {
    void refresh(true);
  }, [refresh]);
  return {
    data: data ?? undefined,
    error,
    pending: loading,
    retry,
  };
}
