import type { Agent, PluginAction, PluginCommand, PluginToolAccess } from "@ramulus/core";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import { type PluginActor, type PluginContext, pluginDevice, reject } from "./context.ts";

function eligible(agent: Agent | null, workspace: string) {
  return (
    !!agent &&
    agent.workspaceId === workspace &&
    !agent.archived &&
    !agent.nativeSubagent &&
    !agent.scopeFence &&
    agent.permissionMode !== "read-only"
  );
}
export function toolCandidates(ctx: PluginContext, workspace: string, existing: string[]) {
  const ids = ctx.repo
    .agentsByWorkspace(workspace)
    .filter((agent) => eligible(agent, workspace))
    .map((agent) => agent.id);
  if (ctx.options.companionAccess) {
    for (const { companionId } of ctx.repo.companions()) {
      if (ctx.options.companionAccess(companionId, workspace)?.readOnly === false) ids.push(companionId);
    }
  }
  return [...new Set([...existing.filter((id) => ids.includes(id)), ...ids])].slice(0, 256);
}
export function localToolCaller(ctx: PluginContext, actor: PluginActor, workspace: string) {
  return (
    actor.kind === "agent" &&
    actor.channel === "cli" &&
    !actor.readOnly &&
    !actor.upstream &&
    !actor.browserSession &&
    !pluginDevice(actor) &&
    actor.id.startsWith("agent:") &&
    (actor.authority?.startsWith("companion:")
      ? ctx.options.companionAccess?.(actor.id.slice(6), workspace)?.readOnly === false
      : eligible(ctx.repo.agent(actor.id.slice(6)), workspace))
  );
}

type Decision = { scope: string; change: string; grants: { action: string; agent: string }[] };
function read(ctx: PluginContext, pkg: PluginPackage) {
  const { workspaceId, installationId, generation, digest } = pkg.installation;
  const scope = digestOf(
    JSON.stringify([
      ctx.options.hostId,
      ctx.options.dataEpoch,
      workspaceId,
      installationId,
      generation,
      digest,
      ctx.safety(workspaceId).revision,
    ]),
  );
  const row = ctx.repo.plugins.record(workspaceId, "toolAccess", installationId);
  const stored = row?.data as Decision | undefined;
  return stored && row?.owner === "local-operator" && stored.scope === scope
    ? stored
    : { scope, change: "", grants: [] as Decision["grants"] };
}

// The broker can supply change counts. All other private resources, widgets,
// approval steps and system-level code keep their separate admission paths.
function simple(action: PluginAction, pkg: PluginPackage) {
  return (
    action.entries[0]?.kind === "script" &&
    !(pkg.script?.view && action.id === "open") &&
    action.uses.every((cap) => cap === "workspace.changes.read") &&
    !action.optionalUses.length &&
    action.effects.every((effect) => effect === "read")
  );
}

export function sharedTools(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage) {
  const { workspaceId, actions, status } = pkg.installation;
  if (
    !pkg.script ||
    status !== "active" ||
    !pkg.subjects.includes("local-operator") ||
    !localToolCaller(ctx, actor, workspaceId) ||
    ctx.safety(workspaceId).enabled
  )
    return [];
  const grants = read(ctx, pkg).grants;
  return pkg.script.actions
    .filter(
      (action) =>
        actions.includes(action.id) &&
        simple(action, pkg) &&
        grants.some((g) => g.agent === actor.id.slice(6) && g.action === action.id),
    )
    .map((action) => action.id);
}

export function toolAccess(
  ctx: PluginContext,
  actor: PluginActor,
  pkg: PluginPackage,
  action: PluginAction,
): PluginToolAccess | undefined {
  const { workspaceId, status } = pkg.installation;
  if (
    actor.id !== "local-operator" ||
    actor.kind !== "operator" ||
    actor.browserSession ||
    actor.readOnly ||
    pluginDevice(actor) ||
    status !== "active" ||
    !pkg.subjects.includes(actor.id) ||
    ctx.safety(workspaceId).enabled ||
    !simple(action, pkg)
  )
    return;
  const record = read(ctx, pkg);
  const agents = record.grants.filter((g) => g.action === action.id).map((g) => g.agent);
  const candidates = toolCandidates(ctx, workspaceId, agents).filter((id) => !pkg.subjects.includes(`agent:${id}`));
  if (!agents.length && !candidates.length) return;
  return { eligible: candidates, agents, binding: digestOf(JSON.stringify([record, action.id])) };
}

export function setToolAccess(
  ctx: PluginContext,
  actor: PluginActor,
  pkg: PluginPackage,
  action: PluginAction,
  cmd: Extract<PluginCommand, { type: "plugin.tool.access" }>,
) {
  const access = toolAccess(ctx, actor, pkg, action);
  const { generation, digest, installationId: id, workspaceId: workspace } = pkg.installation;
  if (!access || action.id !== cmd.actionId || (cmd.enabled && !access.eligible.includes(cmd.agentId)))
    reject("permission_denied");
  if (
    cmd.expectedGeneration !== generation ||
    digest !== cmd.digest ||
    cmd.binding !== access.binding ||
    cmd.enabled === access.agents.includes(cmd.agentId)
  )
    reject("consent_expired");
  const record = read(ctx, pkg);
  const grants = record.grants.filter((g) => g.action !== cmd.actionId || g.agent !== cmd.agentId);
  if (cmd.enabled) {
    if (access.agents.length >= 32 || grants.length >= 256) reject("quota_exceeded");
    grants.push({ action: cmd.actionId, agent: cmd.agentId });
  }
  ctx.repo.plugins.saveRecord({
    workspace,
    kind: "toolAccess",
    id,
    owner: actor.id,
    data: { scope: record.scope, change: cmd.commandId, grants },
  });
  for (const subject of [actor.id, `agent:${cmd.agentId}`])
    ctx.notify(
      subject,
      {
        type: "plugin.installation.changed",
        workspaceId: workspace,
        resourceId: id,
        revision: generation,
        status: "active",
        commandId: cmd.commandId,
      },
      false,
    );
  return { installationId: id, generation: String(generation) };
}
