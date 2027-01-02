import {
  acceptsPluginValue,
  PLUGIN_HOME,
  type PluginCommand,
  type PluginDetails,
  type PluginInstallation,
} from "@ramulus/core";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import { type PluginActor, type PluginContext, pluginDevice, reject } from "./context.ts";
import { programDigest } from "./scripts.ts";

// Share only the parameterless panel. A sibling action, a host tool or the
// local operator's preferences never become part of the device's authority.
function eligible(pkg: PluginPackage) {
  const { installation, script } = pkg;
  if (
    !script?.view ||
    script.runtime !== "quickjs-wasm-v1" ||
    script.summaryOnly ||
    installation.workspaceId === PLUGIN_HOME ||
    installation.status !== "active" ||
    installation.origin !== "private" ||
    installation.entry !== "script" ||
    installation.view !== "open" ||
    !installation.actions.includes("open") ||
    !pkg.subjects.includes("local-operator")
  )
    return false;
  const panel = script.actions.find((action) => action.id === "open");
  return (
    !!panel &&
    panel.entries[0]?.kind === "script" &&
    panel.entries[0].requires.every((cap) => cap === "workspace.changes.read") &&
    panel.uses.every((cap) => cap === "workspace.changes.read") &&
    !panel.optionalUses.length &&
    panel.effects.every((effect) => effect === "read") &&
    acceptsPluginValue(panel.input, {})
  );
}

type Decision = { scope: string; change: string; devices: string[] };

function decision(ctx: PluginContext, pkg: PluginPackage): Decision {
  const { workspaceId, installationId, generation, digest } = pkg.installation;
  const scope = digestOf(
    JSON.stringify([
      ctx.options.hostId,
      ctx.options.dataEpoch,
      workspaceId,
      installationId,
      generation,
      digest,
      "open",
      ctx.safety(workspaceId).revision,
    ]),
  );
  const row = ctx.repo.plugins.record(workspaceId, "deviceAccess", installationId);
  const stored = row?.data as Decision | undefined;
  return stored?.scope === scope && row?.owner === "local-operator" && Array.isArray(stored.devices)
    ? stored
    : { scope, change: "", devices: [] };
}

/** Actor resolution independently checks the live grant and workspace each time.
 * The grant ID survives token rotation but is never reused by a new pairing. */
export function sharedPanel(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage) {
  return (
    actor.kind === "device" &&
    actor.readOnly &&
    !actor.upstream &&
    !actor.browserSession &&
    !actor.delegated &&
    !actor.delegation &&
    !actor.deviceGrant &&
    eligible(pkg) &&
    !ctx.safety(pkg.installation.workspaceId).enabled &&
    decision(ctx, pkg).devices.includes(actor.id)
  );
}

export function panelInstallation({
  installationId,
  workspaceId,
  generation,
  digest,
  title,
}: PluginInstallation): PluginInstallation {
  return {
    installationId,
    workspaceId,
    generation,
    digest,
    title,
    origin: "private",
    status: "active",
    actions: ["open"],
    entry: "script",
    view: "open",
  };
}

export function deviceAccess(
  ctx: PluginContext,
  actor: PluginActor,
  pkg: PluginPackage,
): PluginDetails["deviceAccess"] {
  const { workspaceId, digest } = pkg.installation;
  if (
    !ctx.options.panelDevices ||
    actor.kind !== "operator" ||
    actor.id !== "local-operator" ||
    actor.browserSession ||
    actor.readOnly ||
    actor.upstream ||
    actor.delegation ||
    actor.delegated ||
    pluginDevice(actor) ||
    !eligible(pkg) ||
    ctx.safety(workspaceId).enabled ||
    digest !== programDigest(pkg)
  )
    return;
  const prior = decision(ctx, pkg);
  const devices = ctx.options
    .panelDevices(workspaceId)
    .map(({ id, name }) => ({ id, name: name.trim().slice(0, 256) || id, enabled: prior.devices.includes(id) }))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled))
    .slice(0, 256);
  if (!devices.length) return;
  return { devices, binding: digestOf(JSON.stringify([prior, devices])) };
}

export function setDeviceAccess(
  ctx: PluginContext,
  actor: PluginActor,
  pkg: PluginPackage,
  cmd: Extract<PluginCommand, { type: "plugin.device.access" }>,
) {
  const access = deviceAccess(ctx, actor, pkg);
  const { workspaceId, installationId, generation, digest } = pkg.installation;
  const device = access?.devices.find(({ id }) => id === cmd.deviceId);
  if (!access || !device) reject("permission_denied");
  if (
    cmd.expectedGeneration !== generation ||
    cmd.digest !== digest ||
    cmd.binding !== access.binding ||
    device.enabled === cmd.enabled
  )
    reject("consent_expired");
  const devices = access.devices.filter((d) => (d.id === device.id ? cmd.enabled : d.enabled)).map((d) => d.id);
  const { scope } = decision(ctx, pkg);
  ctx.repo.plugins.saveRecord({
    workspace: workspaceId,
    kind: "deviceAccess",
    id: installationId,
    owner: actor.id,
    data: { scope, change: cmd.commandId, devices } satisfies Decision,
  });
  ctx.notify(
    actor.id,
    {
      type: "plugin.installation.changed",
      workspaceId,
      resourceId: installationId,
      revision: generation,
      status: "active",
      commandId: cmd.commandId,
    },
    false,
  );
  ctx.notify(
    device.id,
    {
      type: "plugin.access.changed",
      workspaceId,
      resourceId: "workspace",
      revision: generation,
      status: cmd.enabled ? "granted" : "revoked",
    },
    false,
  );
  return { installationId, generation: String(generation) };
}
