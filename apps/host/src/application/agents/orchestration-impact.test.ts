import { expect, it } from "vitest";
import { OrchestrationService, type OrchestrationServiceOptions } from "./orchestration.ts";

function agent(id: string, parentId?: string, spawnedByAgentId?: string) {
  return { id, parentId, spawnedByAgentId, state: "running", workspaceId: "ws", createdAt: 0 };
}

function impact(
  agents: ReturnType<typeof agent>[],
  assignments: unknown[],
  targetKind: "agent" | "workspace" = "agent",
) {
  const service = new OrchestrationService({
    hostId: "local",
    libraryCatalog: {},
    repo: {
      activeAgents: () => agents,
      agentsByWorkspace: (id: string) => agents.filter((a) => a.workspaceId === id),
      assignments: () => assignments,
      workspace: () => ({ id: "ws", name: "workspace" }),
      openRequests: () => [],
      reports: () => [],
      crossQuestions: () => [],
    },
  } as unknown as OrchestrationServiceOptions);
  return service.graphImpact(targetKind, targetKind === "workspace" ? "ws" : "0");
}

it("visits every source once when looking up the impact of a 128-node chain", () => {
  const agents = Array.from({ length: 128 }, (_, i) => agent(String(i), String(i - 1)));
  let reads = 0;
  const assignments = Array.from({ length: 10_000 }, (_, i) => ({
    id: String(i),
    status: i % 2 ? "running" : "completed",
    get fromAgent() {
      reads++;
      return { agentId: "unrelated", hostId: "local" };
    },
    toAgent: { hostId: "local", agentId: "other" },
  }));
  const result = impact(agents, assignments);
  expect(reads).toBe(10_000);
  expect(result.activeAgents.map((a) => a.id)).toEqual(agents.map((a) => a.id));
  expect(result.activeAssignments).toHaveLength(0);
});

it("keeps child-before-assignment order across cycles, missing parents and duplicate edges, excluding remote edges", () => {
  const agents = [
    agent("0", "last"),
    agent("b", undefined, "0"),
    agent("a", "0", "0"),
    agent("later", "a"),
    agent("remote"),
    agent("last"),
    agent("c"),
  ];
  const edge = (from: string, to: string, source = "local", target = "local") => ({
    fromAgent: { agentId: from, hostId: source },
    toAgent: { agentId: to, hostId: target },
    status: "completed",
  });
  const result = impact(agents, [
    edge("0", "c"),
    edge("0", "b"),
    edge("0", "c"),
    edge("c", "archived"),
    edge("archived", "last"),
    edge("0", "remote", "local", "other"),
    edge("0", "remote", "other"),
    edge("last", "0"),
  ]);
  expect(result.activeAgents.map((a) => a.id)).toEqual(["0", "b", "a", "c", "later", "last"]);
});

it("keeps assignments touching a local endpoint and ignores a remote ID collision", () => {
  const here = { hostId: "local", agentId: "0" };
  const other = { hostId: "local", agentId: "unrelated" };
  const remote = { hostId: "remote", agentId: "0" };
  const result = impact(
    [agent("0"), agent("unrelated")],
    [
      { id: "foreign-source", fromAgent: remote, toAgent: other, status: "running" },
      { id: "foreign-target", fromAgent: other, toAgent: remote, status: "running" },
      { id: "outgoing", fromAgent: here, toAgent: remote, status: "running" },
      { id: "incoming", fromAgent: remote, toAgent: here, status: "running" },
    ],
  );
  expect(result.activeAgents.map((row) => row.id)).toEqual(["0"]);
  expect(result.activeAssignments.map((row) => row.id)).toEqual(["outgoing", "incoming"]);
});

it("keeps an idle workspace safe to archive when only a peer workspace with the same ID is busy", () => {
  const outside = { ...agent("source"), workspaceId: "elsewhere" };
  const idle = { ...agent("worker"), state: "idle" };
  const remote = {
    id: "remote",
    status: "running",
    fromAgent: { hostId: "local", agentId: outside.id },
    toAgent: { hostId: "peer", agentId: idle.id },
    targetHostId: "peer",
    targetWorkspaceId: idle.workspaceId,
    runId: "remote-run",
  };
  const downstream = {
    ...remote,
    id: "dependent",
    status: "pending_deps",
    targetWorkspaceId: "another",
    toAgent: null,
    runId: null,
    dependsOn: [remote.id],
  };
  expect(impact([outside, idle], [remote, downstream], "workspace")).toMatchObject({
    activeAgents: [],
    activeAssignments: [],
    waitingDownstream: [],
    blockingRunIds: [],
    safeToArchive: true,
  });
});

it("keeps local workspace targets without an Agent and remote work delegated by a local member", () => {
  const member = { ...agent("member"), state: "idle" };
  const local = {
    id: "local-target",
    status: "queued",
    fromAgent: { hostId: "local", agentId: "outside" },
    toAgent: null,
    targetHostId: "local",
    targetWorkspaceId: member.workspaceId,
    runId: null,
  };
  const outgoing = {
    ...local,
    id: "outgoing",
    status: "running",
    fromAgent: { hostId: "local", agentId: member.id },
    targetHostId: "peer",
    toAgent: { hostId: "peer", agentId: "worker" },
    runId: "outgoing-run",
  };
  const result = impact([member], [local, outgoing], "workspace");
  expect(result.activeAssignments.map((a) => a.id)).toEqual([local.id, outgoing.id]);
  expect(result.blockingRunIds).toEqual([outgoing.runId]);
  expect(result.safeToArchive).toBe(false);
});
