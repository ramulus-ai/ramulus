import type { Agent, Assignment } from "@ramulus/core";
import { expect, it } from "vitest";
import { resolveParentAgentId } from "../../model/tree.ts";
import { createConversationRelationsSelector } from "./conversation-relations.ts";

function agent(id: string, parentId: string | null = null, forkOf: string | null = null): Agent {
  return { id, title: id, parentId, forkOf } as Agent;
}

function assignment(from: string, to: string): Assignment {
  return { fromAgent: { agentId: from }, toAgent: { agentId: to }, status: "running" } as Assignment;
}

it("uses current rows when panes share the same layout and preserves unchanged projections", () => {
  const first = createConversationRelationsSelector("first");
  const second = createConversationRelationsSelector("second");
  const agents = [
    agent("parent"),
    agent("fork"),
    agent("first", "parent", "fork"),
    agent("child", "first"),
    agent("second"),
  ];
  const initial = first({ agents });
  const other = second({ agents });
  const replacement = agents.map((a) => (a.id === "second" ? a : { ...a, title: `new ${a.id}` }));
  // The unrelated pane can receive the new snapshot first.
  expect(second({ agents: replacement })).toBe(other);
  const changed = first({ agents: replacement });
  expect(changed.parent).toBe(replacement[0]);
  expect(changed.forkSrc).toBe(replacement[1]);
  expect(changed.agent).toBe(replacement[2]);
  expect(changed.allAgents.map((a) => a.title)).toEqual(["new fork", "new first", "new child"]);
  expect(changed.allAgents).not.toBe(initial.allAgents);
  expect(first({ agents: replacement.slice() })).toBe(changed);
  expect(first({ agents: replacement })).toBe(changed);
});

it("recomputes membership for same-length reorders, parent and fork edits, removal and later restore", () => {
  const select = createConversationRelationsSelector("a");
  const agents = [agent("a", "p", "f"), agent("p"), agent("f"), agent("child", "a"), agent("other")];
  const ids = (rows: Agent[]) => select({ agents: rows }).allAgents.map((a) => a.id);
  expect(ids(agents)).toEqual(["a", "f", "child"]);
  const reordered = [...agents].reverse();
  expect(ids(reordered)).toEqual(["child", "f", "a"]);
  const reparented = reordered.map((a) => (a.id === "child" ? agent("child", "other") : a));
  expect(ids(reparented)).toEqual(["f", "a"]);
  const sibling = reparented.map((a) => (a.id === "other" ? agent("other", null, "f") : a));
  expect(ids(sibling)).toEqual(["other", "f", "a"]);
  const removed = sibling.filter((a) => a.id !== "a");
  expect(select({ agents: removed }).agent).toBeUndefined();
  expect(ids(removed)).toEqual([]);
  expect(ids(agents)).toEqual(["a", "f", "child"]);
});

it("updates delegated parents and children even when only assignments change", () => {
  const select = createConversationRelationsSelector("a");
  const agents = [agent("a"), agent("b"), agent("c")];
  const assignments = [assignment("b", "a"), assignment("a", "c")];
  const initial = select({ agents, assignments });
  expect(initial.parent?.id).toBe("b");
  expect(initial.allAgents.map((a) => a.id)).toEqual(["a", "c"]);
  expect(select({ agents: agents.slice(), assignments: assignments.slice() })).toBe(initial);
  const changed = select({ agents, assignments: [assignment("c", "a"), assignment("a", "b")] });
  expect(changed.parent?.id).toBe("c");
  expect(changed.allAgents.map((a) => a.id)).toEqual(["a", "b"]);
  expect(changed.assignments.map((a) => a.toAgent?.agentId)).toEqual(["b"]);
  const cleared = select({ agents });
  expect(cleared.parent).toBeUndefined();
  expect(cleared.allAgents.map((a) => a.id)).toEqual(["a"]);
});

it("reads updated outgoing details and re-evaluates the incoming parent after cancellation", () => {
  const select = createConversationRelationsSelector("a");
  const agents = [agent("a"), agent("b"), agent("c")];
  const assignments = [assignment("b", "a"), assignment("c", "a"), assignment("a", "b")];
  const initial = select({ agents, assignments });
  expect(initial.parent?.id).toBe("c");
  const updated = assignments.map((row) => ({ ...row, title: "Updated" }));
  const changed = select({ agents: agents.slice(), assignments: updated });
  expect(changed.assignments[0]).toBe(updated[2]);
  expect(changed.allAgents).toBe(initial.allAgents);
  expect(changed.parent).toBe(initial.parent);
  const cancelled = updated.map((row, i) => (i === 1 ? { ...row, status: "cancelled" as const } : row));
  const fallback = select({ agents, assignments: cancelled });
  expect(fallback.parent?.id).toBe("b");
  expect(fallback.assignments).toBe(changed.assignments);
});

it("keeps snapshot order and parent semantics for interleaved forks, assignments, orphans and siblings", () => {
  const agents = Array.from(
    { length: 113 },
    (_, i) =>
      ({
        id: String(i),
        title: String(i),
        parentId: i % 3 === 0 ? String((i * 37) % 118) : null,
        forkOf: i % 4 === 0 ? String((i * 13) % 24) : null,
      }) as Agent,
  );
  const assignments = Array.from(
    { length: 240 },
    (_, i) =>
      ({
        fromAgent: { agentId: String(i % 11) },
        toAgent: { agentId: String((i * 3) % 59) },
        status: i % 4 === 0 ? "cancelled" : "running",
      }) as Assignment,
  );
  for (const agent of agents) {
    const select = createConversationRelationsSelector(agent.id);
    const result = select({ agents, assignments });
    const outgoing = assignments.filter((row) => row.fromAgent.agentId === agent.id);
    const expected = agents.filter(
      (other) =>
        other.id === agent.id ||
        other.forkOf === agent.id ||
        other.parentId === agent.id ||
        (agent.forkOf && (other.id === agent.forkOf || other.forkOf === agent.forkOf)) ||
        (agent.parentId && other.parentId === agent.parentId) ||
        outgoing.some((row) => row.toAgent?.agentId === other.id),
    );
    expect(result.allAgents).toEqual(expected);
    expect(result.assignments).toEqual(outgoing);
    expect(result.parent?.id ?? null).toBe(
      agents.find((a) => a.id === resolveParentAgentId(agent, assignments))?.id ?? null,
    );
    expect(result.forkSrc?.id ?? null).toBe(agent.forkOf);
    expect(select({ agents, assignments })).toBe(result);
    expect(select({ agents: [...agents, { id: "unrelated" } as Agent], assignments: assignments.slice() })).toBe(
      result,
    );
    const renamed = { ...agent, title: "renamed" };
    const changed = select({ agents: agents.map((row) => (row === agent ? renamed : row)), assignments });
    expect(changed.agent).toBe(renamed);
    expect(changed.allAgents).toContain(renamed);
  }
});
