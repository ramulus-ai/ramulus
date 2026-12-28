import type { PluginCommand, PluginSystemAccess } from "@ramulus/core";
import { localToolCaller, toolCandidates } from "./agent-tools.ts";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import { type PluginActor, type PluginContext, pluginDevice, reject } from "./context.ts";
import type { ServiceLease } from "./trusted-runtime.ts";

const operator = "local-operator";
type Decision = { binding: string; agents: string[]; change: string; trusted: boolean };
function authority(ctx: PluginContext, pkg: PluginPackage) {
  const { installationId, workspaceId, digest, generation, actions, status } = pkg.installation;
  const runtime = ctx.options.trusted;
  const root = ctx.options.workspaceRoot?.(workspaceId);
  if (
    !runtime ||
    !root ||
    status !== "active" ||
    ctx.safety(workspaceId).enabled ||
    pkg.installation.origin !== "private" ||
    !pkg.subjects.includes(operator) ||
    !pkg.script ||
    !pkg.script.actions.some((a) => actions.includes(a.id) && a.entries[0]?.kind === "host")
  )
    reject("permission_denied");
  const { identity } = runtime;
  const binding = digestOf(
    JSON.stringify([
      ctx.options.hostId,
      ctx.options.dataEpoch,
      operator,
      identity,
      workspaceId,
      root,
      installationId,
      generation,
      digest,
      actions,
      ctx.safety(workspaceId).revision,
    ]),
  );
  const row = ctx.repo.plugins.record(workspaceId, "hostTrust", installationId);
  const decision = row?.owner === operator ? (row.data as Decision) : undefined;
  return {
    runtime,
    binding,
    change: decision?.change ?? null,
    decision: decision?.binding === binding && decision.trusted ? decision : undefined,
  };
}

export function systemAccess(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage): PluginSystemAccess {
  if (
    actor.id !== operator ||
    actor.kind !== "operator" ||
    actor.browserSession ||
    actor.readOnly ||
    pluginDevice(actor)
  )
    reject("permission_denied");
  const { binding: scope, decision, runtime, change } = authority(ctx, pkg);
  const { workspaceId, installationId } = pkg.installation;
  const members: PluginSystemAccess["members"] = [];
  // Bind the confirmation to the whole reviewed group and the previous
  // decision, including a revocation. An older open dialog cannot restore it.
  for (const row of ctx.repo.plugins.records("hostTrust", workspaceId)) {
    const stored = row.data as Partial<Decision> | undefined;
    if (row.id === installationId || row.owner !== operator || stored?.trusted !== true) continue;
    const peer = ctx.repo.plugins.record(workspaceId, "installation", row.id)?.data as PluginPackage | undefined;
    if (!peer || peer.installation.status !== "active") continue;
    // A stale trust row can outlive an update that removed its host entry, or
    // an installation can be quarantined while the operator is opening a
    // different trust dialog. Such a row is not a trusted group member and
    // must not make the current dialog fail with the peer's authorization
    // error.
    try {
      if (!authority(ctx, peer).decision) continue;
    } catch {
      continue;
    }
    const { title, digest } = peer.installation;
    members.push({ installationId: row.id, title, digest });
  }
  members.sort((a, b) => (a.installationId < b.installationId ? -1 : 1));
  const binding = digestOf(JSON.stringify([scope, change, members]));
  const eligible = pkg.script?.actions.some((a) => {
    const entry = a.entries[0];
    return entry?.kind === "host" && !entry.service && pkg.installation.actions.includes(a.id);
  })
    ? toolCandidates(ctx, pkg.installation.workspaceId, decision?.agents ?? [])
    : [];
  return { binding, members, ...runtime.identity, trusted: !!decision, agents: decision?.agents ?? [], eligible };
}

