import { z } from "zod";
import { PluginDependencySummary } from "./dependencies.ts";
import { type PluginAction, PluginCapability } from "./manifest.ts";
import { pluginSourceLimits } from "./source-files.ts";
import { PluginLocalId } from "./values.ts";

const access = z.strictObject({
  required: z.array(PluginCapability).max(32),
  optional: z.array(PluginCapability).max(32),
  operation: PluginLocalId.optional(),
  hook: z.enum(["onRequest", "onEvent", "onResponse", "onUsage"]).optional(),
  service: z.literal(true).optional(),
});
export type PluginActionAccess = z.infer<typeof access>;
export const PluginInstalledAccess = z
  .array(access.extend({ id: PluginLocalId }))
  .min(1)
  .max(64);
const actionChange = z
  .strictObject({
    id: PluginLocalId,
    before: access.optional(),
    after: access.optional(),
  })
  .refine(({ before, after }) => !!(before || after));

export const PluginDependencyChanges = z
  .array(
    z
      .strictObject({
        before: PluginDependencySummary.optional(),
        after: PluginDependencySummary.optional(),
      })
      .refine(({ before, after }) => (before && after ? before.name === after.name : !!(before || after))),
  )
  .max(2 * pluginSourceLimits.files);
export type PluginDependencyChanges = z.infer<typeof PluginDependencyChanges>;

/** A comparison of the installed selection and the proposed selection, never a grant.
 * null means a build lacks verified dependency metadata, not an empty dependency set. */
export const PluginVersionChanges = z.strictObject({
  hasBaseline: z.boolean(),
  actions: z.array(actionChange).max(128),
  dependencies: PluginDependencyChanges.nullable(),
});
export type PluginVersionChanges = z.infer<typeof PluginVersionChanges>;

export function pluginDependencyChanges(
  from: readonly PluginDependencySummary[],
  to: readonly PluginDependencySummary[],
): PluginDependencyChanges {
  const old = new Map(from.map((pkg) => [pkg.name, pkg]));
  const next = new Map(to.map((pkg) => [pkg.name, pkg]));
  const changes: PluginDependencyChanges = [];
  for (const name of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const before = old.get(name);
    const after = next.get(name);
    if (before?.digest !== after?.digest) changes.push({ before, after });
  }
  return changes;
}

function accessFor(action: PluginAction): PluginActionAccess {
  const entry = action.entries[0];
  const summary: PluginActionAccess = {
    required: [...action.uses].sort(),
    optional: [...action.optionalUses].sort(),
  };
  if (entry?.kind === "toolRef") summary.operation = entry.opRef;
  if (entry?.kind === "host") {
    if (entry.service) summary.service = true;
    for (const hook of ["onRequest", "onEvent", "onResponse", "onUsage"] as const) if (entry[hook]) summary.hook = hook;
  }
  return summary;
}

/** The installed selection may exclude actions in the compiled package.
 * A missing declaration must never look like an action with no permissions. */
export function pluginInstalledAccess(ids: readonly string[], actions: readonly PluginAction[]) {
  const declarations = new Map(actions.map((action) => [action.id, action]));
  const result: z.infer<typeof PluginInstalledAccess> = [];
  for (const id of ids) {
    const action = declarations.get(id);
    if (
      !action ||
      !Array.isArray(action.uses) ||
      !Array.isArray(action.optionalUses) ||
      action.entries?.length !== 1 ||
      !action.entries[0]
    )
      return;
    result.push({ id, ...accessFor(action) });
  }
  return PluginInstalledAccess.safeParse(result).data;
}

/** Compare per action. A union hides transfers between actions and changes
 * from optional to required access. Ordering alone has no effect. */
export function pluginActionChanges(from: readonly PluginAction[], to: readonly PluginAction[]) {
  const old = new Map(from.map((action) => [action.id, accessFor(action)]));
  const next = new Map(to.map((action) => [action.id, accessFor(action)]));
  const changes: PluginVersionChanges["actions"] = [];
  for (const id of new Set([...next.keys(), ...old.keys()])) {
    const before = old.get(id);
    const after = next.get(id);
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ id, before, after });
  }
  return changes;
}
