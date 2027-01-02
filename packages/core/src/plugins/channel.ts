import type { PluginSupport } from "./manifest.ts";
import type { PluginChanges, PluginCommand, PluginInstallation, PluginRun } from "./protocol.ts";

declare const __RAMULUS_STORE_BUILD__: boolean;
declare const __RAMULUS_REMOTE_PLUGINS__: boolean;

/** Mobile distributors set this when bundling. Request fields and remote configuration cannot change it. */
export const restrictedPluginBuild = typeof __RAMULUS_STORE_BUILD__ !== "undefined" && __RAMULUS_STORE_BUILD__;

/** A direct Nightly APK still uses the restricted schema, renderer and updater boundary. */
export const remotePluginBuild =
  restrictedPluginBuild && typeof __RAMULUS_REMOTE_PLUGINS__ !== "undefined" && __RAMULUS_REMOTE_PLUGINS__;

/** Cap both ends of a connection independently. SDK negotiation cannot expand this list. */
export function storePluginSupport(support: PluginSupport): PluginSupport {
  return {
    ...support,
    entries: support.entries.filter((e) => e === "builtin"),
    features: support.features.filter((f) => ["toggle", "ranked-list"].includes(f)),
    capabilities: support.capabilities.filter((c) => c === "workspace.changes.read"),
  };
}

/** Input is already scoped to this principal and workspace by the event store. */
export function storePluginChanges(changes: PluginChanges): PluginChanges {
  const events: PluginChanges["events"] = [];
  for (const { commandId: _command, ...event } of changes.events) {
    switch (event.type) {
      case "plugin.installation.changed":
        if (event.resourceId === "builtin-changes-ranking") events.push(event);
        break;
      case "plugin.run.changed":
        events.push(event);
        break;
      case "plugin.access.changed":
        events.push({ ...event, resourceId: "workspace" });
        break;
    }
  }
  return { ...changes, events };
}

export function storeRanking(item: PluginInstallation, workspaceId: string) {
  return (
    item.origin === "builtin" &&
    !item.tab &&
    !item.theme &&
    !item.provider &&
    !item.summaryOnly &&
    !item.sourceCredit &&
    !item.textActions &&
    !item.selectionActions &&
    !item.unavailable &&
    !item.dataLocked &&
    !item.bunRepair &&
    !item.restoredGeneration &&
    !item.unavailableActions &&
    !item.entry &&
    !item.view &&
    item.workspaceId === workspaceId &&
    item.installationId === "builtin-changes-ranking" &&
    item.title === "plugins.ranking" &&
    item.actions[0] === "open" &&
    (item.actions.length === 1 || (item.actions.length === 2 && item.actions[1] === "count"))
  );
}

export function storeRankingRun(run: PluginRun, workspaceId: string, runId: string) {
  if (
    run.frame?.offlinePage ||
    run.diagnostic?.hint !== undefined ||
    run.diagnostic?.file !== undefined ||
    run.diagnostic?.line !== undefined ||
    run.diagnostic?.column !== undefined ||
    run.workspacePlan !== undefined ||
    run.systemCall !== undefined ||
    run.serviceExpiresAt !== undefined ||
    run.serviceRecovery !== undefined ||
    run.model !== undefined ||
    run.task !== undefined ||
    run.pull !== undefined ||
    run.push !== undefined ||
    run.patchTarget !== undefined ||
    run.patchStatus !== undefined ||
    run.suggestion !== undefined ||
    run.progress !== undefined ||
    run.sampleInput !== undefined ||
    run.runId !== runId ||
    run.workspaceId !== workspaceId ||
    run.installationId !== "builtin-changes-ranking" ||
    run.actionId !== "open" ||
    run.mode !== "read"
  )
    return false;
  if (!run.frame) return run.result === undefined && (run.status !== "succeeded" || !!run.diagnostic);
  const { instance, generation, root } = run.frame;
  if (
    run.status !== "succeeded" ||
    instance !== runId ||
    generation !== run.generation ||
    root.kind !== "panel" ||
    root.title !== "plugins.ranking" ||
    root.key !== "root"
  )
    return false;
  const [control, ...meters] = root.children;
  if (
    control?.kind !== "toggle" ||
    control.label !== "plugins.includeTests" ||
    control.key !== "includeTests" ||
    meters.length > 100
  )
    return false;
  const result = run.result as { rows?: unknown[]; missing?: number; truncated?: number } | undefined;
  if (
    !result ||
    Object.keys(result).length !== 3 ||
    !Array.isArray(result.rows) ||
    result.rows.length !== meters.length ||
    !Number.isSafeInteger(result.missing) ||
    !Number.isSafeInteger(result.truncated) ||
    Number(result.missing) < 0 ||
    Number(result.truncated) < 0
  )
    return false;
  return meters.every((meter, i) => {
    const row = result.rows?.[i] as { path?: string; lines?: number; area?: string } | undefined;
    return (
      meter.kind === "meter" &&
      !!meter.area &&
      !!row &&
      Object.keys(row).length === 3 &&
      row.path === meter.label &&
      row.area === meter.area &&
      row.lines === meter.value &&
      Number.isSafeInteger(meter.value) &&
      meter.value >= 0 &&
      (meter.max === undefined || (Number.isSafeInteger(meter.max) && meter.max >= meter.value))
    );
  });
}