export function setSystemTrust(
  ctx: PluginContext,
  actor: PluginActor,
  pkg: PluginPackage,
  cmd: Extract<PluginCommand, { type: "plugin.host.trust" }>,
) {
  const access = systemAccess(ctx, actor, pkg);
  const { workspaceId: workspace, installationId: id, generation, digest } = pkg.installation;
  if (cmd.binding !== access.binding || cmd.digest !== digest || cmd.expectedGeneration !== generation)
    reject("consent_expired");
  if (!cmd.trusted && cmd.agents.length) reject("permission_denied");
  if (new Set(cmd.agents).size !== cmd.agents.length) reject("scope_changed");
  for (const agentId of cmd.agents) {
    if (!access.eligible.includes(agentId)) reject("permission_denied");
  }
  const { binding } = authority(ctx, pkg);
  ctx.repo.plugins.saveRecord({
    workspace,
    kind: "hostTrust",
    id,
    owner: actor.id,
    data: { binding, agents: cmd.agents, change: cmd.commandId, trusted: cmd.trusted },
  });

  if (access.trusted && (!cmd.trusted || access.agents.some((id) => !cmd.agents.includes(id))))
    ctx.repo.afterCommit(() => ctx.options.trusted?.retire(workspace, id));
  for (const subject of new Set([...pkg.subjects, ...[...cmd.agents, ...access.agents].map((id) => `agent:${id}`)]))
    ctx.notify(subject, {
      type: "plugin.installation.changed",
      workspaceId: workspace,
      resourceId: id,
      revision: generation,
      status: "active",
      commandId: cmd.commandId,
    });
  return { installationId: id, generation: String(generation) };
}

export function checkSystemTrust(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage) {
  const { runtime, decision } = authority(ctx, pkg);
  const allowed =
    actor.kind === "operator"
      ? actor.id === operator
      : localToolCaller(ctx, actor, pkg.installation.workspaceId) && decision?.agents.includes(actor.id.slice(6));
  if (
    !decision ||
    !allowed ||
    actor.readOnly ||
    actor.upstream ||
    actor.browserSession ||
    pluginDevice(actor) ||
    (actor.capabilities && !actor.capabilities.includes("host.full")) ||
    (actor.delegated && !actor.delegated.includes("host.full"))
  )
    reject("permission_denied");
  return { runtime, operator };
}

/** Review a replacement against the actual group and the still-active prior
 * decision. A successful update never carries over the list of Agent grants. */
export function updateReview(
  ctx: PluginContext,
  actor: PluginActor,
  previous: PluginPackage | undefined,
  proposal: import("@ramulus/core").PluginProposal,
  leases: ServiceLease[],
) {
  if (
    !previous ||
    !ctx.options.trusted ||
    previous.installation.status !== "active" ||
    !proposal.capabilities?.includes("host.full") ||
    !previous.script?.actions.some(
      (action) => action.entries[0]?.kind === "host" && previous.installation.actions.includes(action.id),
    )
  )
    return;
  if (!authority(ctx, previous).decision) return;
  const { binding, principal, version, digest, members } = systemAccess(ctx, actor, previous);
  if (previous.installation.generation !== proposal.expectedGeneration || previous.installation.pinned)
    reject("generation_conflict");
  return {
    principal,
    version,
    digest,
    members,
    ...(leases.length
      ? { services: leases.map(({ title, actionId, expiresAt }) => ({ title, actionId, expiresAt })) }
      : {}),
    binding: digestOf(
      JSON.stringify([
        binding,
        proposal.proposalId,
        proposal.revision,
        proposal.digest,
        proposal.requestedActions,
        leases,
      ]),
    ),
  };
}

export function acceptTrustedUpdate(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage, change: string) {
  const { binding } = authority(ctx, pkg);
  ctx.repo.plugins.saveRecord({
    workspace: pkg.installation.workspaceId,
    kind: "hostTrust",
    id: pkg.installation.installationId,
    owner: actor.id,
    data: { binding, trusted: true, change, agents: [] },
  });
}
