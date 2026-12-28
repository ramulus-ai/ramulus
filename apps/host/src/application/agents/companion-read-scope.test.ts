import type {
  CompanionDefaultWorkspacePolicy,
  CompanionTokenWorkspaceGrant,
  DeviceGrant,
  HostEvent,
  Snapshot,
} from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { scopeSnapshot, visibleEvent } from "../../connections/scope.ts";
import type { HostInstance } from "../../host.ts";
import type { CommandStore } from "../ports.ts";
import { AgentAccessService } from "./access.ts";

function fixture(agents = [{ id: "agent", workspaceId: "w1" }]) {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: `w${i}`, projectId: `p${i}` }));
  let policy: CompanionDefaultWorkspacePolicy = "all_workspaces";
  let notify!: (event: HostEvent) => void;
  const repo = {
    subscribe: (listener: typeof notify) => {
      notify = listener;
      return () => {};
    },
    workspace: vi.fn((id: string) => rows.find((w) => w.id === id)),
    workspaces: vi.fn(() => rows),
    projects: vi.fn(() => [...rows.map((w) => ({ id: w.projectId })), { id: "empty" }]),
    peerHosts: vi.fn(() => []),
    computerSettings: () => ({ safety: { scopeMode: "disabled" } }),
    browserSessions: () => [],
    computerSessions: () => [],
    agent: vi.fn((id: string) => agents.find((a) => a.id === id) ?? null),
    companionDefaults: vi.fn(() => ({ defaultWorkspacePolicy: policy })),
  };
  const service = new AgentAccessService({
    repo: repo as unknown as CommandStore,
    hostId: "host",
    hostName: "host",
    hostOrigin: () => "",
  });
  const { principal } = service.issueCompanionToken({ companionId: "companion", role: "main", turnId: "turn" });
  const emit = (event: unknown) => notify(event as HostEvent);
  return {
    service,
    repo,
    principal,
    emit,
    grants: (workspaceGrants: CompanionTokenWorkspaceGrant[]) =>
      emit({
        type: "companion.upserted",
        companion: { companionId: principal.companionId },
        config: { workspaceGrants },
      }),
    deny: () => {
      policy = "deny_all";
      notify({ type: "companion.defaults.updated", defaults: { defaultWorkspacePolicy: policy } } as HostEvent);
    },
  };
}

it("uses one defaults read and the workspace rows already loaded by the actor context", () => {
  const { service, principal, repo, deny } = fixture();
  const context = () =>
    service.buildActorContext({
      kind: "companion_turn",
      companionPrincipal: principal,
      authorityId: "companion",
      hostVersion: "1",
      dataEpoch: "epoch",
      instanceId: "host",
    });
  expect(context().scope.allowedWorkspaceIds).toHaveLength(100);
  expect(repo.workspaces).toHaveBeenCalledTimes(1);
  expect(repo.workspace).not.toHaveBeenCalled();
  expect(repo.companionDefaults).toHaveBeenCalledTimes(1);
  deny();
  expect(context().scope.allowedProjectIds).toEqual([]);
  expect(repo.companionDefaults).toHaveBeenCalledTimes(2);
});

it("skips workspace policy and directory reads during memory review on a reused token", () => {
  const { service, repo } = fixture();
  const review = service.rebindCompanionTurn("turn", {
    companionId: "companion",
    role: "main",
    turnId: "review",
    memoryReview: true,
  });
  expect(review).toBeTruthy();
  if (!review) return;
  const context = service.buildActorContext({
    kind: "companion_turn",
    companionPrincipal: review,
    authorityId: "companion",
    hostVersion: "1",
    dataEpoch: "epoch",
    instanceId: "host",
  });
  expect(context.scope).toMatchObject({ allowedWorkspaceIds: [], allowedProjectIds: [], computerScope: null });
  expect(context.peers).toEqual([]);
  expect(repo.companionDefaults).not.toHaveBeenCalled();
  expect(repo.workspaces).not.toHaveBeenCalled();
  expect(repo.projects).not.toHaveBeenCalled();
  expect(repo.peerHosts).not.toHaveBeenCalled();
});

it("reuses event-maintained scope for 1000 durable messages and respects revocations on the next event", () => {
  const { service, principal, repo, emit, deny, grants } = fixture();
  const visible = (seq: number) =>
    service.visibleEventForCompanion(principal, {
      type: "item.upserted",
      seq,
      item: { agentId: "agent" },
    } as HostEvent);
  for (let i = 1; i <= 1000; i++) expect(visible(i)).toBe(true);
  expect(repo.workspace).toHaveBeenCalledTimes(1);
  expect(repo.companionDefaults).toHaveBeenCalledTimes(1);
  expect(repo.agent).toHaveBeenCalledTimes(1);
  deny();
  expect(visible(1001)).toBe(false);
  grants([{ scopeKind: "project", scopeId: "p1", access: "read-only" }]);
  expect(visible(1002)).toBe(true);
  emit({ type: "workspace.upserted", workspace: { id: "w1", projectId: "p2" } });
  expect(visible(1003)).toBe(false);
  grants([{ scopeKind: "workspace", scopeId: "w1", access: "workspace" }]);
  expect(visible(1004)).toBe(true);
  grants([]);
  expect(visible(1005)).toBe(false);
  expect(service.isActiveCompanionPrincipal(principal)).toBe(true);
  service.setCompanionTurnActive("turn", false);
  expect(service.isActiveCompanionPrincipal(principal)).toBe(false);
  service.rebindCompanionTurn("turn", { companionId: "companion", turnId: "next", role: "main" });
  expect(service.isActiveCompanionPrincipal(principal)).toBe(false);
});

