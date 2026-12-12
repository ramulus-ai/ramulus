import {
  type CommandOf,
  type LibraryEntry,
  type LibraryResource,
  type LibraryTarget,
  libraryNativeHookEvent,
  normalizeBuiltinSkillsPolicy,
  sameLibraryHook,
} from "@ramulus/core";
import { newId } from "../util/ids.ts";
import { CommandError } from "./command-error.ts";
import type { CommandStore } from "./ports.ts";

export type LibraryCommand = CommandOf<
  | "library.add"
  | "library.update"
  | "library.remove"
  | "library.removeBatch"
  | "library.setDisabled"
  | "library.setOffHere"
  | "library.target"
  | "library.targetBatch"
  | "library.settings.update"
>;

function checkName(repo: CommandStore, resource: LibraryResource, id?: string) {
  if (
    repo
      .library()
      .some(
        (entry) => entry.id !== id && entry.resource.kind === resource.kind && entry.resource.name === resource.name,
      )
  ) {
    throw new CommandError("library_name_taken", "A Library entry with this name already exists");
  }
}

function applyTargetChange(
  repo: CommandStore,
  entry: LibraryEntry,
  target: LibraryTarget,
  enabled: boolean,
  inherit: boolean | undefined,
  revision: number | undefined,
): LibraryTarget[] | null {
  const { workspaceId, executor } = target;
  if (enabled && entry.resource.kind === "hook" && entry.revision !== revision) {
    throw new CommandError("library_changed", "Entry was modified; reopen before saving");
  }
  if (workspaceId !== null) {
    const ws = repo.workspace(workspaceId);
    if (!ws || (enabled && ws.archived)) throw new CommandError("not_found", "Available workspace not found");
  }
  if (enabled && entry.resource.kind === "hook" && !libraryNativeHookEvent(executor, entry.resource.event)) {
    throw new CommandError("unsupported", "This Agent does not support the selected Hook event");
  }

  const sameSlot = (t: LibraryTarget) => t.workspaceId === workspaceId && t.executor === executor;
  const globalTarget = entry.targets.find((t) => t.workspaceId === null && t.executor === executor);
  const globalEnabled = Boolean(globalTarget && (globalTarget.mode ?? "enable") !== "disable");
  const rest = entry.targets.filter((t) => !sameSlot(t));

  let nextTargets: LibraryTarget[];
  if (workspaceId === null) {
    if (enabled) {
      const next: LibraryTarget = {
        workspaceId: null,
        executor,
        ...(target.pinnedRevision !== undefined ? { pinnedRevision: target.pinnedRevision } : {}),
      };
      nextTargets = [...rest, next];
    } else {
      // Turning off global also drops redundant workspace-level "disable" overrides for this executor.
      nextTargets = rest.filter((t) => !(t.workspaceId !== null && t.executor === executor && t.mode === "disable"));
    }
  } else if (inherit) {
    nextTargets = rest;
  } else if (enabled) {
    if (globalEnabled && !target.pinnedRevision) {
      // Global is already enabled with default revision; simply remove any workspace override.
      nextTargets = rest;
    } else {
      const next: LibraryTarget = {
        workspaceId,
        executor,
        ...(target.pinnedRevision !== undefined ? { pinnedRevision: target.pinnedRevision } : {}),
      };
      nextTargets = [...rest, next];
    }
  } else if (globalEnabled) {
    // Global is enabled, so store an explicit workspace-level disable override.
    nextTargets = [...rest, { workspaceId, executor, mode: "disable" }];
  } else {
    nextTargets = rest;
  }

  if (JSON.stringify(nextTargets) === JSON.stringify(entry.targets)) return null;
  return nextTargets;
}

