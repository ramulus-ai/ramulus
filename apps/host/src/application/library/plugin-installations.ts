import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type LibraryEntry,
  LibraryPluginEntry,
  LibraryResource,
  type LibraryTarget,
  type PluginChange,
  type PluginImpact,
  sameLibraryHook,
} from "@ramulus/core";
import { z } from "zod";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { BundleHead, BundleMember, BundleVersion, PendingDelivery, SkillDelivery } from "../plugins/ports.ts";
import type { CommandStore } from "../ports.ts";
import { reviewBundle } from "./plugin-change.ts";
import { existingTree, PluginFiles, resourceDigest } from "./plugin-files.ts";
import { NativeObjectClaims } from "./plugin-object-claims.ts";
import { computeSkillDirDigest, extractSkillMetadataFromDir, type SkillStoreService } from "./skill-store.ts";

export type BundleContribution =
  { key: string; skillDir: string; name: string } | { key: string; resource: LibraryResource };

// Earlier registries list the entries that were active just before a bundle
// was turned off. These private fields must not reach the Client projection.
const LegacyPlugin = LibraryPluginEntry.extend({
  paused: z.array(z.string()).optional(),
  directoryDigest: z.string().optional(),
});

type PreparedRecovery = { version: BundleVersion; entries: LibraryEntry[]; deliveries: SkillDelivery[] };

function assertCompatible(previous: LibraryPluginEntry, next: LibraryPluginEntry) {
  if (
    previous.source !== next.source ||
    previous.format !== next.format ||
    (previous.subpath || null) !== (next.subpath || null)
  ) {
    throw new Error("Plugin source conflict");
  }
}

function itemName(item: BundleContribution) {
  return "skillDir" in item ? item.name : item.resource.name;
}

function renamedSkill(name: string, bundle: string) {
  return `${name}-${bundle}`.slice(0, 64).replace(/-+$/, "");
}

function pendingFor(repo: CommandStore, name: string) {
  return repo.plugins.pendingDeliveries().filter((item) => item.id === `library:${name}`);
}

function deliveryStatus(items: PendingDelivery[]): PendingDelivery["status"] | undefined {
  if (items.some((item) => item.status === "needsAttention")) return "needsAttention";
  return items.length ? "pending" : undefined;
}

export class BundleInstallations {
  readonly files: PluginFiles;
  readonly #repo: CommandStore;
  readonly #legacyConflicts = new Map<string, LibraryPluginEntry>();
  #unreadableRegistry = false;
  readonly #damaged = new Set<string>();

  constructor(repo: CommandStore, skills: SkillStoreService) {
    this.#repo = repo;
    this.files = new PluginFiles(skills, new NativeObjectClaims(repo));
  }

