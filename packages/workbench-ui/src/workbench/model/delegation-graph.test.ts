import type { Agent, AgentReport, Assignment, GraphDag } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  buildEnrichedGraph,
  buildHierarchicalListOrder,
  computeFitTransform,
  computeNodeLineage,
  graphPort,
  hubNeighbor,
  layoutDelegationGraph,
  matchesGraphFilter,
  oppositeSide,
} from "./delegation-graph.ts";

function makeNode(id: string, overrides: Partial<GraphDag["nodes"][number]> = {}): GraphDag["nodes"][number] {
  return {
    id,
    kind: "assignment",
    assignmentId: id,
    agentId: `ag-${id}`,
    hostId: "local",
    hostName: "Local",
    workspaceId: "w-1",
    workspaceName: "main",
    branch: "main",
    title: `Task ${id}`,
    profile: "worker",
    executor: "codex",
    depth: 1,
    scope: "same-workspace",
    state: "running",
    attention: null,
    gate: "auto",
    latestReportStatus: null,
    latestReportSummary: null,
    elapsedMs: 1000,
    offline: false,
    ...overrides,
  };
}

function fanOut(count: number): GraphDag {
  const workers = Array.from({ length: count }, (_, i) =>
    makeNode(`w${i}`, { scope: "sibling-worktree", branch: `feat/task-${i}` }),
  );
  return {
    coordinationId: "parallel",
    suiteName: null,
    orchestration: null,
    nodes: [makeNode("root", { kind: "agent", depth: 0, assignmentId: null }), ...workers],
    edges: workers.map(({ id }) => ({ from: "root", to: id, kind: "delegates" })),
    criticalPathIds: [],
    blockingNodeIds: [],
    acceptanceGates: [],
    summary: {
      total: count,
      pending: 0,
      running: count,
      blocked: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      unknown: 0,
    },
  };
}

function branchOut(count: number, parents: number[]) {
  const dag = fanOut(count);
  for (const [i, parent] of parents.entries()) {
    const from = dag.nodes[parent + 1]!;
    const node = makeNode(`w${count + i}`, { depth: from.depth + 1 });
    dag.nodes.push(node);
    dag.edges.push({ from: from.id, to: node.id, kind: "delegates" });
  }
  return buildEnrichedGraph(dag, { agents: [], workspaces: [] });
}

