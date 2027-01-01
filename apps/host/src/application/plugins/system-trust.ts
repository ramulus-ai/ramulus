import { PLUGIN_HOME, type PluginCommand, type PluginSystemAccess } from "@ramulus/core";
import { localToolCaller, toolCandidates } from "./agent-tools.ts";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import { type PluginActor, type PluginContext, pluginDevice, reject } from "./context.ts";
import type { ServiceLease } from "./trusted-runtime.ts";

const operator = "local-operator";
type Grant = { action: string; agent: string };
type Decision = { binding: string; grants: Grant[]; change: string; trusted: boolean; loadFailed?: true };

/** A cold Host cannot check the runtime identity yet. This only selects
 * sessions for a probe. Discovery and execution still require authority(). */
export function hasStoredSystemGrant(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage) {
  const { workspaceId, installationId } = pkg.installation;
  if (!localToolCaller(ctx, actor, workspaceId)) return false;
  const row = ctx.repo.plugins.record(workspaceId, "hostTrust", installationId);
  const decision = row?.data as Decision | undefined;
  return (
    row?.owner === operator &&
    decision?.trusted === true &&
    Array.isArray(decision.grants) &&
    decision.grants.some((grant) => grant.agent === actor.id.slice(6))
  );
}

function authority(ctx: PluginContext, pkg: PluginPackage) {
  const { installationId, workspaceId, digest, generation, actions, status } = pkg.installation;
  const runtime = ctx.options.trusted;
  if (workspaceId === PLUGIN_HOME) reject("permission_denied");
  const root = ctx.options.workspaceRoot?.(workspaceId);
  const safety = ctx.safety(workspaceId);
  if (
    !runtime ||
    !root ||
    status !== "active" ||
    safety.enabled ||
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
      safety.revision,
    ]),
  );
  const row = ctx.repo.plugins.record(workspaceId, "hostTrust", installationId);
  const stored = row?.owner === operator ? (row.data as Decision) : undefined;
  // An older installation-wide Agent list never authorizes a named action.
  const decision =
    stored?.binding === binding && stored.trusted === true
      ? { ...stored, grants: Array.isArray(stored.grants) ? stored.grants : [] }
      : undefined;
  return {
    runtime,
    binding,
    change: stored?.change ?? null,
    loadFailed: stored?.binding === binding && !stored.trusted && stored.loadFailed === true,
    decision,
  };
}

function trustedPeers(ctx: PluginContext, pkg: PluginPackage) {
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
  return members;
}

// Scoped to one candidate. Never reuse an authorization decision, service
// lease, or approval across callbacks, even when the peer list is unchanged.
export type StagedGroup = {
  peers?: { scope: string; revision: string; members: PluginSystemAccess["members"] };
};

function inspectGroup(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage, stage?: StagedGroup) {
  if (
    actor.id !== operator ||
    actor.kind !== "operator" ||
    actor.browserSession ||
    actor.readOnly ||
    pluginDevice(actor)
  )
    reject("permission_denied");
  const { binding: scope, decision, runtime, change, loadFailed } = authority(ctx, pkg);
  const revision = stage && ctx.repo.plugins.trustRevision();
  const peers = stage?.peers;
  const members =
    peers && peers.scope === scope && peers.revision === revision ? peers.members : trustedPeers(ctx, pkg);
  if (stage && revision) stage.peers = { scope, revision, members };
  const binding = digestOf(JSON.stringify([scope, change, members]));
  return { scope, binding, members, decision, runtime, loadFailed };
}

export function requestHookIdentity(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage) {
  checkSystemTrust(ctx, actor, pkg);
  const { binding, runtime } = inspectGroup(ctx, actor, pkg);
  return { binding, principal: runtime.identity.principal };
}

function reviewAction(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage, actionId: string) {
  const entry = pkg.script?.actions.find((a) => a.id === actionId)?.entries[0];
  if (entry?.kind !== "host" || !pkg.installation.actions.includes(actionId)) reject("permission_denied");
  const { scope, binding, members, decision, runtime, loadFailed } = inspectGroup(ctx, actor, pkg);
  const agents = entry.service ? [] : (decision?.grants.filter((g) => g.action === actionId).map((g) => g.agent) ?? []);
  const access: PluginSystemAccess = {
    binding: digestOf(JSON.stringify([binding, actionId])),
    members,
    ...runtime.identity,
    trusted: !!decision,
    agents,
    eligible: entry.service ? [] : toolCandidates(ctx, pkg.installation.workspaceId, agents),
    ...(loadFailed ? { loadFailed: true as const } : {}),
  };
  return { scope, decision, access };
}

export function systemAccess(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage, actionId: string) {
  return reviewAction(ctx, actor, pkg, actionId).access;
}