  /** The registry is a read-only migration source. A committed tombstone prevents resurrection. */
  recover(
    legacyDir: string,
    describe: (record: LibraryPluginEntry) => BundleContribution[],
    now: () => number = Date.now,
  ) {
    try {
      this.files.collectScratch(now());
      this.files.collectUncommitted(now());
    } catch {
      // An unavailable staging area must not block opening a healthy Library.
    }
    const path = join(legacyDir, "registry.json");
    if (existsSync(path)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (!Array.isArray(raw)) throw new Error("Invalid plugin registry");
        const records = raw.map((row) => LegacyPlugin.safeParse(row));
        for (const parsed of records) {
          if (!parsed.success) {
            this.#unreadableRegistry = true;
            continue;
          }
          const { paused, directoryDigest, ...record } = parsed.data;
          if (this.#repo.plugins.bundle(record.name)) continue;
          try {
            if (
              records.filter((other) => other.success && other.data.name === record.name).length !== 1 ||
              !/^[a-z0-9][a-z0-9-]{0,63}$/.test(record.name) ||
              resolve(record.dirPath) !== resolve(legacyDir, record.name)
            )
              throw new Error("Ambiguous legacy plugin");
            const source = this.files.stage(record.dirPath, record.name, "bundle");
            if (directoryDigest !== undefined && directoryDigest !== computeSkillDirDigest(record.dirPath))
              throw new Error("Legacy plugin changed locally");
            const items = describe(record);
            const owned = this.#repo.library().filter((entry) => entry.pluginBundle === record.name);
            const ids = new Set(record.entryIds);
            if (
              ids.size !== record.entryIds.length ||
              (ids.size > 0 && (ids.size !== owned.length || owned.some((e) => !ids.has(e.id))))
            ) {
              throw new Error("Ambiguous legacy plugin entries");
            }
            const previouslyActive = paused ? new Set(paused) : null;
            if (
              previouslyActive &&
              (previouslyActive.size !== paused?.length || [...previouslyActive].some((id) => !ids.has(id)))
            )
              throw new Error("Ambiguous legacy activation state");
            const members: BundleMember[] = [];
            const used = new Set<string>();
            for (const entry of owned) {
              const matches = items.filter((item) => {
                if ("skillDir" in item)
                  return (
                    entry.resource.kind === "skill" &&
                    (item.name === entry.resource.name || renamedSkill(item.name, record.name) === entry.resource.name)
                  );
                return entry.resource.kind === item.resource.kind && entry.resource.name === item.resource.name;
              });
              const item = matches[0];
              if (!item || matches.length !== 1 || used.has(item.key)) throw new Error("Ambiguous legacy contribution");
              used.add(item.key);
              const { resource, skillDigest } = this.#prepare(item, entry.resource.name);
              // Old profiles wrote model and effort last. Keep the stored
              // representation for subsequent local edit and removal checks.
              const digest = resourceDigest(entry.resource);
              if (resourceDigest(resource) !== digest && !isDeepStrictEqual(resource, entry.resource))
                throw new Error("Legacy entry changed locally");
              if (skillDigest && existingTree(this.files.projectionPath(entry.resource.name)) !== skillDigest)
                throw new Error("Legacy Skill changed locally");
              members.push({
                key: item.key,
                id: entry.id,
                name: entry.resource.name,
                revision: entry.revision,
                resourceDigest: digest,
                ...(skillDigest ? { skillDigest } : {}),
                paused: record.disabled ? !!previouslyActive && !previouslyActive.has(entry.id) : !!entry.disabled,
              });
            }
            this.#repo.write(() => {
              const version = {
                record: { ...record, entryIds: members.map((m) => m.id) },
                members,
                digest: source.digest,
              };
              this.#repo.plugins.activateBundle(0, version, []);
              this.files.adopt(version);
            });
          } catch {
            this.#legacyConflicts.set(record.name, { ...record, delivery: "needsAttention" });
          }
        }
      } catch {
        this.#unreadableRegistry = true;
      }
    }
    const quarantine: string[] = [];
    for (const head of this.#repo.plugins.bundles()) {
      if (head.removed) continue;
      try {
        this.#verify(head);
      } catch {
        // Quarantine only the affected bundle. Retain its original members,
        // targets and per-entry pauses so a verified repair can be enabled.
        if (this.#restorePrevious(head, now())) continue;
        this.#damaged.add(head.record.name);
        if (!head.record.disabled) quarantine.push(head.record.name);
      }
    }
    for (const name of this.#damaged) {
      for (const item of pendingFor(this.#repo, name)) {
        try {
          this.files.restoreBefore(item);
        } catch {
          // Preserve the original bytes. A broken backup cannot prevent
          // quarantine or make the rest of the Library unavailable.
        }
      }
    }
    for (const name of quarantine) this.toggle(name, true, now(), true);
    this.reconcile();
  }

  /** Restore content, never a snapshot of user decisions. Only a previously
   * delivered, fully verified text Skill bundle can switch automatically. */
  #restorePrevious(head: BundleHead, now: number) {
    const { name } = head.record;
    // Native commands live in Library settings, outside the Skill members.
    // Never change their ownership or approval by rolling back a Skill.
    if (
      head.record.counts.commands ||
      head.record.recovery ||
      !head.members.length ||
      pendingFor(this.#repo, name).length
    )
      return false;
    try {
      const seen = new Set([head.digest]);
      for (const candidate of this.#repo.plugins.deliveredBundles(name, head.generation)) {
        if (seen.has(candidate.digest)) continue;
        seen.add(candidate.digest);
        let prepared: PreparedRecovery | null;
        try {
          prepared = this.#prepareRecovery(head, candidate, now);
        } catch {
          continue;
        }
        if (!prepared) continue;
        this.#commit(head.generation, prepared.version, prepared.entries, prepared.deliveries, true);
        return true;
      }
    } catch {
      // A damaged historical row or a failed transaction cannot block startup.
    }
    return false;
  }

  #prepareRecovery(head: BundleHead, candidate: BundleHead, now: number): PreparedRecovery | null {
    assertCompatible(head.record, candidate.record);
    if (
      candidate.removed ||
      candidate.record.counts.commands ||
      candidate.record.name !== head.record.name ||
      candidate.record.installedAt !== head.record.installedAt ||
      candidate.members.length !== head.members.length
    )
      return null;
    const old = new Map(candidate.members.map((member) => [member.id, member]));
    const entries: LibraryEntry[] = [];
    const members: BundleMember[] = [];
    const deliveries: SkillDelivery[] = [];
    this.files.verifyBundle(candidate.record.name, candidate.digest, candidate.record.dirPath);
    for (const member of head.members) {
      const previous = old.get(member.id);
      if (
        !previous?.skillDigest ||
        previous.retired ||
        !member.skillDigest ||
        member.retired ||
        previous.name !== member.name ||
        previous.key !== member.key
      )
        return null;
      const entry = this.#repo.libraryEntry(member.id);
      const resource = this.#repo.libraryEntryRevision(previous.id, previous.revision);
      if (
        !entry ||
        entry.pluginBundle !== head.record.name ||
        entry.revision !== member.revision ||
        resourceDigest(entry.resource) !== member.resourceDigest ||
        !resource ||
        resourceDigest(resource) !== previous.resourceDigest ||
        resource.kind !== "skill" ||
        entry.resource.kind !== "skill" ||
        resource.name !== member.name ||
        resource.linkedDir ||
        resource.hasCode ||
        entry.resource.linkedDir ||
        entry.resource.hasCode ||
        resource.disableModelInvocation !== entry.resource.disableModelInvocation ||
        resource.userInvocable !== entry.resource.userInvocable ||
        resource.routerPolicy !== entry.resource.routerPolicy ||
        resource.source !== entry.resource.source ||
        resource.domain !== entry.resource.domain ||
        this.#repo.plugins.skillRevision(previous.id, previous.revision) !== previous.skillDigest ||
        existingTree(this.files.projectionPath(member.name)) !== member.skillDigest
      )
        return null;
      this.files.verifySkill(previous.name, previous.skillDigest, true);
      for (const target of entry.targets) {
        if (!target.pinnedRevision) continue;
        const pinned = this.#repo.plugins.skillProjection(member.id, target.pinnedRevision);
        if (!pinned) return null;
        this.files.verifySkill(member.name, pinned, true);
      }
      const revision = entry.revision + 1;
      const origin = {
        kind: "plugin" as const,
        pluginName: head.record.name,
        source: head.record.source,
        importedAt: now,
        ...(candidate.record.version ? { version: candidate.record.version } : {}),
      };
      entries.push({ ...entry, resource, revision, updatedAt: now, origin });
      members.push({ ...previous, revision, paused: head.record.disabled ? !!member.paused : !!entry.disabled });
      if (previous.skillDigest !== member.skillDigest)
        deliveries.push({ name: member.name, before: member.skillDigest, after: previous.skillDigest });
    }
    const version: BundleVersion = {
      record: { ...candidate.record, disabled: head.record.disabled, updatedAt: now, recovery: "restored" },
      digest: candidate.digest,
      members,
    };
    return { version, entries, deliveries };
  }

  #verify(head: BundleHead) {
    this.files.verifyBundle(head.record.name, head.digest, head.record.dirPath);
    for (const member of head.members) {
      if (member.retired || !member.skillDigest) continue;
      if (this.#repo.plugins.skillRevision(member.id, member.revision) !== member.skillDigest)
        throw Error("Plugin Skill revision missing");
      this.files.verifySkill(member.name, member.skillDigest);
    }
  }

  list() {
    const pending = this.#repo.plugins.pendingDeliveries();
    const records = this.#repo.plugins
      .bundles()
      .filter((head) => !head.removed)
      .map(({ record, generation }) => {
        const delivery = deliveryStatus(pending.filter((item) => item.id === `library:${record.name}`));
        return {
          ...record,
          generation,
          ...(this.#damaged.has(record.name)
            ? { delivery: "needsAttention" as const, recovery: "needsRepair" as const }
            : delivery
              ? { delivery }
              : {}),
        };
      });
    return [...records, ...this.#legacyConflicts.values()];
  }

  reconcile() {
    for (const item of this.#repo.plugins.pendingDeliveries()) {
      let status: "needsAttention" | "delivered" = "delivered";
      try {
        if (item.after && this.#damaged.has(item.id.slice("library:".length))) throw Error("Plugin needs repair");
        this.files.deliver(item);
      } catch {
        status = "needsAttention";
      }
      if (item.status !== status) this.#repo.write(() => this.#repo.plugins.finishDelivery(item, status));
    }
  }

  #prepare(item: BundleContribution, name: string, repair = false, preview = false) {
    if (!("skillDir" in item)) {
      if (!LibraryResource.safeParse(item.resource).success)
        throw new CommandError("invalid", "Plugin contains an invalid Library resource");
      return { resource: item.resource, skillDigest: null };
    }
    if (preview)
      return this.files.inspect(
        item.skillDir,
        name,
        "skill",
        (stored) => ({ resource: extractSkillMetadataFromDir(stored.dir, { name }), skillDigest: stored.digest }),
        item.name === name ? undefined : name,
      );
    const stored = this.files.stage(item.skillDir, name, "skill", {
      repair,
      ...(item.name !== name ? { rewriteName: name } : {}),
    });
    return { resource: extractSkillMetadataFromDir(stored.dir, { name }), skillDigest: stored.digest };
  }

  #current(name: string) {
    const head = this.#repo.plugins.bundle(name);
    if (!head || head.removed) throw new Error(`Plugin not found: ${name}`);
    return head;
  }

  #commit(
    expected: number,
    version: BundleVersion,
    entries: LibraryEntry[],
    deliveries: SkillDelivery[],
    verified = false,
  ) {
    this.#repo.write(() => {
      this.#repo.plugins.activateBundle(expected, version, deliveries);
      for (const entry of entries) this.#repo.saveLibraryEntry(entry);
      this.files.adopt(version);
      if (verified || deliveries.length)
        this.#repo.afterCommit(() => {
          if (verified) this.#damaged.delete(version.record.name);
          if (deliveries.length) this.reconcile();
        });
    });
    const entry = this.list().find((p) => p.name === version.record.name);
    if (!entry) throw new Error("Missing committed plugin");
    return entry;
  }

  activate(
    expected: number,
    record: LibraryPluginEntry,
    digest: string,
    items: BundleContribution[],
    targets: LibraryTarget[],
    review?: { input: PluginChange; dir: string },
  ): { record: LibraryPluginEntry; impact?: PluginImpact } {
    const { name, updatedAt: now } = record;
    if (this.#legacyConflicts.has(name) || this.#unreadableRegistry) throw new Error("Plugin registry conflict");
    const head = this.#repo.plugins.bundle(name);
    if ((head?.generation ?? 0) !== expected) throw new Error("Plugin generation conflict");
    if (head) assertCompatible(head.record, record);
    const previous = head?.removed ? null : head;
    const repairing = previous?.record.disabled && this.#damaged.has(name);
    if (!review && pendingFor(this.#repo, name).length && !repairing) this.reconcile();
    const pending = pendingFor(this.#repo, name);
    if (pending.length && !repairing) throw new Error("Pending Skill delivery conflict");
    const interrupted = new Map(pending.map((item) => [item.name, item]));
    const bases = new Map<string, string | null>();
    // An explicit same-source repair can select a new object. The damaged
    // bytes remain untouched and the replacement stays disabled.
    if (previous && !repairing) this.files.verifyBundle(name, previous.digest, previous.record.dirPath);
    if (review && !previous) throw new CommandError("command_conflict", "Plugin removed during review");
    const existing = new Map((previous?.members ?? []).map((member) => [member.key, member]));
    const all = this.#repo.library();
    const byId = new Map(all.map((entry) => [entry.id, entry]));
    const ids = new Set([...existing.values()].map((m) => m.id));
    if (all.some((entry) => entry.pluginBundle === name && !ids.has(entry.id)))
      throw new CommandError("command_conflict", "Plugin has orphaned Library entries");
    const reserved = new Map(all.map((entry) => [`${entry.resource.kind}:${entry.resource.name}`, entry.id]));
    const members: BundleMember[] = [];
    const entries: LibraryEntry[] = [];
    const deliveries: SkillDelivery[] = [];
    const keys = new Set<string>();
    const origin = {
      kind: "plugin" as const,
      pluginName: name,
      source: record.source,
      ...(record.version ? { version: record.version } : {}),
      importedAt: now,
    };
    for (const member of existing.values()) {
      const entry = byId.get(member.id);
      if (
        !entry ||
        entry.pluginBundle !== name ||
        (!review && resourceDigest(entry.resource) !== member.resourceDigest)
      ) {
        throw new CommandError("command_conflict", "Plugin Library entry changed locally");
      }
      if (!member.skillDigest) continue;
      const actual = existingTree(this.files.projectionPath(member.name));
      const delivery = interrupted.get(member.name);
      if (delivery && delivery.after !== member.skillDigest) throw new Error("Pending Skill delivery conflict");
      if (
        actual !== member.skillDigest &&
        (!review || repairing || member.retired || !items.some((item) => item.key === member.key))
      ) {
        // Repair may replace only the exact pre-delivery content. Never
        // infer a base from unknown local edits or retire an unresolved Skill.
        if (
          !delivery ||
          actual !== delivery.before ||
          !items.some((item) => item.key === member.key && "skillDir" in item)
        )
          throw new CommandError("command_conflict", "Local edits detected. Plugin Skill changed locally");
      }
      interrupted.delete(member.name);
      bases.set(member.name, actual);
    }
    if (interrupted.size) throw new Error("Pending Skill delivery conflict");
    for (const item of items) {
      if (keys.has(item.key)) throw new Error("Duplicate plugin contribution");
      keys.add(item.key);
      const prior = existing.get(item.key);
      const old = prior ? byId.get(prior.id) : undefined;
      const id = old?.id ?? newId("lib");
      let finalName = itemName(item);
      if ("skillDir" in item) {
        if (prior) finalName = prior.name;
        else if (reserved.has(`skill:${finalName}`)) finalName = renamedSkill(finalName, name);
      }
      const { resource, skillDigest } = this.#prepare(
        item,
        finalName,
        repairing || previous?.record.recovery === "restored",
        !!review,
      );
      const label = `${resource.kind}:${resource.name}`;
      const clash = reserved.get(label);
      if (clash && clash !== id) throw new Error("Plugin contribution name conflict");
      reserved.set(label, id);
      const before = prior ? (bases.get(prior.name) ?? null) : null;
      if (skillDigest && before !== skillDigest) {
        if (!prior && existingTree(this.files.projectionPath(finalName)) !== null)
          throw new Error("Skill directory conflict");
        deliveries.push({ name: finalName, before, after: skillDigest });
      }
      const paused = previous?.record.disabled || prior?.retired ? !!prior?.paused : !!old?.disabled;
      const revision = (old?.revision ?? 0) + 1;
      const approvalChanged =
        resource.kind === "hook" &&
        (old?.resource.kind !== "hook" || previous?.digest !== digest || !sameLibraryHook(resource, old.resource));
      const entry: LibraryEntry = {
        ...(old ?? { id, createdAt: now, group: `plugin:${name}`, pluginBundle: name }),
        updatedAt: now,
        revision,
        origin,
        resource,
        ...(old || previous?.record.disabled ? { disabled: !!previous?.record.disabled || paused } : {}),
        targets: approvalChanged || prior?.retired ? [] : (old?.targets ?? (previous ? [] : targets)),
      };
      if (prior?.retired) delete entry.removedUpstream;
      entries.push(entry);
      members.push({
        key: item.key,
        id,
        revision,
        name: resource.name,
        paused,
        resourceDigest: resourceDigest(resource),
        ...(skillDigest ? { skillDigest } : {}),
      });
    }
    for (const member of existing.values()) {
      if (keys.has(member.key)) continue;
      const entry = byId.get(member.id);
      if (!entry) throw new Error("Missing plugin member");
      members.push({ ...member, retired: true });
      if (!member.retired) entries.push({ ...entry, disabled: true, removedUpstream: true, updatedAt: now });
    }
    const next = {
      ...record,
      installedAt: previous?.record.installedAt ?? now,
      disabled: previous?.record.disabled ?? false,
      entryIds: members.filter((m) => !m.retired).map((m) => m.id),
    };

    const version = { record: next, digest, members };
    let impact: PluginImpact | undefined;
    if (review && previous) {
      impact = reviewBundle(this.#repo, review.input, previous, version, entries, bases, this.#damaged.has(name));
      if (impact.status !== "applied") return { record: previous.record, impact };
      const repair = !!repairing || previous.record.recovery === "restored";
      const staged = this.files.stage(review.dir, name, "bundle", { repair });
      if (staged.digest !== digest || staged.dir !== record.dirPath)
        throw new CommandError("command_conflict", "Plugin candidate changed");
      for (const [index, item] of items.entries()) {
        if (!("skillDir" in item)) continue;
        const member = members[index];
        if (!member || member.key !== item.key) throw new CommandError("command_conflict", "Missing plugin member");
        const stored = this.#prepare(item, member.name, repair);
        if (stored.skillDigest !== member.skillDigest || resourceDigest(stored.resource) !== member.resourceDigest)
          throw new CommandError("command_conflict", "Plugin Skill changed during review");
      }
    }
    const installed = this.#commit(expected, version, entries, deliveries, true);
    if (impact && installed.delivery) impact.delivery = installed.delivery;
    return { record: installed, ...(impact ? { impact } : {}) };
  }

  #togglePlan(head: BundleHead, disabled: boolean, now: number, quarantine = false) {
    const name = head.record.name;
    const record = { ...head.record, disabled, updatedAt: now };
    const entries: LibraryEntry[] = [];
    const members = head.members.map((member) => {
      const entry = this.#repo.libraryEntry(member.id);
      if (!entry || entry.pluginBundle !== name || member.retired) return member;
      const paused = head.record.disabled ? !!member.paused : !!entry.disabled;
      const nextDisabled = disabled || paused;
      const changed = !!entry.disabled !== nextDisabled;
      const revision = changed && !quarantine ? entry.revision + 1 : entry.revision;
      if (changed) entries.push({ ...entry, revision, disabled: nextDisabled, updatedAt: now });
      return {
        ...member,
        paused,
        ...(changed && !quarantine && member.resourceDigest === resourceDigest(entry.resource) ? { revision } : {}),
      };
    });
    return { version: { record, members, digest: head.digest }, entries };
  }

  toggle(name: string, disabled: boolean, now: number, quarantine = false) {
    const head = this.#current(name);
    if (!disabled) this.#verify(head);
    if (head.record.disabled === disabled) return this.list().find((p) => p.name === name) ?? head.record;
    const { version, entries } = this.#togglePlan(head, disabled, now, quarantine);
    return this.#commit(head.generation, version, entries, pendingFor(this.#repo, name), !disabled);
  }

  reviewLocal(input: PluginChange, now: number) {
    const head = this.#current(input.name);
    const { name, action } = input;
    const bases = this.#projectionBases(head);
    const plan = action === "remove" ? null : this.#togglePlan(head, action === "disable", now);
    const impact = reviewBundle(
      this.#repo,
      input,
      head,
      plan?.version ?? null,
      plan?.entries ?? [],
      bases,
      this.#damaged.has(name),
    );
    if (impact.status === "applied") {
      if (action === "remove") {
        this.remove(name, now, bases);
        // Removed bundles leave the list immediately. The queue still owns any unfinished deletions.
        const delivery = deliveryStatus(pendingFor(this.#repo, name));
        if (delivery) impact.delivery = delivery;
      } else {
        const { delivery } = this.toggle(name, action === "disable", now);
        if (delivery) impact.delivery = delivery;
      }
    }
    return impact;
  }

  #projectionBases(head: BundleHead) {
    const bases = new Map<string, string | null>();
    for (const member of head.members) {
      if (member.skillDigest) bases.set(member.name, existingTree(this.files.projectionPath(member.name)));
    }
    return bases;
  }

  remove(name: string, now: number, reviewed?: Map<string, string | null>) {
    const head = this.#repo.plugins.bundle(name);
    if (!head && this.#legacyConflicts.has(name))
      throw new CommandError("command_conflict", "Resolve the legacy plugin conflict before removing this plugin.");
    if (!head || head.removed) return { removedEntries: 0 };
    const entries = this.#repo
      .library()
      .filter((entry) => entry.pluginBundle === name && head.members.some((member) => member.id === entry.id));
    const bases = reviewed ?? this.#projectionBases(head);
    const deliveries: SkillDelivery[] = [];
    const byId = new Map(entries.map((e) => [e.id, e]));
    for (const member of head.members) {
      const before = bases.get(member.name) ?? null;
      if (
        !reviewed &&
        (resourceDigest(byId.get(member.id)?.resource ?? null) !== member.resourceDigest ||
          (member.skillDigest && before !== member.skillDigest))
      )
        throw new CommandError("command_conflict", "Local edits detected. Review before removing this plugin.");
      if (member.skillDigest) deliveries.push({ name: member.name, before, after: null });
    }
    this.#repo.write(() => {
      this.#repo.plugins.activateBundle(
        head.generation,
        {
          removed: true,
          digest: head.digest,
          record: { ...head.record, updatedAt: now },
          members: head.members,
        },
        deliveries,
      );
      for (const entry of entries) this.#repo.deleteLibraryEntry(entry.id);
      if (deliveries.length) this.#repo.afterCommit(() => this.reconcile());
    });
    return { removedEntries: entries.length };
  }
}
