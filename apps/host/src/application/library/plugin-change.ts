import type { LibraryEntry, PluginChange, PluginImpact } from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { BundleHead, BundleVersion } from "../plugins/ports.ts";
import type { CommandStore } from "../ports.ts";
import { resourceDigest } from "./plugin-files.ts";

/** Bind the operator's decision to what will be installed. Never expose paths, bodies,
 * candidate IDs or credentials in an impact report. New IDs and timestamps are volatile. */
export function reviewBundle(
  repo: CommandStore,
  input: PluginChange,
  head: BundleHead,
  next: BundleVersion | null,
  entries: LibraryEntry[],
  bases: Map<string, string | null>,
  bundleEdited = false,
): PluginImpact {
  const { action, name } = input;
  const old = new Map(head.members.map((member) => [member.id, member]));
  const owned = repo
    .library()
    .filter((e) => e.pluginBundle === name)
    .sort((a, b) => a.id.localeCompare(b.id));
  const byId = new Map(owned.map((entry) => [entry.id, entry]));
  if (old.size !== owned.length || owned.some((e) => !old.has(e.id)))
    throw new CommandError("command_conflict", "Plugin membership changed");
  const proposed = new Map(entries.map((entry) => [entry.id, entry]));
  const sync = repo.librarySettings().nativeSync;
  const changes: PluginImpact["changes"] = [];
  for (const member of next?.members ?? head.members) {
    const prior = old.get(member.id);
    const before = byId.get(member.id);
    const after = next ? (proposed.get(member.id) ?? before) : undefined;
    const entry = after ?? before;
    if (!entry) throw new CommandError("command_conflict", "Missing plugin member");
    const edited =
      !!prior &&
      !!before &&
      (prior.resourceDigest !== resourceDigest(before.resource) ||
        (!!prior.skillDigest && bases.get(prior.name) !== prior.skillDigest));
    const reset = !!before?.targets.length && after?.resource.kind === "hook" && !after.targets.length;
    const updated =
      edited ||
      reset ||
      prior?.skillDigest !== member.skillDigest ||
      prior?.resourceDigest !== member.resourceDigest ||
      !!prior?.retired !== !!member.retired ||
      (action === "update" && head.record.version !== next?.record.version);
    changes.push({
      id: before?.id ?? null,
      name: entry.resource.name,
      kind: entry.resource.kind,
      revision: before?.revision ?? null,
      targets: entry.targets,
      edited,
      approvalReset: reset,
      action: !after
        ? "remove"
        : !before
          ? "add"
          : !!after.disabled !== !!before.disabled
            ? after.disabled
              ? "disable"
              : "enable"
            : updated && action === "update"
              ? "update"
              : "keep",
    });
  }
  const fingerprint = next && [
    next.digest,
    next.record.source,
    next.record.commit,
    next.record.subpath,
    next.record.version,
    next.record.title,
    next.record.description,
    next.record.nativeDoubleLoadWarning,
    next.record.disabled,
    next.members.map((m) => [m.key, m.name, m.resourceDigest, m.skillDigest, m.retired, m.paused]),
  ];
  const version = resourceDigest([
    name,
    action,
    head,
    owned,
    [...bases],
    bundleEdited,
    fingerprint,
    changes,
    sync,
    repo.plugins.pendingDeliveries().filter((item) => item.id === `library:${name}`),
  ]);
  if (input.version && input.version !== version)
    throw new CommandError("command_conflict", "Plugin or source changed. Review again.");
  const unchanged =
    !!next &&
    !bundleEdited &&
    !head.record.recovery &&
    next.digest === head.digest &&
    next.record.commit === head.record.commit &&
    next.record.version === head.record.version &&
    next.record.title === head.record.title &&
    next.record.description === head.record.description &&
    next.record.nativeDoubleLoadWarning === head.record.nativeDoubleLoadWarning &&
    next.record.disabled === head.record.disabled &&
    changes.every((c) => c.action === "keep");
  if (
    input.version &&
    !input.replaceLocal &&
    (action === "update" || action === "remove") &&
    (bundleEdited || changes.some((c) => c.edited))
  )
    throw new CommandError("command_conflict", "Local edits detected. Review before replacing them.");
  return {
    name,
    action,
    version,
    status: unchanged ? "unchanged" : input.version ? "applied" : "preview",
    before: head.record.version,
    after: next?.record.version ?? null,
    disabled: !!next?.record.disabled,
    nativeSync: sync.enabled,
    bundleEdited,
    changes,
  };
}
