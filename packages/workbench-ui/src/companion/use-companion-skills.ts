import {
  type CompanionInstanceConfig,
  type CompanionLibraryBinding,
  type HostCompanionDefaults,
  isCompanionLibraryEntryEnabled,
  type LibraryEntry,
  splitHostScope,
} from "@ramulus/core";
import { useMemo } from "react";
import { useEnsureDeferredSnapshot, useHostStore, useHostTree } from "../host.tsx";
import { useTabHidden } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { usePanelVisible } from "../ui/KeepAlivePanels.tsx";

const emptyLibrary: readonly LibraryEntry[] = [];

export function useCompanionSkills(config: CompanionInstanceConfig | null, defaults: HostCompanionDefaults | null) {
  const host = useHostStore();
  const hidden = useTabHidden();
  const visible = usePanelVisible() && !hidden;
  useEnsureDeferredSnapshot(visible, "library");
  const sourceKey = config && splitHostScope(config.companionId).sourceKey;
  const source = useHostTree((s) =>
    s.hostSources?.find((item) => (sourceKey ? item.reference === sourceKey : item.host?.id === config?.hostId)),
  );
  const online = useHostTree((s) => {
    if (!config || ((sourceKey || s.hostSources?.length) && !source)) return false;
    const owner = source ? source.host : s.host;
    if (!owner || owner.id !== config.hostId || (owner.dataEpoch && owner.dataEpoch !== config.dataEpoch)) return false;
    return source ? source.enabled && source.connection === "live" : s.connection === "live";
  });
  const library = useHostTree((s) =>
    source && host.directory?.hostState ? (host.directory.hostState(source.key)?.library ?? emptyLibrary) : s.library,
  );
  const local = useHostTree((s) => (source ? source.local : s.host?.kind === "local"));
  const canAddSkills = online && local && !host.client.deviceGrant && !!host.client.librarySkillsInstall;
  const editKey = config && JSON.stringify([config.hostId, config.dataEpoch, config.companionId]);
  const pendingBindings = useUi((s) => (editKey ? s.companionSkillEdits[editKey] : undefined));
  const resources = useMemo(
    () =>
      library.filter(
        (entry) =>
          !entry.disabled && !entry.offHere && (entry.resource.kind === "skill" || entry.resource.kind === "mcp"),
      ),
    [library],
  );
  const sharedBindings = defaults?.libraryBindings ?? [];
  const companionBindings = pendingBindings ?? config?.libraryBindings ?? [];
  const isEnabled = (id: string) => isCompanionLibraryEntryEnabled(sharedBindings, companionBindings, id);
  const bindingsFor = (entryId: string, enabled: boolean): CompanionLibraryBinding[] => {
    const others = companionBindings.filter((binding) => binding.entryId !== entryId);
    const pinnedRevision = companionBindings.findLast((binding) => binding.entryId === entryId)?.pinnedRevision ?? null;
    // Switching back to the shared value restores inheritance unless a local revision must be retained.
    if (pinnedRevision === null && enabled === isCompanionLibraryEntryEnabled(sharedBindings, [], entryId))
      return others;
    return [...others, { entryId, mode: enabled ? "enable" : "disable", pinnedRevision }];
  };
  return {
    config,
    editKey,
    savingBindings: !!pendingBindings,
    canAddSkills,
    online,
    resources,
    isEnabled,
    bindingsFor,
    enabledCount: resources.filter((entry) => isEnabled(entry.id)).length,
    empty: resources.length === 0,
  };
}