describe("delegation-graph model & layout engine", () => {
  it.each([
    { orientation: "tb", count: 3, w: 700, h: 608, expected: [1, 1, 0, 1] },
    { orientation: "lr", count: 3, w: 990, h: 510, expected: [0, 1, 1, 1] },
    { orientation: "tb", count: 4, w: 700, h: 608, expected: [1, 1, 1, 1] },
    { orientation: "tb", count: 8, w: 700, h: 608, expected: [2, 2, 2, 2] },
    { orientation: "lr", count: 12, w: 1382, h: 688, expected: [3, 3, 3, 3] },
    { orientation: "tb", count: 12, w: 700, h: 608, expected: [4, 4, 2, 2] },
    { orientation: "tb", count: 24, w: 700, h: 608, expected: [8, 8, 4, 4] },
  ] as const)(
    "fans $count direct workers around their coordinator in a $w x $h pane ($orientation)",
    ({ orientation, count, w, h, expected }) => {
      const graph = buildEnrichedGraph(fanOut(count), { agents: [], workspaces: [] });
      const layout = layoutDelegationGraph(graph, orientation, { viewport: { w, h } });
      const root = layout.nodesById.get("root")!;
      expect(layout.nodes.map((n) => n.item.id)).toEqual(graph.nodes.map((n) => n.id));
      expect(layout.waves.map((wave) => wave.count)).toEqual([1, count]);
      const sides = ["left", "right", "top", "bottom"] as const;
      expect(layout.hubSides).toHaveLength(Math.min(4, count));
      for (const [i, side] of sides.entries()) {
        const group = layout.nodes.filter((n) => n.layer === 1 && n.outSide === side);
        expect(group).toHaveLength(expected[i]!);
        if (!group.length) continue;
        expect(layout.hubSides).toContain(side);
        const id = hubNeighbor(layout, root, ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"][i]!);
        expect(group.some((n) => n.item.id === id)).toBe(true);
        if (count > 3) {
          const cross = side === "top" || side === "bottom" ? "x" : "y";
          expect(group[0]![cross] + group.at(-1)![cross]).toBe(2 * root[cross]);
        }
      }
      for (const [i, a] of layout.nodes.entries()) {
        for (const b of layout.nodes.slice(i + 1)) {
          expect(Math.abs(a.x - b.x) > a.w || Math.abs(a.y - b.y) > a.h).toBe(true);
        }
      }
      expect(layout.edges).toHaveLength(count);
      for (const route of layout.edges) {
        const target = layout.nodesById.get(route.edge.to)!;
        expect(route.spoke).toBe(true);
        expect({ x: route.x1, y: route.y1 }).toEqual(graphPort(root, target.outSide));
        expect({ x: route.x2, y: route.y2 }).toEqual(graphPort(target, oppositeSide[target.outSide]));
        expect(route.d.startsWith(`M ${route.x1} ${route.y1} `)).toBe(true);
        expect(route.d.endsWith(`${route.x2} ${route.y2}`)).toBe(true);
      }
    },
  );

  it("keeps small delegations directional", () => {
    const graph = buildEnrichedGraph(fanOut(2), { agents: [], workspaces: [] });
    expect(layoutDelegationGraph(graph, "tb", { viewport: { w: 700, h: 608 } })).toEqual(
      layoutDelegationGraph(graph, "tb"),
    );
  });

  it("keeps all four arms and existing positions when a fifth of eight workers delegates", () => {
    const parents = [0, 1, 2, 3, 8, 9, 10, 11];
    const options = { viewport: { w: 1382, h: 688 } };
    const before = layoutDelegationGraph(branchOut(8, parents), "lr", options);
    const after = layoutDelegationGraph(branchOut(8, [...parents, 4]), "lr", options);
    expect(after.hubSides).toHaveLength(4);
    expect(after.waves.map((w) => w.count)).toEqual([1, 8, 5, 4]);
    expect(new Set(after.nodes.filter((n) => n.layer === 3).map((n) => n.outSide)).size).toBe(4);
    for (const { item, x, y, inSide, outSide } of before.nodes) {
      expect(after.nodesById.get(item.id)).toMatchObject({ x, y, inSide, outSide });
    }
    expect(after.edges.filter((e) => e.spoke)).toHaveLength(8);
    expect(after.edges).toHaveLength(17);
  });

  it("balances two growing siblings that were originally on the same side", () => {
    const options = { viewport: { w: 1382, h: 688 } };
    const base = layoutDelegationGraph(branchOut(8, []), "lr", options);
    const pair = base.nodes.filter((n) => n.layer === 1 && n.outSide === "right");
    const parents = pair.map((n) => Number(n.item.id.slice(1)));
    const grown = layoutDelegationGraph(branchOut(8, parents), "lr", options);
    expect(grown.nodes.filter((n) => n.layer === 2).map((n) => n.outSide)).toEqual(["right", "left"]);
    expect(
      grown.nodes.filter((n) => n.layer === 1 && n.outSide === base.nodesById.get(n.item.id)?.outSide),
    ).toHaveLength(6);
  });

  it.each([
    { orientation: "lr", w: 1382, h: 688, compact: false },
    { orientation: "tb", w: 762, h: 968, compact: false },
    { orientation: "tb", w: 510, h: 690, compact: false },
    { orientation: "tb", w: 390, h: 690, compact: true },
    { orientation: "lr", w: 844, h: 300, compact: true },
  ] as const)("reserves uneven subtrees out to the fourth level at $w x $h", ({ orientation, w, h, compact }) => {
    const graph = branchOut(9, [0, 1, 2, 3, 4, 5, 6, 7, 8, 0, 3, 5, 9, 9, 10, 13, 13, 18, 19, 20, 21, 24, 28]);
    const layout = layoutDelegationGraph(graph, orientation, { compact, viewport: { w, h } });
    const root = layout.nodesById.get("root")!;
    expect(layout.hubSides).toBeDefined();
    expect(2 * root.x + root.w).toBe(layout.width);
    expect(2 * root.y + root.h).toBe(layout.height);
    expect(layout.nodes).toHaveLength(graph.nodes.length);
    expect(layout.edges).toHaveLength(graph.edges.length);
    for (const [i, a] of layout.nodes.entries()) {
      const wave = layout.waves[a.layer]!;
      expect(a.x >= 0 && a.y >= 0 && a.x + a.w <= layout.width && a.y + a.h <= layout.height).toBe(true);
      expect(a.x >= wave.x && a.y >= wave.y && a.x + a.w <= wave.x + wave.w && a.y + a.h <= wave.y + wave.h).toBe(true);
      for (const b of layout.nodes.slice(i + 1)) {
        expect(Math.abs(a.x - b.x) > a.w || Math.abs(a.y - b.y) > a.h).toBe(true);
      }
    }
    for (const route of layout.edges) {
      const parent = layout.nodesById.get(route.edge.from)!;
      const child = layout.nodesById.get(route.edge.to)!;
      expect({ x: route.x2, y: route.y2 }).toEqual(graphPort(child, child.inSide));
      if (parent.item.isRoot) continue;
      expect(child.layer).toBe(parent.layer + 1);
      expect(child.outSide).toBe(parent.outSide);
      expect(child.inSide).toBe(oppositeSide[parent.outSide]);
      expect({ x: route.x1, y: route.y1 }).toEqual(graphPort(parent, parent.outSide));
      const direction = { top: "ArrowUp", bottom: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
      expect(hubNeighbor(layout, child, direction[child.inSide])).toBe(parent.item.id);
      const delta = {
        top: route.y1 - route.y2,
        bottom: route.y2 - route.y1,
        left: route.x1 - route.x2,
        right: route.x2 - route.x1,
      };
      expect(delta[parent.outSide]).toBeGreaterThan(0);
    }
  });

  it("fits long branches along the tall axis and leaves the sides for short tasks", () => {
    const graph = branchOut(8, [0, 1, 2, 3, 8, 9, 10, 11, 4]);
    const layout = layoutDelegationGraph(graph, "tb", { viewport: { w: 762, h: 968 } });
    expect(layout.hubSides).toHaveLength(4);
    expect(new Set(layout.nodes.filter((n) => n.layer > 1).map((n) => n.outSide))).toEqual(new Set(["top", "bottom"]));
    expect(computeFitTransform(layout, 798, 1042).scale).toBeGreaterThan(0.6);
  });

  it("keeps a shared dependency on the layered router without duplicating the join", () => {
    const dag = fanOut(8);
    dag.nodes.push(makeNode("join", { depth: 2 }));
    for (let i = 0; i < 8; i++) dag.edges.push({ from: `w${i}`, to: "join", kind: "depends_on" });
    const graph = buildEnrichedGraph(dag, { agents: [], workspaces: [] });
    const layout = layoutDelegationGraph(graph, "lr", { viewport: { w: 1382, h: 688 } });
    expect(layout.hubSides).toBeUndefined();
    expect(layout.nodes.filter((n) => n.item.id === "join")).toHaveLength(1);
    expect(layout.edges.filter((e) => e.edge.to === "join")).toHaveLength(8);
  });

  it.each([false, true])("uses two opposing branches in a narrow pane (compact: %s)", (compact) => {
    const graph = buildEnrichedGraph(fanOut(8), { agents: [], workspaces: [] });
    const viewport = { w: compact ? 390 : 560, h: 690 };
    const layout = layoutDelegationGraph(graph, "tb", { compact, viewport });
    const root = layout.nodesById.get("root")!;
    expect(layout.hubSides).toEqual(["top", "bottom"]);
    expect(layout.width).toBeLessThanOrEqual(viewport.w);
    for (const side of ["top", "bottom"] as const) {
      const start = graphPort(root, side);
      const group = layout.edges.filter((e) => e.x1 === start.x && e.y1 === start.y);
      expect(group).toHaveLength(4);
      for (const route of group) {
        const target = layout.nodesById.get(route.edge.to)!;
        expect(target.y < root.y).toBe(side === "top");
        expect(target.inSide).toBe(target.x < root.x ? "right" : "left");
        expect({ x: route.x2, y: route.y2 }).toEqual(graphPort(target, target.inSide));
      }
    }
  });

  it("keeps a large phone fan readable across the pane and still lets Fit frame the entire graph", () => {
    const graph = buildEnrichedGraph(fanOut(32), { agents: [], workspaces: [] });
    const layout = layoutDelegationGraph(graph, "tb", { compact: true, viewport: { w: 390, h: 690 } });
    expect(layout.width).toBeLessThanOrEqual(390);
    const fit = computeFitTransform(layout, 390, 746, { left: 0, right: 0, top: 0, bottom: 56 });
    expect(fit.scale).toBeLessThan(0.42);
    expect(fit.scale).toBeCloseTo(690 / layout.height);
    expect(fit.y + layout.height * fit.scale).toBeLessThanOrEqual(690);
  });

  it.each(["delegates", "depends_on"] as const)("extends real %s relations beyond the forward side", (kind) => {
    const dag = fanOut(8);
    dag.nodes.push(makeNode("review", { depth: 2 }));
    if (kind === "depends_on") dag.edges.push({ from: "root", to: "review", kind: "delegates" });
    dag.edges.push({ from: "w0", to: "review", kind });
    const graph = buildEnrichedGraph(dag, { agents: [], workspaces: [] });
    for (const compact of [false, true]) {
      const viewport = { w: compact ? 390 : 710, h: 900 };
      const layout = layoutDelegationGraph(graph, "tb", { compact, viewport, hideRedundantDelegations: true });
      const source = layout.nodesById.get("w0")!;
      const review = layout.nodesById.get("review")!;
      expect(layout.edges.filter((r) => r.spoke)).toHaveLength(8);
      expect(source.outSide).toBe("bottom");
      expect(review.layer).toBe(2);
      expect(review.y).toBeGreaterThan(Math.max(...layout.nodes.filter((n) => n.layer === 1).map((n) => n.y + n.h)));
      expect(review.x).toBe(source.x);
      expect(layout.edges.filter((r) => r.edge.to === "review").map((r) => r.edge.from)).toEqual(["w0"]);
    }
    expect(computeNodeLineage(graph, "review")?.upstreamIds).toEqual(new Set(["root", "w0"]));
  });

  it.each([false, true])("keeps branch bends aligned when a downstream bypass adds a lane (compact: %s)", (compact) => {
    const dag = fanOut(8);
    dag.nodes.push(makeNode("a", { depth: 2 }), makeNode("b", { depth: 2 }), makeNode("review", { depth: 3 }));
    dag.edges.push(
      { from: "w0", to: "a", kind: "delegates" },
      { from: "w1", to: "b", kind: "delegates" },
      { from: "a", to: "review", kind: "delegates" },
    );
    const layout = () =>
      layoutDelegationGraph(buildEnrichedGraph(dag, { agents: [], workspaces: [] }), "tb", {
        compact,
        viewport: { w: compact ? 390 : 700, h: 820 },
      });
    const before = layout();
    dag.edges.push({ from: "w0", to: "review", kind: "depends_on" });
    const after = layout();
    const dx = after.nodesById.get("root")!.x - before.nodesById.get("root")!.x;
    // The bypass also switches from centered tree bounds to a one-way downstream rank.
    const dy = after.nodesById.get("root")!.y - before.nodesById.get("root")!.y;
    expect(dx).toBeGreaterThan(0);
    expect(after.edges.find((e) => e.edge.kind === "depends_on")?.isSkipLayer).toBe(true);
    const points = (l: typeof before) =>
      l.edges
        .find((e) => e.spoke && e.edge.to === "w0")!
        .d.match(/-?[\d.]+/g)!
        .map(Number);
    expect(points(after)).toEqual(points(before).map((value, i) => value + (i % 2 === 0 ? dx : dy)));
  });

  it("keeps the layered layout for a wave with multiple parents", () => {
    const dag = fanOut(8);
    dag.nodes.push(makeNode("other", { kind: "agent", depth: 0, assignmentId: null }));
    dag.edges.push({ from: "other", to: "w0", kind: "delegates" });
    const graph = buildEnrichedGraph(dag, { agents: [], workspaces: [] });
    expect(layoutDelegationGraph(graph, "tb", { viewport: { w: 600, h: 900 } })).toEqual(
      layoutDelegationGraph(graph, "tb"),
    );
  });

  it("keeps separate reports for a worker with several assignments and a coordinator role", () => {
    const dag: GraphDag = {
      coordinationId: "coord",
      suiteName: "coding",
      orchestration: null,
      nodes: [
        makeNode("root", { kind: "agent", assignmentId: null, agentId: "worker", depth: 0 }),
        makeNode("first", { agentId: "worker" }),
        makeNode("second", { agentId: "worker" }),
        makeNode("pending", { agentId: "worker", latestReportSummary: "Summary only", latestReportStatus: "partial" }),
      ],
      edges: [],
      criticalPathIds: [],
      blockingNodeIds: [],
      acceptanceGates: [],
      summary: { total: 3, pending: 0, running: 1, blocked: 0, completed: 2, failed: 0, cancelled: 0, unknown: 0 },
    };
    const base: AgentReport = {
      id: "r1",
      agentId: "worker",
      assignmentId: "first",
      coordinationId: "coord",
      turnId: null,
      status: "done",
      summary: "**First**",
      findings: [],
      artifacts: [],
      nextAction: null,
      createdAt: 1,
    };
    const graph = buildEnrichedGraph(dag, {
      agents: [],
      workspaces: [],
      reports: [
        base,
        { ...base, id: "r2", assignmentId: "second", summary: "Second", createdAt: 2 },
        { ...base, id: "r3", assignmentId: null, summary: "Coordinator", createdAt: 3 },
        { ...base, id: "r4", assignmentId: null, coordinationId: "other", summary: "Unrelated", createdAt: 4 },
      ],
    });
    expect(graph.nodes.map((n) => n.insightText)).toEqual(["Coordinator", "First", "Second", "Summary only"]);
    expect(graph.nodesById.get("pending")?.latestReport).toBeNull();
  });

  it("synthesizes the root coordinator node and delegates edges when a Host DAG contains only assignment nodes", () => {
    const dag: GraphDag = {
      coordinationId: "cord-1",
      suiteName: "coding",
      orchestration: null,
      nodes: [
        makeNode("asgn-a", { state: "completed", latestReportStatus: "done", latestReportSummary: "Done A" }),
        makeNode("asgn-b", { state: "running", scope: "sibling-worktree", branch: "feat/b" }),
      ],
      edges: [{ from: "asgn-a", to: "asgn-b", kind: "depends_on" }],
      criticalPathIds: ["asgn-a", "asgn-b"],
      blockingNodeIds: [],
      acceptanceGates: [],
      summary: { total: 2, pending: 0, running: 1, blocked: 0, completed: 1, failed: 0, cancelled: 0, unknown: 0 },
    };

    const rootAgent: Agent = {
      id: "a-root",
      workspaceId: "w-1",
      parentId: null,
      forkOf: null,
      title: "Coordinator Root",
      executor: "codex",
      model: "gpt-5-codex",
      effort: "medium",
      permissionMode: "auto",
      state: "running",
      attention: null,
      unread: false,
      pinned: false,
      archived: false,
      createdAt: 1000,
      updatedAt: 2000,
      nativeRef: null,
    };

    const asgnA: Assignment = {
      id: "asgn-a",
      coordinationId: "cord-1",
      suiteName: "coding",
      suiteDigest: null,
      rootAgent: { hostId: "local", dataEpoch: "e1", agentId: "a-root", workspaceId: "w-1" },
      parentAssignmentId: null,
      fromAgent: { hostId: "local", dataEpoch: "e1", agentId: "a-root", workspaceId: "w-1" },
      toAgent: { hostId: "local", dataEpoch: "e1", agentId: "ag-asgn-a", workspaceId: "w-1" },
      targetHostId: "local",
      targetWorkspaceId: "w-1",
      scope: "same-workspace",
      depth: 1,
      title: "Task A",
      profile: "worker",
      executor: "codex",
      model: "gpt-5-codex",
      effort: "medium",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Build A",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      status: "completed",
      runId: null,
      latestReportId: null,
      hasExplicitReport: true,
      dispatchCommandId: null,
      reason: null,
      createdAt: 1000,
      updatedAt: 2000,
      completedAt: 2000,
    };
    const asgnB: Assignment = {
      ...asgnA,
      id: "asgn-b",
      toAgent: { hostId: "local", dataEpoch: "e1", agentId: "ag-asgn-b", workspaceId: "w-1" },
      scope: "sibling-worktree",
      dependsOn: ["asgn-a"],
      status: "running",
      completedAt: null,
      context: {
        objective: "Verify B",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
    };

    const graph = buildEnrichedGraph(dag, {
      agents: [rootAgent],
      assignments: [asgnA, asgnB],
      workspaces: [],
    });

    expect(graph.rootId).toBe("a-root");
    expect(graph.nodes.map((n) => n.id)).toEqual(["a-root", "asgn-a", "asgn-b"]);
    expect(graph.edges.some((e) => e.from === "a-root" && e.to === "asgn-a" && e.kind === "delegates")).toBe(true);
    expect(graph.edges.some((e) => e.from === "a-root" && e.to === "asgn-b" && e.kind === "delegates")).toBe(true);
    expect(
      graph.edges.some((e) => e.from === "asgn-a" && e.to === "asgn-b" && e.kind === "depends_on" && e.isCritical),
    ).toBe(true);
    expect(graph.counts.done).toBe(1);
    expect(graph.counts.running).toBe(1);

    // The live assignment can arrive before the report it points to.
    const old: AgentReport = {
      id: "r-old",
      assignmentId: asgnA.id,
      agentId: "ag-asgn-a",
      coordinationId: "cord-1",
      status: "failed",
      summary: "Previous attempt",
      findings: [],
      artifacts: [],
      nextAction: null,
      createdAt: 1,
      turnId: null,
    };
    const pending = buildEnrichedGraph(dag, {
      agents: [rootAgent],
      workspaces: [],
      assignments: [{ ...asgnA, latestReportId: "r-new" }],
      reports: [old],
    });
    expect(pending.nodesById.get(asgnA.id)?.latestReport).toBeNull();
    expect(pending.nodesById.get(asgnA.id)?.insightText).toBe("Done A");
  });

  it("highlights only consecutive critical-path pairs and avoids routing skip-layer edges straight across intermediate cards", () => {
    const dag: GraphDag = {
      coordinationId: "cord-wiki",
      suiteName: "coding",
      orchestration: null,
      nodes: [
        makeNode("root", {
          kind: "agent",
          assignmentId: null,
          agentId: "root",
          depth: 0,
          scope: null,
          profile: "coordinator",
        }),
        makeNode("cite", { state: "blocked", attention: "approval", depth: 1 }),
        makeNode("zh", { state: "completed", depth: 1 }),
        makeNode("scroll", { state: "running", depth: 1 }),
        makeNode("linux", { state: "pending_gate", depth: 2, scope: "cross-host", offline: true }),
      ],
      edges: [
        { from: "root", to: "cite", kind: "delegates" },
        { from: "root", to: "zh", kind: "delegates" },
        { from: "root", to: "scroll", kind: "delegates" },
        { from: "root", to: "linux", kind: "delegates" },
        { from: "zh", to: "scroll", kind: "depends_on" },
        { from: "scroll", to: "linux", kind: "depends_on" },
      ],
      criticalPathIds: ["root", "zh", "scroll", "linux"],
      blockingNodeIds: ["cite", "linux"],
      acceptanceGates: [],
      summary: { total: 4, pending: 1, running: 1, blocked: 1, completed: 1, failed: 0, cancelled: 0, unknown: 0 },
    };

    const graph = buildEnrichedGraph(dag, { agents: [], workspaces: [] });
    // Consecutive critical edges are critical; bypass root->scroll and root->linux are NOT critical!
    const rootToZh = graph.edges.find((e) => e.from === "root" && e.to === "zh");
    const rootToScroll = graph.edges.find((e) => e.from === "root" && e.to === "scroll");
    const zhToScroll = graph.edges.find((e) => e.from === "zh" && e.to === "scroll");
    expect(rootToZh?.isCritical).toBe(true);
    expect(zhToScroll?.isCritical).toBe(true);
    expect(rootToScroll?.isCritical).toBe(false);

    const lr = layoutDelegationGraph(graph, "lr");
    expect(lr.waves.length).toBe(4);
    expect(lr.nodesById.get("root")?.layer).toBe(0);
    expect(lr.nodesById.get("zh")?.layer).toBe(1);
    expect(lr.nodesById.get("scroll")?.layer).toBe(2);
    expect(lr.nodesById.get("linux")?.layer).toBe(3);

    // Skip-layer edges (root->scroll spans 2 layers, root->linux spans 3 layers) arc cleanly outside layer-1 cards
    const routedBypass = lr.edges.find((e) => e.edge.from === "root" && e.edge.to === "scroll");
    expect(routedBypass?.isSkipLayer).toBe(true);
    const layer1Cards = lr.nodes.filter((n) => n.layer === 1);
    const l1MinY = Math.min(...layer1Cards.map((c) => c.y));
    const l1MaxY = Math.max(...layer1Cards.map((c) => c.y + c.h));
    // Midpoint Y of skip-layer arc sits outside the layer-1 card band (or cleanly on its border)
    expect(routedBypass!.labelY < l1MinY || routedBypass!.labelY > l1MaxY).toBe(true);

    // TB orientation produces valid vertical ranks and non-overlapping coordinates
    const tb = layoutDelegationGraph(graph, "tb");
    expect(tb.nodesById.get("root")!.y).toBeLessThan(tb.nodesById.get("zh")!.y);
    expect(tb.nodesById.get("zh")!.y).toBeLessThan(tb.nodesById.get("scroll")!.y);
    expect(tb.nodesById.get("scroll")!.y).toBeLessThan(tb.nodesById.get("linux")!.y);

    // On phones the two sibling cards fit at reading size. Hidden delegation
    // arcs neither consume a lane nor change the underlying graph.
    const phone = layoutDelegationGraph(graph, "tb", { compact: true, hideRedundantDelegations: true });
    const fit = computeFitTransform(phone, 390, 740, { left: 0, right: 0, bottom: 168 });
    expect(fit.scale).toBeGreaterThanOrEqual(1);
    expect(phone.edges.map((e) => e.edge)).toEqual(
      graph.edges.filter((e) => (e.to !== "scroll" && e.to !== "linux") || e.kind === "depends_on"),
    );
    expect(phone.nodesById.get("cite")!.x + phone.cardW).toBeLessThan(phone.nodesById.get("zh")!.x);
    expect(graph.edges).toHaveLength(6);

    // Lineage tracing from `scroll` captures upstream (`zh`, `root`) and downstream (`linux`)
    const lineage = computeNodeLineage(graph, "scroll");
    expect(lineage?.upstreamIds.has("zh")).toBe(true);
    expect(lineage?.upstreamIds.has("root")).toBe(true);
    expect(lineage?.downstreamIds.has("linux")).toBe(true);
    expect(lineage?.nodeIds.has("cite")).toBe(false);

    // Hierarchical list order starts at root and lists children with guide metadata
    const list = buildHierarchicalListOrder(graph);
    expect(list[0]?.item.id).toBe("root");
    expect(list[0]?.visualDepth).toBe(0);
    expect(list.slice(1).every((row) => row.visualDepth >= 1)).toBe(true);
  });

  it("handles filters, cyclic edges safely, and computes bounded fit-to-view transforms", () => {
    const dag: GraphDag = {
      coordinationId: "cord-cycle",
      suiteName: null,
      orchestration: null,
      nodes: [
        makeNode("a", { state: "idle", latestReportStatus: "done", depth: 0 }),
        makeNode("b", { state: "failed", depth: 1 }),
      ],
      edges: [
        { from: "a", to: "b", kind: "depends_on" },
        { from: "b", to: "a", kind: "depends_on" },
      ],
      criticalPathIds: [],
      blockingNodeIds: ["b"],
      acceptanceGates: [],
      summary: { total: 2, pending: 0, running: 0, blocked: 0, completed: 1, failed: 1, cancelled: 0, unknown: 0 },
    };

    const graph = buildEnrichedGraph(dag, { agents: [], workspaces: [] });
    expect(matchesGraphFilter(graph.nodesById.get("a")!, "done")).toBe(true);
    expect(matchesGraphFilter(graph.nodesById.get("b")!, "blocked")).toBe(true);

    const layout = layoutDelegationGraph(graph, "lr");
    expect(layout.nodes).toHaveLength(2);

    const fit = computeFitTransform(layout, 600, 480, { left: 24, right: 24, top: 24, bottom: 80 });
    expect(fit.scale).toBeGreaterThanOrEqual(0.45);
    expect(fit.scale).toBeLessThanOrEqual(1.05);
  });
});