/** Host commands have already been decoded with the strict wire schema. */
export function storePluginRequest({ type, commandId: _id, ...input }: PluginCommand) {
  return storePluginCommand(type, input);
}

function reference(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}
function positive(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** The sole extra device call. A valid envelope does not establish a grant. */
export function remotePluginCommand(type: string, input: unknown) {
  if (type !== "plugin.invoke" || !input || typeof input !== "object" || Array.isArray(input)) return false;
  const {
    workspaceId,
    installationId,
    generation,
    actionId,
    input: args,
    resourceRefs,
    ...extra
  } = input as Record<string, unknown>;
  return (
    !Object.keys(extra).length &&
    reference(workspaceId) &&
    workspaceId !== "plugin-home" &&
    reference(installationId) &&
    installationId !== "builtin-changes-ranking" &&
    positive(generation) &&
    actionId === "open" &&
    !!args &&
    typeof args === "object" &&
    !Array.isArray(args) &&
    !Object.keys(args).length &&
    (resourceRefs === undefined || (Array.isArray(resourceRefs) && !resourceRefs.length))
  );
}

/** Limit the wire payload as well as the operation. The Client also
 * checks callback identity against the last validated frame. */
export function storePluginCommand(type: string, input: unknown) {
  // A private source copy can also be requested through the general conversation command.
  if (type === "agent.create" && input && typeof input === "object" && Object.hasOwn(input, "pluginDraft"))
    return false;
  if (!type.startsWith("plugin.")) return true;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const data = input as Record<string, unknown>;
  if (!reference(data.workspaceId)) return false;
  const only = (...keys: string[]) => Object.keys(data).every((key) => key === "workspaceId" || keys.includes(key));
  const ranking =
    data.installationId === "builtin-changes-ranking" && data.actionId === "open" && positive(data.generation);
  switch (type) {
    case "plugin.selection":
      return (
        ranking &&
        only("installationId", "generation", "actionId", "paths") &&
        Array.isArray(data.paths) &&
        data.paths.length > 0 &&
        data.paths.length <= 1000 &&
        data.paths.every((path) => typeof path === "string" && path.length > 0 && path.length <= 4096)
      );
    case "plugin.invoke": {
      const values = data.input;
      return (
        ranking &&
        only("installationId", "generation", "actionId", "input", "resourceRefs") &&
        !!values &&
        typeof values === "object" &&
        !Array.isArray(values) &&
        Object.entries(values).every(([key, value]) => key === "includeTests" && typeof value === "boolean") &&
        (data.resourceRefs === undefined ||
          (Array.isArray(data.resourceRefs) && data.resourceRefs.length <= 1 && data.resourceRefs.every(reference)))
      );
    }
    case "plugin.input":
      return (
        only("instance", "generation", "revision", "event", "value") &&
        reference(data.instance) &&
        positive(data.generation) &&
        positive(data.revision) &&
        reference(data.event) &&
        typeof data.value === "boolean"
      );
    case "plugin.view.release":
      return only("runId", "lease") && reference(data.runId) && reference(data.lease);
    case "plugin.cancel":
      return only("runId") && reference(data.runId);
    default:
      return false;
  }
}
