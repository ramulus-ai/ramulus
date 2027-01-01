import { isDeepStrictEqual } from "node:util";
import { getNativeSyncSpec } from "@ramulus/agents";
import {
  LibraryEntry,
  LibraryResource,
  type LibraryTarget,
  type ProjectApplyRequest,
  type ProjectApplyResult,
  type ProjectExportBundle,
} from "@ramulus/core";
import { newId } from "../../../util/ids.ts";
import { CommandError } from "../../command-error.ts";
import type { CommandStore } from "../../ports.ts";
import { matchesSkillRevision, prepareSkillCommand } from "../skill-history.ts";
import type { SkillStoreService } from "../skill-store.ts";
import { sha256Hex } from "./markers.ts";

type Change = ProjectApplyResult["changes"][number];
type Item = ProjectExportBundle["entries"][number];
type Portable = { resource: Record<string, unknown>; requiresBinding?: boolean; treeDigest?: string };

/** Only carry declarative portable data. Credentials, linked paths and executable
 * packages must be bound or installed independently on the destination Host. */
function portable(resource: LibraryResource, treeDigest?: string): Portable {
  const reference = { resource: { kind: resource.kind, name: resource.name }, requiresBinding: true };
  switch (resource.kind) {
    case "hook":
    case "suite":
      return reference;
    case "profile": {
      if (
        resource.bundledSkills?.length ||
        resource.optionalLibraryMcp?.length ||
        resource.optionalLibrarySkills?.length
      )
        return reference;
      break;
    }
    case "skill": {
      const { linkedDir: _link, ...skill } = resource;
      return { resource: skill, ...(treeDigest ? { treeDigest } : {}) };
    }
    case "instruction": {
      const { linkedFile: _path, ...instruction } = resource;
      return { resource: instruction };
    }
    case "mcp": {
      const s = resource.server;
      if (s.transport === "stdio") {
        const { localOverride: _override, ...server } = s;
        if (s.localOverride || server.env.length || /[\\/:]/.test(server.command) || server.args.length)
          return reference;
        return { resource: { ...resource, server } };
      }
      const url = new URL(s.url);
      if (
        url.search ||
        url.hash ||
        url.username ||
        url.password ||
        s.headers?.length ||
        s.bearerCredentialId ||
        s.bearerTokenEnv ||
        s.headerAccounts?.length ||
        s.oauth ||
        s.activeHeaderAccountId
      )
        return reference;
      break;
    }
  }
  return { resource: { ...resource } };
}

export function exportBundle(repo: CommandStore, workspaceId: string, now: number): ProjectExportBundle {
  const ws = repo.workspace(workspaceId);
  if (!ws) throw new Error("Workspace unavailable");
  const out: ProjectExportBundle = {
    formatVersion: 2,
    workspaceName: ws.name,
    exportedAt: now,
    entries: [],
    globalDisableOverrides: [],
  };
  for (const entry of repo.library()) {
    if (entry.localOnly) continue;
    const targets = entry.targets.filter((t) => t.workspaceId === workspaceId && !t.executor.startsWith("@profile/"));
    if (!targets.length) continue;
    const executors = targets.filter((t) => t.mode !== "disable").map((t) => t.executor);
    const disabledExecutors = targets.filter((t) => t.mode === "disable").map((t) => t.executor);
    const { name, kind } = entry.resource;
    if (!executors.length) {
      out.globalDisableOverrides.push({ kind, name, executors: disabledExecutors });
      continue;
    }
    const pack = (r: LibraryResource, rev: number) =>
      portable(LibraryResource.parse(r), kind === "skill" ? repo.skillRevision?.(entry.id, rev)?.digest : undefined);
    const pins = targets.flatMap((t) => {
      if (!t.pinnedRevision || t.mode === "disable") return [];
      const saved = repo.libraryEntryRevision(entry.id, t.pinnedRevision);
      const data = saved ? pack(saved, t.pinnedRevision) : null;
      return [{ executor: t.executor, revision: t.pinnedRevision, ...(data && !data.requiresBinding ? data : {}) }];
    });
    out.entries.push({
      kind,
      name,
      ...pack(entry.resource, entry.revision),
      executors,
      disabledExecutors,
      disabled: !!entry.disabled,
      pins,
      ...(entry.group ? { group: entry.group } : {}),
      ...(entry.note ? { note: entry.note } : {}),
    });
  }
  return out;
}

