import type { Command, Turn } from "@ramulus/core";
import type { CommandStore } from "../ports.ts";
import { digestOf } from "./build.ts";

// Snapshot the authenticated identity inside the admission transaction.
// Receipts can be pruned and their command IDs reused before dispatch.
// No prompt, client-supplied distribution or bearer credential belongs here.
type SessionLookup = (id: string) => string | null;
type DeviceInput = "operate" | "dispatch" | "both";
type Source = { authority: string; parentTurn?: string; parentSession?: string; deviceInput?: DeviceInput };
type Kind = "agentSource" | "queuedSource";

function read(repo: CommandStore, workspace: string, owner: string, kind: Kind, id: string) {
  const row = repo.plugins.record(workspace, kind, id);
  if (!row || row.owner !== owner) return null;
  const data = row.data as (Source & { turn?: string }) | null;
  if (!data || typeof data.authority !== "string" || !data.authority) return null;
  // Older device records did not distinguish dispatch from direct operation.
  // A fresh turn can prove the source. A queued edit cannot supply missing evidence.
  if (
    isDevice(data.authority) &&
    data.deviceInput !== "operate" &&
    data.deviceInput !== "dispatch" &&
    data.deviceInput !== "both"
  )
    return null;
  return data;
}

function active(repo: CommandStore, workspace: string, owner: string, turn: Turn) {
  const row = read(repo, workspace, owner, "agentSource", owner);
  // The resume coordinator always links back to the interrupted root.
  return row?.turn && (row.turn === turn.id || (turn.origin === "auto_resume" && turn.autoResumeOfTurnId === row.turn))
    ? row
    : null;
}

function isDevice(authority: string) {
  return (
    authority !== "local-operator" &&
    !authority.startsWith("browser:") &&
    !authority.startsWith("agent:") &&
    !authority.startsWith("companion:")
  );
}

function inputSource(
  repo: CommandStore,
  workspace: string,
  id: string,
  command: string,
  session?: SessionLookup,
  pairedDispatch = false,
): Source | null {
  const authority = repo.receiptBinding(command)?.authorityId;
  if (!authority) return null;
  if (authority.startsWith("companion:")) {
    const parentSession = session?.(authority);
    return parentSession ? { authority, parentSession } : null;
  }
  if (isDevice(authority)) return { authority, deviceInput: pairedDispatch ? "dispatch" : "operate" };
  if (!authority.startsWith("agent:")) return { authority };
  const parentId = authority.slice(6);
  const parent = repo.latestTurn(parentId);
  if (!parent || parent.status !== "running" || parentId === id || repo.agent(parentId)?.workspaceId !== workspace)
    return null;
  const parentSession = session?.(parentId);
  return parentSession ? { authority, parentTurn: parent.id, parentSession } : null;
}

function store(
  repo: CommandStore,
  workspace: string,
  owner: string,
  kind: Kind,
  id: string,
  proof: Source | null,
  turn?: string,
) {
  if (!proof) {
    repo.plugins.eraseRecord(workspace, kind, id);
    return;
  }
  const { authority, parentTurn, parentSession, deviceInput } = proof;
  repo.plugins.saveRecord({
    workspace,
    id,
    kind,
    owner,
    data: { authority, parentTurn, parentSession, deviceInput, turn },
  });
}

// Editing or continuing an existing input can only narrow its privileges.
// Do not join independent grants or promote an item predating provenance.
function narrow(current: Source | null, incoming: Source | null): Source | null {
  if (!current || !incoming) return null;
  if (incoming.authority === "local-operator") return current;
  if (current.authority === incoming.authority) {
    if (current.parentTurn !== incoming.parentTurn || current.parentSession !== incoming.parentSession) return null;
    // A peer can also steer its own assignment as a regular device. Neither
    // input gives the other one permission to continue after revocation.
    return current.deviceInput === incoming.deviceInput ? current : { ...current, deviceInput: "both" };
  }
  if (current.authority === "local-operator" && !incoming.authority.startsWith("agent:")) return incoming;
  if (
    current.authority.startsWith("browser:") &&
    !incoming.authority.startsWith("browser:") &&
    !incoming.authority.startsWith("agent:")
  )
    return incoming;
  return null;
}

/** Inside the transaction that changes a pending item, starts a turn,
 * admits a compaction, or hands a validated steer to the native adapter. */
export function resolvePluginFollowUp(
  repo: CommandStore,
  id: string,
  itemId: string,
  mode: "start" | "merge" | "steer" | "remove",
  command?: string,
  session?: SessionLookup,
) {
  const workspace = repo.agent(id)?.workspaceId;
  if (!workspace) return;
  if (mode === "remove") {
    repo.plugins.eraseRecord(workspace, "queuedSource", itemId);
    return;
  }
  const queued = read(repo, workspace, id, "queuedSource", itemId);
  if (mode === "merge" && queued) repo.plugins.eraseRecord(workspace, "queuedSource", itemId);
  const turn = repo.latestTurn(id);
  if (!turn) return;
  const incoming = command ? narrow(queued, inputSource(repo, workspace, id, command, session)) : queued;
  const next = mode === "start" ? incoming : narrow(active(repo, workspace, id, turn), incoming);
  store(repo, workspace, id, "agentSource", id, next, turn.id);
}