export function changeLibrary(repo: CommandStore, cmd: LibraryCommand, now: () => number) {
  if (cmd.type === "library.settings.update") {
    const sets = cmd.settings.instructionSets.some((s) => s.id === "default")
      ? cmd.settings.instructionSets
      : [{ id: "default", name: "Default" }, ...cmd.settings.instructionSets];
    const activeId = sets.some((s) => s.id === cmd.settings.activeInstructionSetId)
      ? cmd.settings.activeInstructionSetId
      : (sets[0]?.id ?? "default");
    repo.saveLibrarySettings({
      ...cmd.settings,
      builtinSkills: normalizeBuiltinSkillsPolicy(cmd.settings.builtinSkills),
      instructionSets: sets,
      activeInstructionSetId: activeId,
    });
    return null;
  }

  if (cmd.type === "library.add") {
    checkName(repo, cmd.resource);
    const id = newId("lib");
    // Security invariant: Hook entries ALWAYS start with zero targets and require explicit approval via library.target.
    const initialTargets: LibraryTarget[] = [];
    if (cmd.targets?.length && cmd.resource.kind !== "hook") {
      for (const target of cmd.targets) {
        if (target.workspaceId !== null) {
          const ws = repo.workspace(target.workspaceId);
          if (!ws || ws.archived) throw new CommandError("not_found", "Available workspace not found");
        }
        initialTargets.push(target);
      }
    }
    const ts = now();
    repo.saveLibraryEntry({
      id,
      resource: cmd.resource,
      revision: 1,
      createdAt: ts,
      updatedAt: ts,
      ...(cmd.offHere ? { offHere: true } : {}),
      ...(cmd.localOnly ? { localOnly: true } : {}),
      ...(cmd.pluginBundle ? { pluginBundle: cmd.pluginBundle } : {}),
      ...(cmd.homeOrigin ? { homeOrigin: cmd.homeOrigin } : {}),
      ...(cmd.note ? { note: cmd.note } : {}),
      ...(cmd.group ? { group: cmd.group } : {}),
      ...(cmd.origin ? { origin: cmd.origin } : {}),
      targets: initialTargets,
    });
    return { entryId: id };
  }

  if (cmd.type === "library.removeBatch") {
    let removedCount = 0;
    for (const item of cmd.entries) {
      const targetEntry = repo.libraryEntry(item.entryId);
      if (!targetEntry) continue;
      if (targetEntry.revision !== item.revision) {
        throw new CommandError("library_changed", "Entry was modified; reopen before removing");
      }
      repo.deleteLibraryEntry(targetEntry.id);
      removedCount += 1;
    }
    return { removedCount: String(removedCount) };
  }

  if (cmd.type === "library.targetBatch") {
    const ts = now();
    let updatedCount = 0;
    for (const entryId of cmd.entryIds) {
      const entry = repo.libraryEntry(entryId);
      if (!entry) throw new CommandError("not_found", `Library entry not found: ${entryId}`);
      const nextTargets = applyTargetChange(
        repo,
        entry,
        { workspaceId: cmd.workspaceId, executor: cmd.executor },
        cmd.enabled,
        cmd.inherit,
        cmd.revisions?.[entryId],
      );
      if (!nextTargets) continue;
      repo.saveLibraryEntry({
        ...entry,
        targets: nextTargets,
        revision: entry.revision + 1,
        updatedAt: ts,
      });
      updatedCount += 1;
    }
    return { updatedCount: String(updatedCount) };
  }

  const entry = repo.libraryEntry(cmd.entryId);
  if (!entry) throw new CommandError("not_found", "Library entry not found");

  if (cmd.type === "library.setDisabled") {
    const nextDisabled = cmd.disabled ? true : undefined;
    if (Boolean(entry.disabled) === Boolean(nextDisabled)) return null;
    const { disabled: _prev, ...rest } = entry;
    repo.saveLibraryEntry({
      ...rest,
      ...(nextDisabled ? { disabled: true } : {}),
      revision: entry.revision + 1,
      updatedAt: now(),
    });
    return null;
  }

  if (cmd.type === "library.setOffHere") {
    const nextOffHere = cmd.offHere ? true : undefined;
    if (Boolean(entry.offHere) === Boolean(nextOffHere)) return null;
    const { offHere: _prev, ...rest } = entry;
    repo.saveLibraryEntry({
      ...rest,
      ...(nextOffHere ? { offHere: true } : {}),
      revision: entry.revision + 1,
      updatedAt: now(),
    });
    return null;
  }

  if (
    (cmd.type !== "library.target" || (cmd.enabled && entry.resource.kind === "hook")) &&
    entry.revision !== cmd.revision
  ) {
    throw new CommandError("library_changed", "Entry was modified; reopen before saving");
  }

  if (cmd.type === "library.remove") {
    repo.deleteLibraryEntry(entry.id);
    return null;
  }

  if (cmd.type === "library.update") {
    if (entry.resource.kind !== cmd.resource.kind) throw new CommandError("invalid", "Cannot change entry kind");
    checkName(repo, cmd.resource, entry.id);
    const hookChanged =
      entry.resource.kind === "hook" && cmd.resource.kind === "hook" && !sameLibraryHook(entry.resource, cmd.resource);
    const {
      note: prevNote,
      group: prevGroup,
      origin: prevOrigin,
      offHere: prevOffHere,
      localOnly: prevLocalOnly,
      removedUpstream: prevRemovedUpstream,
      homeOrigin: prevHomeOrigin,
      ...base
    } = entry;
    const nextNote = cmd.note === null ? undefined : (cmd.note ?? prevNote);
    const nextGroup = cmd.group === null ? undefined : (cmd.group ?? prevGroup);
    const nextOrigin = cmd.origin ?? prevOrigin;
    const nextOffHere = cmd.offHere !== undefined ? (cmd.offHere ? true : undefined) : prevOffHere;
    const nextLocalOnly = cmd.localOnly !== undefined ? (cmd.localOnly ? true : undefined) : prevLocalOnly;
    const nextRemovedUpstream =
      cmd.removedUpstream !== undefined ? (cmd.removedUpstream ? true : undefined) : prevRemovedUpstream;
    const nextHomeOrigin = cmd.homeOrigin === null ? undefined : (cmd.homeOrigin ?? prevHomeOrigin);
    repo.saveLibraryEntry({
      ...base,
      resource: cmd.resource,
      targets: hookChanged ? [] : entry.targets,
      ...(nextNote ? { note: nextNote } : {}),
      ...(nextGroup ? { group: nextGroup } : {}),
      ...(nextOrigin ? { origin: nextOrigin } : {}),
      ...(nextOffHere ? { offHere: true } : {}),
      ...(nextLocalOnly ? { localOnly: true } : {}),
      ...(nextRemovedUpstream ? { removedUpstream: true } : {}),
      ...(nextHomeOrigin ? { homeOrigin: nextHomeOrigin } : {}),
      revision: entry.revision + 1,
      updatedAt: now(),
    });
    return null;
  }

  // library.target
  const nextTargets = applyTargetChange(repo, entry, cmd.target, cmd.enabled, cmd.inherit, cmd.revision);
  if (!nextTargets) return null;
  repo.saveLibraryEntry({
    ...entry,
    targets: nextTargets,
    revision: entry.revision + 1,
    updatedAt: now(),
  });
  return null;
}