function targets(values: LibraryTarget[]) {
  return values
    .map((t) => [t.executor, t.mode ?? "enable", t.pinnedRevision ?? 0])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
}

function needsFiles(r: LibraryResource) {
  return (
    r.kind === "skill" &&
    (r.hasCode ||
      r.assetFiles?.some((f) => !f.startsWith("references/") || !Object.hasOwn(r.references ?? {}, f.slice(11))))
  );
}

export function reviewBundle(
  repo: CommandStore,
  store: SkillStoreService,
  workspaceId: string,
  input: ProjectApplyRequest,
  now: number,
): ProjectApplyResult {
  const ws = repo.workspace(workspaceId);
  if (!ws || ws.archived) throw new Error("Workspace unavailable");
  const { bundle, mode } = input;
  const legacy = bundle.formatVersion === 1;
  const changes: Change[] = [];
  const writes: LibraryEntry[] = [];
  const keys = new Set<string>();
  const entries = repo.library();
  const touched: unknown[] = [];
  const check = (item: Item, override = false) => {
    const { name, kind } = item;
    const key = JSON.stringify([kind, name]);
    if (keys.has(key)) throw new CommandError("invalid", "Duplicate project resource");
    keys.add(key);
    const existing = entries.find((e) => e.resource.kind === kind && e.resource.name === name);
    const disabled = !!item.disabled;
    const change: Change = { kind, name, action: "skip", added: [], removed: [], disabled };
    changes.push(change);
    touched.push(
      existing ? [existing.id, existing.revision, existing.targets, existing.disabled, existing.offHere] : null,
    );
    const hold = (action: "missing" | "conflict", reason: NonNullable<Change["reason"]>) => {
      change.action = action;
      change.reason = reason;
    };
    if (kind === "hook") return hold("conflict", "approval");
    if (kind === "suite" || existing?.localOnly) return hold("conflict", "target");
    if (override && !existing) return hold("missing", "absent");
    if (!override && item.requiresBinding) return hold("missing", "binding");
    const parsed = LibraryResource.safeParse(override ? existing?.resource : item.resource);
    if (!parsed.success || parsed.data.kind !== kind || parsed.data.name !== name) return hold("conflict", "invalid");
    const cleaned = portable(parsed.data);
    if (!override && cleaned.requiresBinding) return hold("missing", "binding");
    const resource = override ? parsed.data : LibraryResource.parse(cleaned.resource);
    if (!override && existing) {
      const current = portable(LibraryResource.parse(existing.resource));
      if (current.requiresBinding || !isDeepStrictEqual(current.resource, cleaned.resource))
        return hold("conflict", "different");
      if (!legacy && disabled !== !!existing.disabled) return hold("conflict", "paused");
    }
    if (legacy && !existing) return hold("missing", "legacy");
    const matchesFiles = (res: LibraryResource, digest?: string, revision?: number) => {
      if (!needsFiles(res)) return true;
      return !!(
        existing &&
        digest &&
        revision &&
        repo.skillRevision?.(existing.id, revision)?.digest === digest &&
        matchesSkillRevision(
          store,
          repo.skillRevision?.(existing.id, revision),
          revision === existing.revision ? name : undefined,
        )
      );
    };
    if (!override && !matchesFiles(resource, item.treeDigest, existing?.revision)) return hold("missing", "files");
    const requested = [...item.executors, ...item.disabledExecutors];
    if (
      !requested.length ||
      new Set(requested).size !== requested.length ||
      requested.some(
        (id) =>
          id.startsWith("@profile/") || (id !== "ramulus" && !getNativeSyncSpec(id)?.supportedKinds.includes(kind)),
      )
    )
      return hold("conflict", "target");
    const pins = item.pins ?? [];
    if (
      new Set(pins.map((p) => p.executor)).size !== pins.length ||
      pins.some((p) => !item.executors.includes(p.executor))
    )
      return hold("conflict", "invalid");
    const local =
      existing?.targets.filter((t) => t.workspaceId === workspaceId && !t.executor.startsWith("@profile/")) ?? [];
    const desired: LibraryTarget[] = [];
    for (const executor of requested) {
      const pin = pins.find((p) => p.executor === executor);
      let rev = 0;
      if (pin) {
        const source = LibraryResource.safeParse(pin.resource);
        if (!source.success || source.data.kind !== kind) return hold("missing", "version");
        const prior = existing ? repo.libraryEntryRevision(existing.id, pin.revision) : null;
        if (
          prior &&
          isDeepStrictEqual(portable(LibraryResource.parse(prior)).resource, source.data) &&
          matchesFiles(prior, pin.treeDigest, pin.revision)
        )
          rev = pin.revision;
        else if (isDeepStrictEqual(source.data, resource) && matchesFiles(resource, pin.treeDigest, existing?.revision))
          rev = existing?.revision ?? 1;
        else return hold("missing", "version");
      }
      const next: LibraryTarget = {
        workspaceId,
        executor,
        ...(item.disabledExecutors.includes(executor) ? { mode: "disable" as const } : {}),
        ...(rev ? { pinnedRevision: rev } : {}),
      };
      const prev = local.find((t) => t.executor === executor);
      if (prev && mode === "merge" && !isDeepStrictEqual(targets([prev]), targets([next])))
        return hold("conflict", "different");
      desired.push(next);
    }
    if (mode === "merge" || override) desired.push(...local.filter((t) => !requested.includes(t.executor)));
    if (existing && isDeepStrictEqual(targets(local), targets(desired))) return;
    const delta = (list: LibraryTarget[], others: LibraryTarget[]) =>
      list.filter((t) => !others.some((o) => isDeepStrictEqual(targets([t]), targets([o])))).map((t) => t.executor);
    change.added = delta(desired, local);
    change.removed = delta(local, desired);
    change.action = existing ? "update" : "create";
    const keep =
      existing?.targets.filter((t) => t.workspaceId !== workspaceId || t.executor.startsWith("@profile/")) ?? [];
    const saved: LibraryEntry = existing
      ? { ...existing, revision: existing.revision + 1, updatedAt: now, targets: [...keep, ...desired] }
      : {
          resource,
          id: newId("lib"),
          revision: 1,
          createdAt: now,
          updatedAt: now,
          targets: desired,
          ...(disabled ? { disabled: true } : {}),
          ...(item.group ? { group: item.group } : {}),
          ...(item.note ? { note: item.note } : {}),
        };
    writes.push(LibraryEntry.parse(saved));
  };
  for (const item of bundle.entries) check(item);
  for (const off of bundle.globalDisableOverrides)
    check({ ...off, resource: {}, disabledExecutors: off.executors, executors: [] }, true);
  const version = sha256Hex(JSON.stringify([workspaceId, ws.path, mode, bundle, touched, changes]));
  const committed = !!input.version;
  if (committed && writes.length) {
    if (version !== input.version) throw new CommandError("library_changed", "The import plan changed. Review again.");
    repo.write(() => {
      for (const entry of writes) {
        if (entry.revision === 1 && entry.resource.kind === "skill") prepareSkillCommand(store, repo, entry.resource);
        repo.saveLibraryEntry(entry);
      }
    });
  }
  const count = (action: Change["action"]) => changes.filter((c) => c.action === action).length;
  return {
    version,
    committed,
    changes,
    applied: committed ? writes.length : 0,
    created: count("create"),
    updated: count("update"),
    skipped: count("skip"),
    missing: count("missing"),
    conflicts: count("conflict"),
  };
}
