import {
  type CompanionPublicMessage,
  classifyPrefixedEntityId,
  PLUGIN_HOME,
  resolveCompanionWorkspaceAccess,
  splitHostScope,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { useMemo } from "react";
import { useHostTree } from "../host.tsx";
import { isVirtualFileRoot } from "../model/file-reference.ts";
import { extractRamulusEntityCandidates } from "../model/ramulus-entities.ts";
import { pluginPreview } from "../plugins/channel.ts";
import { keyType, type ShellApi } from "../shell/api.ts";
import { useUi } from "../state/ui-store.ts";
import { sameCompanionRef, useCompanionSlice } from "./companion-ref.ts";
import { companionProjectWorkspaces } from "./companion-workspaces-model.ts";
import { companionIdOfTabKey, companionWorkspaceTarget, isBorrowedWorkbenchTabKey } from "./keys.ts";

// The composer sends workspace chips. CLI chat may instead name a workspace
// ID. Both are hints for display only, matched against the live grants below.
export function referencedPluginWorkspace(
  messages: readonly CompanionPublicMessage[],
  companionId: string,
  matterId: string | null,
) {
  const last = messages.findLast((m) => m.role === "user" && m.companionId === companionId && m.matterId === matterId);
  if (!last || (last.sourceKind !== "chat" && last.sourceKind !== "cli")) return;
  const roots = new Set<string>();
  for (const ref of last.refs) {
    if (ref.kind === "file" && ref.path === "" && ref.workspaceId) roots.add(ref.workspaceId);
  }
  if (last.text.includes("w-")) {
    for (const token of extractRamulusEntityCandidates(last.text)) {
      if (classifyPrefixedEntityId(token)?.kind === "workspace") roots.add(token);
    }
  }
  return roots.size === 1 ? roots.values().next().value : undefined;
}

// The palette and draft card share a choice for this Companion only. Never
// substitute the last Workbench workspace or another Host's workspace policy.
export function useCompanionPluginWorkspace(api: ShellApi, companionId: string | null, tab?: string | null) {
  const id = pluginPreview ? companionId : null;
  const selected = useUi((s) => (id ? s.selectedCompanionRef : null));
  const companion = useHostTree(
    id ? (s) => (s.allCompanions ?? s.companions)?.find((c) => c.companionId === id) : null,
  );
  const config = useCompanionSlice(id, (s) => (id ? s.companionConfigs?.[id] : null));
  const key = `plugins:workspace:${companion?.hostId}:${companion?.dataEpoch}:${id}`;
  const choice = useUi((s) => id && s.filter[key]);
  const conversation = useCompanionSlice(choice ? null : id, (s) => {
    if (!id || choice) return;
    return api.host.getCompanionConversation?.(id) ?? s.companionConversations?.[id];
  });
  const referenced = useMemo(
    () =>
      id && conversation && !conversation.hasNewer
        ? referencedPluginWorkspace(conversation.messages, id, conversation.matterId ?? null)
        : undefined,
    [conversation, id],
  );
  const sourceKey = id && splitHostScope(id).sourceKey;
  const source = useHostTree(sourceKey ? (s) => s.hostSources?.find((h) => h.reference === sourceKey) : null);
  const host = useHostTree(id ? (s) => (api.host.directory ? source?.host : s.host) : null);
  const defaults = useHostTree(
    id ? (s) => (source ? api.host.directory?.hostState?.(source.key)?.companionDefaults : s.companionDefaults) : null,
  );
  const workspaces = useHostTree(id ? (s) => s.workspaces : null);
  const borrowed = !!id && !!tab && isBorrowedWorkbenchTabKey(tab);
  const tabWorkspace = useHostTree(
    borrowed ? (s) => api.dests.workbench.tabs?.wsOf?.(tab, s, api.ui.getState()) : null,
  );
  return useMemo(() => {
    if (
      !id ||
      !companion ||
      companion.status !== "active" ||
      !config ||
      config.status !== "active" ||
      !sameCompanionRef(companion, config) ||
      (selected && !sameCompanionRef(companion, selected)) ||
      !host ||
      host.id !== companion.hostId ||
      host.dataEpoch !== companion.dataEpoch ||
      !host.compatibility?.features.includes("plugins-v1") ||
      defaults?.hostId !== host.id ||
      !workspaces ||
      (source && (!source.enabled || (source.capabilities && !source.capabilities.includes("read"))))
    )
      return null;
    const type = tab && keyType(tab);
    if (tab && !borrowed && (type === "companion-memory" || type === "file" || companionIdOfTabKey(tab) !== id))
      return null;
    const linked = tab && type === "companion-workspace" ? companionWorkspaceTarget(tab).workspaceId : tabWorkspace;
    const fixed = borrowed || type === "companion-workspace";
    if (fixed && !linked) return null;
    const candidates = companionProjectWorkspaces(workspaces, host.id, id).flatMap((ws) => {
      const workspaceId = unscopeIdentifier(ws.id);
      if ((fixed && linked !== ws.id) || ws.unavailable || workspaceId === PLUGIN_HOME || isVirtualFileRoot(ws.id))
        return [];
      const access = resolveCompanionWorkspaceAccess(
        config.workspaceGrants,
        { workspaceId, projectId: unscopeIdentifier(ws.projectId) },
        defaults.defaultWorkspacePolicy,
      );
      if (access === "none") return [];
      return [
        { ws, readOnly: access === "read-only" || (config.permissionMode ?? defaults.permissionMode) === "read-only" },
      ];
    });
    if (!candidates.length) return null;
    const target = fixed ? linked : choice || referenced;
    const current = target
      ? candidates.find(({ ws }) => ws.id === target)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    const canAuthor = !source?.capabilities && host.compatibility.features.includes("plugin-script-loader-v1");
    return { key, current, candidates, canAuthor };
  }, [
    id,
    companion,
    config,
    selected,
    choice,
    referenced,
    key,
    host,
    source,
    defaults,
    workspaces,
    borrowed,
    tab,
    tabWorkspace,
  ]);
}

export type CompanionPluginWorkspace = NonNullable<ReturnType<typeof useCompanionPluginWorkspace>>;

export function choosePluginWorkspace(
  api: ShellApi,
  anchor: HTMLElement,
  { key, current, candidates }: CompanionPluginWorkspace,
  onSelect?: (workspace: Workspace) => void,
) {
  const projects = new Map(api.host.getState().projects.map((p) => [p.id, p.name]));
  api.overlays.menu(anchor, [
    { search: { label: api.t("plans.workspaceSearch"), empty: api.t("draft.target.wsEmpty") } },
    ...candidates.map(({ ws, readOnly }) => ({
      label: ws.name,
      sub: [
        projects.get(ws.projectId),
        ws.branch !== ws.name && ws.branch,
        ws.path,
        readOnly && api.t("perm.read-only"),
      ]
        .filter(Boolean)
        .join(" · "),
      icon: ws.git ? ("branch" as const) : ("folder" as const),
      checked: current?.ws.id === ws.id,
      run: () => {
        api.ui.getState().set((s) => ({ filter: { ...s.filter, [key]: ws.id } }));
        onSelect?.(ws);
      },
    })),
  ]);
}
