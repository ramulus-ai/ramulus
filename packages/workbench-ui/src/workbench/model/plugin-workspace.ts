import type { HostSourceSummary } from "@ramulus/client";
import { PLUGIN_HOME, scopeIdentifier } from "@ramulus/core";
import { useMemo } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { useUi } from "../../state/ui-store.ts";
import { resolveDefaultCreateWorkspace } from "./inspector-workspace.ts";

// Library bundles belong to the primary Host. A saved Plugins selection can
// point at another Host, even when both use the same raw workspace ID.
export function openLibraryPluginCatalog(
  api: Pick<ShellApi, "host" | "ui" | "go">,
  primary: string | null | undefined,
) {
  const source = api.host.getState().hostSources?.find((s) => (primary ? s.reference === primary : s.local));
  openHostPluginCatalog(api, source?.key);
}

export function openHostPluginCatalog(api: Pick<ShellApi, "ui" | "go">, key: string | undefined) {
  if (key) api.ui.getState().set((s) => ({ filter: { ...s.filter, "plugins:host": key } }));
  api.go("plugins");
}

// The connection indicator and catalog must agree even if the workspace's Host is paused.
export function resolvePluginHost(
  sources: readonly HostSourceSummary[] | undefined,
  selected: string | undefined,
  current: HostSourceSummary | undefined,
) {
  const available = sources?.filter((source) => source.enabled) ?? [];
  const source =
    available.find((s) => s.key === selected) ??
    available.find((s) => s.key === current?.key) ??
    available.find((s) => s.local) ??
    available[0];
  return { available, source };
}

// Installations belong to a Host. A workspace provides the execution target for
// actions and an Agent conversation, never the identity of the catalog.
export function usePluginHost() {
  const host = useHostStore();
  const sources = useHostTree((s) => s.hostSources);
  const workspaces = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  const preferred = useUi((s) => s.ws || s.mobileScopeId);
  const selected = useUi((s) => s.filter["plugins:host"]);
  return useMemo(() => {
    const current = preferred ? host.directory?.sourceForWorkspace(preferred) : undefined;
    const { available, source } = resolvePluginHost(sources, selected, current);
    const candidates = workspaces.filter(
      (ws) =>
        !ws.unavailable &&
        !ws.archived &&
        ws.role !== "companion" &&
        (!source || host.directory?.sourceForWorkspace(ws.id)?.key === source.key),
    );
    const workspace = resolveDefaultCreateWorkspace(candidates, projects, preferred);
    const address = workspace?.id ?? (source?.reference ? scopeIdentifier(source.reference, PLUGIN_HOME) : PLUGIN_HOME);
    return { available, source, workspace, candidates, address, sourceCount: sources?.length };
  }, [host.directory, preferred, projects, selected, sources, workspaces]);
}

// Only plugin commands launched from Plugins follow its Host picker. The
// management-only PLUGIN_HOME address must never become an execution target.
export function usePluginCommandWorkspace(focused: string | null) {
  const destination = useUi((s) => s.dest);
  const { source, sourceCount, workspace } = usePluginHost();
  // In Companion the palette's fallback is the last Workbench workspace.
  // It does not identify a target chosen for this conversation.
  if (destination === "companion") return null;
  if (destination !== "plugins") return focused;
  if (!source && sourceCount !== undefined) return null;
  if (source?.capabilities && !source.capabilities.includes("read")) return null;
  return workspace?.id ?? null;
}
