import {
  type Agent,
  type PluginTurnHookRequest,
  resolveLibraryTarget,
  sameLibraryHook,
  type Turn,
} from "@ramulus/core";
import { resolveEntryResource } from "../library/catalog.ts";
import { digestOf } from "./build.ts";
import { type PluginContext, reject } from "./context.ts";

// A plugin action observes a committed Host lifecycle event. It is never
// passed to a native shell, and receives no prompt, command or hook payload.
export function agentScope(agent: Agent) {
  if (
    agent.archived ||
    agent.scopeFence ||
    agent.nativeSubagent ||
    agent.spawnedByAgentId ||
    agent.parentId ||
    agent.assignmentId ||
    agent.coordinationId ||
    agent.pendingExecutorSwitch
  )
    return null;
  return digestOf(
    JSON.stringify([
      agent.id,
      agent.createdAt,
      agent.workspaceId,
      agent.executor,
      agent.permissionMode,
      agent.authBindingOverride,
      agent.profile,
      agent.suite,
      agent.allowedPeerHostIds,
    ]),
  );
}

export function turnHookTarget(ctx: PluginContext, workspace: string, request: PluginTurnHookRequest) {
  const { agentId, hookId } = request;
  const { repo } = ctx;
  const agent = repo.agent(agentId);
  if (!agent || agent.workspaceId !== workspace) reject("not_found");
  const stamp = agentScope(agent);
  if (!stamp) reject("permission_denied");
  const target = {
    agentId,
    executor: agent.executor,
    trigger: "turn-end" as const,
    condition: "local-interactive-success" as const,
  };
  if (!hookId) return { target, stamp };
  // Optional extra condition. Require both the frozen adoption and the
  // currently approved executor target. Never infer an account-only match.
  const entry = repo.libraryEntry(hookId);
  if (!entry || entry.resource.kind !== "hook" || entry.removedUpstream) reject("not_found");
  const enabled = resolveLibraryTarget(entry, workspace, agent.executor);
  if (!enabled.enabled) reject("permission_denied");
  const { resource, revision } = resolveEntryResource(repo, entry, enabled);
  const adopted = repo.libraryAdoption(agentId)?.hooks.find((h) => h.id === hookId);
  if (
    !adopted ||
    (enabled.pinnedRevision && enabled.pinnedRevision !== revision) ||
    resource.kind !== "hook" ||
    resource.event !== "turn-end" ||
    resource.matcher ||
    !sameLibraryHook(adopted.hook, resource)
  )
    reject("permission_denied");
  return {
    target: { ...target, hookId, hookRevision: revision, entryRevision: entry.revision },
    stamp,
    library: digestOf(JSON.stringify([entry.createdAt, enabled, resource])),
  };
}

export function localTurn(ctx: PluginContext, workspace: string, turn: Turn) {
  if (
    turn.status !== "completed" ||
    !turn.nativeDispatched ||
    turn.interruptionKind ||
    (turn.origin && turn.origin !== "user" && turn.origin !== "follow_up")
  )
    return false;
  const caller = ctx.options.resolve(`agent:${turn.agentId}`, workspace);
  return (
    caller?.kind === "agent" &&
    caller.channel === "cli" &&
    !caller.upstream?.length &&
    !caller.deviceGrant &&
    !caller.browserSession
  );
}