function orchestrationSnapshot(): Snapshot {
  const local = { hostId: "host", dataEpoch: "epoch", agentId: "x", workspaceId: "w1" };
  const hidden = { ...local, agentId: "y", workspaceId: "w2" };
  const peer = { ...local, hostId: "peer", dataEpoch: "peer-epoch" };
  const links = [
    { id: "outgoing", fromAgent: local, toAgent: peer },
    { id: "incoming", fromAgent: peer, toAgent: local },
    { id: "peer-target", fromAgent: hidden, toAgent: peer },
    { id: "peer-source", fromAgent: peer, toAgent: hidden },
    { id: "peer-only", fromAgent: peer, toAgent: { ...peer, agentId: "peer-worker" } },
    { id: "unknown-host", fromAgent: hidden, toAgent: { ...local, hostId: undefined } },
    { id: "same-tree", fromAgent: hidden, toAgent: hidden, coordinationId: "tree" },
  ];
  return {
    executors: [],
    library: [],
    projects: [],
    workspaces: [
      { id: "w1", projectId: "p1", hostId: "host" },
      { id: "w2", projectId: "p2", hostId: "host" },
    ],
    agents: [local, hidden].map(({ agentId, workspaceId }) => ({ id: agentId, workspaceId })),
    companionDefaults: { defaultWorkspacePolicy: "deny_all" },
    crossQuestions: links,
    assignments: [
      ...links.map((link) => ({
        ...link,
        targetHostId: link.toAgent.hostId,
        targetWorkspaceId: link.toAgent.workspaceId,
      })),
      { id: "pending", fromAgent: local, toAgent: null, targetHostId: "peer", targetWorkspaceId: "w1" },
      { id: "peer-workspace", fromAgent: hidden, toAgent: null, targetHostId: "peer", targetWorkspaceId: "w1" },
      { id: "local-workspace", fromAgent: hidden, toAgent: null, targetHostId: "host", targetWorkspaceId: "w1" },
    ],
  } as unknown as Snapshot;
}

function expectOrchestrationScope(
  snapshot: Snapshot,
  readSnapshot: () => Snapshot,
  visible: (event: HostEvent) => boolean,
  questionIds: string[],
  assignmentOnly: string[],
) {
  const assignmentIds = [...questionIds, ...assignmentOnly];
  let seq = 0;
  for (const assignment of snapshot.assignments ?? []) {
    expect(visible({ seq: ++seq, type: "assignment.upserted", assignment }), assignment.id).toBe(
      assignmentIds.includes(assignment.id),
    );
  }
  for (const question of snapshot.crossQuestions ?? []) {
    expect(visible({ seq: ++seq, type: "crossQuestion.upserted", question }), question.id).toBe(
      questionIds.includes(question.id),
    );
  }
  const scoped = readSnapshot();
  expect(scoped.assignments?.map((a) => a.id)).toEqual(assignmentIds);
  expect(scoped.crossQuestions?.map((q) => q.id)).toEqual(questionIds);
}

it("isolates Companion assignment and question endpoints by Host and applies revocation on the next event", () => {
  const snapshot = orchestrationSnapshot();
  const { service, principal, repo, grants, deny } = fixture(snapshot.agents);
  deny();
  grants([{ scopeKind: "workspace", scopeId: "w1", access: "read-only" }]);
  const visible = (event: HostEvent) => service.visibleEventForCompanion(principal, event);
  const scoped = () => service.scopeSnapshotForCompanion(principal, snapshot);
  expectOrchestrationScope(snapshot, scoped, visible, ["outgoing", "incoming"], ["pending"]);
  grants([]);
  expectOrchestrationScope(snapshot, scoped, visible, [], []);
  expect(repo.agent).toHaveBeenCalledTimes(2);
  expect(repo.workspace).toHaveBeenCalledTimes(2);
  expect(repo.companionDefaults).toHaveBeenCalledTimes(1);
});

it("isolates Agent assignment and question endpoints by Host while retaining coordination access", () => {
  const snapshot = orchestrationSnapshot();
  const { service, emit } = fixture(snapshot.agents);
  emit({ type: "project.upserted", project: { id: "p2", personal: true } });
  const principal = service.principalForAgent("x");
  expect(principal).toBeTruthy();
  if (!principal) return;
  const actor = { ...principal, rootAgentId: "tree" };
  expectOrchestrationScope(
    snapshot,
    () => service.scopeSnapshot(actor, snapshot),
    (event) => service.visibleEvent(actor, event),
    ["outgoing", "incoming", "same-tree"],
    ["pending"],
  );
});

it("isolates device assignment and question endpoints by Host even for matching workspace IDs", () => {
  const snapshot = orchestrationSnapshot();
  const host = {
    hostId: "host",
    scopeCache: {
      workspace: (id: string) => snapshot.workspaces.find((w) => w.id === id),
      agentWorkspaceId: (id: string) => snapshot.agents.find((a) => a.id === id)?.workspaceId,
    },
  } as unknown as HostInstance;
  const grant = { scope: "selected_workspaces", workspaceIds: ["w1"], capabilities: ["read"] } as DeviceGrant;
  expectOrchestrationScope(
    snapshot,
    () => scopeSnapshot(host, grant, snapshot),
    (event) => visibleEvent(host, grant, event),
    ["outgoing", "incoming"],
    ["pending", "local-workspace"],
  );
});
