import { HostRequestError } from "@ramulus/client";
import type { NativeCliReport, NativeResult } from "@ramulus/core";
import { useState } from "react";
import { useHostTree } from "../host.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";

type Result = NativeCliReport | "forbidden" | "legacy";
export type NativeCliState = ReturnType<typeof useNativeCliTools>;

// The navigation badge and the details page share one Settings-scoped read.
export function useNativeCliTools(hostKey: string, inspecting: boolean) {
  const { host } = useShell();
  const sources = useHostTree((s) => s.hostSources);
  const connected = useHostTree((s) => s.connection === "live");
  const source = sources?.find((s) => s.key === hostKey) ?? sources?.[0];
  const key = source?.key ?? "local";
  const online = source ? source.enabled && source.connection === "live" : connected;
  const client = host.directory?.clientForHost?.(key) ?? (!source || source.local ? host.client : null);
  const cacheKey = JSON.stringify([
    "nativeCli",
    key,
    source?.reference,
    source?.authorization?.device,
    source?.authorization?.expiresAt,
  ]);
  const resource = useHostResource<Result>(
    host,
    online && client?.getNativeCliTools ? cacheKey : null,
    async (signal) => {
      if (!client?.getNativeCliTools) return "legacy";
      try {
        return await client.getNativeCliTools(signal);
      } catch (error) {
        if (error instanceof HostRequestError) {
          if (error.status === 403 || error.status === 401) return "forbidden";
          if (error.status === 404) return "legacy";
        }
        throw error;
      }
    },
    {
      // A device grant alone cannot read the operator inventory. Reuse any
      // cached badge and check with the Host when the tools page opens.
      enabled: inspecting || !source?.authorization,
      staleTimeMs: 30_000,
      gcTimeMs: 120_000,
      tags: ["library:skills", `nativeCli:${key}`],
    },
  );
  const reason =
    !online || !client
      ? "offline"
      : !client.getNativeCliTools
        ? "legacy"
        : resource.error
          ? "error"
          : typeof resource.data === "string"
            ? resource.data
            : null;
  const report = !reason && resource.data && typeof resource.data !== "string" ? resource.data : null;
  // Project verified items into both the navigation badge and the list while
  // the batch runs. A single inventory read reconciles the final PATH/SDK state.
  const [progress, setProgress] = useState<NativeResult>();
  const active = report?.installation;
  const items =
    progress && progress.instance === report?.instance && (!active || active.commandId === progress.commandId)
      ? progress.items
      : active?.items;
  const tools = (report?.tools ?? []).map((tool) =>
    tool.status === "missing" &&
    items?.some((item) => item.id === tool.id && (item.state === "ok" || item.state === "present"))
      ? { ...tool, status: "found" as const }
      : tool,
  );
  const setupIds = new Set(
    tools.filter((tool) => tool.status === "missing" || tool.status === "sdk").map((tool) => tool.id),
  );
  return {
    sources,
    key,
    tools,
    setupIds,
    attention: setupIds.size,
    operations: client?.nativeDevices,
    report,
    setProgress,
    cacheKey,
    reason,
    canRefresh: Boolean(online && client?.getNativeCliTools),
    busy: resource.loading || resource.refreshing,
    refresh: resource.refresh,
  };
}