export function setSystemTrust(
  ctx: PluginContext,
  actor: PluginActor,
  pkg: PluginPackage,
  cmd: Extract<PluginCommand, { type: "plugin.host.trust" }>,
) {
  const { scope, decision, access } = reviewAction(ctx, actor, pkg, cmd.actionId);
  const { generation, digest } = pkg.installation;
  if (cmd.binding !== access.binding || cmd.digest !== digest || cmd.expectedGeneration !== generation)
    reject("consent_expired");
  if (!cmd.trusted && cmd.agents.length) reject("permission_denied");
  if (new Set(cmd.agents).size !== cmd.agents.length) reject("scope_changed");
  for (const agentId of cmd.agents) {
    if (!access.eligible.includes(agentId)) reject("permission_denied");
  }
  const grants = cmd.trusted ? (decision?.grants.filter((g) => g.action !== cmd.actionId) ?? []) : [];
  for (const agent of cmd.agents) grants.push({ action: cmd.actionId, agent });
  return saveDecision(ctx, pkg, decision, { binding: scope, grants, change: cmd.commandId, trusted: cmd.trusted });
}

// Only the call that dispatched the import can withdraw the corresponding
// approval. Never change a replacement or a more recent operator decision.
export function pauseFailedLoad(ctx: PluginContext, pkg: PluginPackage, change: string, runId: string) {
  const { workspaceId, installationId, generation, digest } = pkg.installation;
  const current = ctx.repo.plugins.record(workspaceId, "installation", installationId)?.data as
    | PluginPackage
    | undefined;
  if (!current || current.installation.generation !== generation || current.installation.digest !== digest) return;
  const { binding, decision } = authority(ctx, current);
  if (!decision || decision.change !== change) return;
  saveDecision(ctx, current, decision, { binding, change: runId, grants: [], trusted: false, loadFailed: true });
}

function saveDecision(ctx: PluginContext, pkg: PluginPackage, previous: Decision | undefined, next: Decision) {
  const { workspaceId: workspace, installationId: id, generation } = pkg.installation;
  ctx.repo.plugins.saveRecord({ workspace, kind: "hostTrust", id, owner: operator, data: next });
  const retained = new Set(next.grants.map(({ action, agent }) => `${action}:${agent}`));
  if (previous && (!next.trusted || previous.grants.some(({ action, agent }) => !retained.has(`${action}:${agent}`))))
    ctx.repo.afterCommit(() => ctx.options.trusted?.retire(workspace, id));
  const grants = [...next.grants, ...(previous?.grants ?? [])];
  for (const subject of new Set([...pkg.subjects, ...grants.map(({ agent }) => `agent:${agent}`)]))
    ctx.notify(
      subject,
      {
        type: "plugin.installation.changed",
        workspaceId: workspace,
        resourceId: id,
        revision: generation,
        status: "active",
        commandId: next.change,
      },
      false,
    );
  return { installationId: id, generation: String(generation) };
}

function trustedCaller(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage) {
  const { runtime, decision } = authority(ctx, pkg);
  if (
    !decision ||
    actor.readOnly ||
    actor.upstream ||
    actor.browserSession ||
    pluginDevice(actor) ||
    (actor.capabilities && !actor.capabilities.includes("host.full")) ||
    (actor.delegated && !actor.delegated.includes("host.full"))
  )
    reject("permission_denied");
  if (actor.kind === "operator" && actor.id === operator) return { runtime, decision, actions: undefined };
  if (!localToolCaller(ctx, actor, pkg.installation.workspaceId)) reject("permission_denied");
  const agent = actor.id.slice(6);
  const actions = new Set(decision.grants.filter((g) => g.agent === agent).map((g) => g.action));
  return { runtime, decision, actions };
}

/** All named tools for one discovery pass share the same live decision. */
export function sharedSystemTools(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage) {
  return trustedCaller(ctx, actor, pkg).actions;
}

export function checkSystemTrust(ctx: PluginContext, actor: PluginActor, pkg: PluginPackage, actionId?: string) {
  const { runtime, decision, actions } = trustedCaller(ctx, actor, pkg);
  // Whole-group maintenance and service management are operator-only.
  if (actions) {
    const entry = pkg.script?.actions.find((a) => a.id === actionId)?.entries[0];
    if (
      !actionId ||
      !actions.has(actionId) ||
      !pkg.installation.actions.includes(actionId) ||
      entry?.kind !== "host" ||
      entry.service
    )
      reject("permission_denied");
  }
  return { runtime, operator, change: decision.change };
}

/** Review a replacement against the actual group and the still-active prior
 * decision. A successful update never carries over the list of Agent grants. */
export function updateReview(
  ctx: PluginContext,
  actor: PluginActor,
  previous: PluginPackage | undefined,
  proposal: import("@ramulus/core").PluginProposal,
  leases: ServiceLease[],
  stage?: StagedGroup,
) {
  if (
    !previous ||
    // A catalog-only update replaces the definition and drops all prior
    // grants. Only an execution workspace can review a live worker swap.
    previous.installation.workspaceId === PLUGIN_HOME ||
    !ctx.options.trusted ||
    previous.installation.status !== "active" ||
    !proposal.capabilities?.includes("host.full") ||
    !previous.script?.actions.some(
      (action) => action.entries[0]?.kind === "host" && previous.installation.actions.includes(action.id),
    )
  )
    return;
  if (!authority(ctx, previous).decision) return;
  const { binding, members, runtime } = inspectGroup(ctx, actor, previous, stage);
  const { principal, version, digest } = runtime.identity;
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
    data: { binding, trusted: true, change, grants: [] },
  });
}