/** Only a fresh interactive turn can establish new trust. */
export function bindPluginInput(
  repo: CommandStore,
  cmd: Command,
  result: Record<string, string> | null,
  session?: SessionLookup,
) {
  if (
    cmd.type !== "agent.create" &&
    cmd.type !== "agent.send" &&
    cmd.type !== "agent.answer" &&
    cmd.type !== "agent.goal" &&
    cmd.type !== "agent.followUp.edit" &&
    cmd.type !== "agent.followUp.continue" &&
    cmd.type !== "agent.review" &&
    cmd.type !== "agent.compact" &&
    cmd.type !== "agent.carriedContext.update"
  )
    return;
  const id = cmd.type === "agent.create" ? result?.agentId : cmd.agentId;
  if (!id) return;
  const workspace = repo.agent(id)?.workspaceId;
  if (!workspace) return;
  const input = inputSource(
    repo,
    workspace,
    id,
    cmd.commandId,
    session,
    cmd.type === "agent.create" && cmd.pairedDispatch === true,
  );
  const item = cmd.type === "agent.followUp.edit" ? cmd.itemId : result?.followUpId;
  if (item) {
    const previous = read(repo, workspace, id, "queuedSource", item);
    const fresh =
      cmd.type === "agent.send" ||
      (cmd.type === "agent.compact" &&
        !previous &&
        repo.pendingFollowUps(id).some((entry) => entry.id === item && entry.revision === 0));
    store(repo, workspace, id, "queuedSource", item, fresh ? input : narrow(previous, input));
    return;
  }
  const turn = repo.latestTurn(id);
  if (!turn) return;
  const fresh =
    result?.turnId === turn.id &&
    (cmd.type === "agent.create" ||
      cmd.type === "agent.send" ||
      cmd.type === "agent.goal" ||
      cmd.type === "agent.answer");
  const previous = fresh ? null : active(repo, workspace, id, turn);
  const next = fresh ? input : narrow(previous, input);
  if (!fresh && next === previous) return;
  store(repo, workspace, id, "agentSource", id, next, turn.id);
  return id;
}

interface LiveSources {
  browser: (hash: string) => boolean;
  device: (grant: string, workspace: string, input: DeviceInput) => boolean;
  agent: SessionLookup;
  companion?: (authority: string, workspace: string) => { readOnly: boolean } | null;
}

export function agentPluginSource(repo: CommandStore, id: string, requestedWorkspace: string, live: LiveSources) {
  const start = repo.agent(id);
  if (!start) return null;
  const workspace = start.workspaceId;
  const latest = repo.latestTurn(id);
  if (!latest) return null;
  let turn = latest;
  let caller = id;
  const visited = new Set<string>();
  let readOnly = false;
  const upstream: string[] = [];
  // Keep child edits continuous within a delegation. A new turn, session
  // or authority at any upstream hop is a different delegation.
  const path: [string, string, string][] = [];
  for (let depth = 0; depth < 16; depth++) {
    if (visited.has(caller)) return null;
    visited.add(caller);
    const agent = repo.agent(caller);
    if (!agent || agent.archived || agent.workspaceId !== workspace || agent.scopeFence || !live.agent(caller))
      return null;
    readOnly ||= agent.permissionMode === "read-only";
    const row = active(repo, workspace, caller, turn);
    if (!row) return null;
    const actor = row.authority;
    if (actor.startsWith("companion:")) {
      // A queued request must still belong to the original Companion turn
      // when it runs. It does not inherit the workspace Agent's own grants.
      if (
        requestedWorkspace !== workspace ||
        !row.parentSession ||
        latest.status !== "running" ||
        live.agent(actor) !== row.parentSession
      )
        return null;
      const source = live.companion?.(actor, workspace);
      if (!source) return null;
      readOnly ||= source.readOnly;
      return {
        turn: latest.id,
        readOnly,
        upstream: [...upstream, actor],
        channel: "cli" as const,
        origin: digestOf(JSON.stringify([actor, row.parentSession, path, readOnly])),
      };
    }
    if (!actor.startsWith("agent:")) {
      const device = isDevice(actor);
      readOnly ||= device;
      const scope = {
        turn: latest.id,
        readOnly,
        origin: digestOf(JSON.stringify(device ? [actor, path, readOnly, row.deviceInput] : [actor, path, readOnly])),
        ...(upstream.length ? { upstream } : {}),
      };
      if (actor === "local-operator") return { ...scope, channel: "cli" as const };
      if (actor.startsWith("browser:")) {
        const browserSession = actor.slice(8);
        return live.browser(browserSession) ? { ...scope, channel: "web" as const, browserSession } : null;
      }
      if (requestedWorkspace !== workspace || !row.deviceInput || !live.device(actor, workspace, row.deviceInput))
        return null;
      return { ...scope, channel: "device" as const, grant: actor };
    }
    if (requestedWorkspace !== workspace || !row.parentTurn) return null;
    caller = actor.slice(6);
    if (
      !row.parentSession ||
      live.agent(caller) !== row.parentSession ||
      (agent.spawnedByAgentId && agent.spawnedByAgentId !== caller)
    )
      return null;
    upstream.push(actor);
    path.push([actor, row.parentTurn, row.parentSession]);
    const parent = repo.latestTurn(caller);
    if (!parent || parent.status !== "running" || parent.id !== row.parentTurn || latest.status !== "running")
      return null;
    turn = parent;
  }
  return null;
}
