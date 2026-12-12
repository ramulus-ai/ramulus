import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import { type Assignment, Snapshot } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { createHost, type HostInstance } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Host blockerDetail sanitization and SQLite self-healing", () => {
  it("clamps a 195-char permission_request title on inspectBlockerDetail and heals pre-existing dirty SQLite rows on snapshot", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-blocker-resilience-"));
    const dataDir = join(root, "data");
    const home = join(root, "home");
    const wsDir = join(root, "ws");
    mkdirSync(wsDir, { recursive: true });

    const adapter = createControlledAdapter();
    const host: HostInstance = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "resilience-host",
        dataDir,
        home,
        personalDir: join(home, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false },
    );
    await host.executors.refresh();
    const app = createApp(host);
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: host.token,
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
      },
    });
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const added = await client.command("workspace.add", { projectId: null, path: wsDir, name: "ws" });
    const wsId = added.result!.workspaceId!;
    const created = await client.command("agent.create", {
      workspaceId: wsId,
      executor: adapter.id,
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check workspace",
      mentions: [],
    });
    const agentId = created.result!.agentId!;

    // 1. Simulate a pre-existing dirty SQLite row written by an older Host version with a 195-char blockerDetail.tool
    const longTitle195 =
      `Bash: ${"pnpm --filter @ramulus/host test --run src/worktree-orchestration.test.ts && ".repeat(3)}`.slice(
        0,
        195,
      );
    expect(longTitle195.length).toBe(195);
    const hostInfo = host.snapshot().host;
    const dirtyAssignment: Assignment = {
      id: "asgn-dirty-195",
      coordinationId: "coord-1",
      suiteName: null,
      suiteDigest: null,
      rootAgent: { hostId: hostInfo.id, dataEpoch: hostInfo.dataEpoch ?? "ep-1", agentId, workspaceId: wsId },
      parentAssignmentId: null,
      fromAgent: { hostId: hostInfo.id, dataEpoch: hostInfo.dataEpoch ?? "ep-1", agentId, workspaceId: wsId },
      toAgent: { hostId: hostInfo.id, dataEpoch: hostInfo.dataEpoch ?? "ep-1", agentId, workspaceId: wsId },
      targetHostId: hostInfo.id,
      targetWorkspaceId: wsId,
      scope: "same-workspace",
      depth: 1,
      title: "Run tests",
      profile: null,
      executor: adapter.id,
      model: null,
      effort: null,
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Verify tests",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      status: "blocked",
      runId: null,
      latestReportId: null,
      hasExplicitReport: false,
      dispatchCommandId: null,
      reason: "Awaiting permission approval",
      blockerDetail: {
        kind: "approval",
        requestId: "req-dirty-195",
        summary: longTitle195,
        tool: longTitle195,
        command: longTitle195,
        options: [`Allow ${"z".repeat(250)}`],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
    };

    // Bypass saveAssignment and insert raw unclipped JSON directly into SQLite (exact legacy DB state)
    host.repo.db
      .stmt<[string, string, number, string]>(
        "INSERT INTO assignments (id, coordination_id, created_at, data) VALUES (?, ?, ?, ?)",
      )
      .run(
        dirtyAssignment.id,
        dirtyAssignment.coordinationId,
        dirtyAssignment.createdAt,
        JSON.stringify(dirtyAssignment),
      );

    // Reading via repo, host.snapshot(), and real HTTP HostClient.snapshot() MUST self-heal cleanly!
    const healed = host.repo.assignment("asgn-dirty-195");
    expect(healed?.blockerDetail?.tool?.length).toBeLessThanOrEqual(160);
    expect(healed?.blockerDetail?.options?.[0]?.length).toBeLessThanOrEqual(200);

    const rawSnap = host.snapshot();
    expect(() => Snapshot.parse(rawSnap)).not.toThrow();

    const decodeIssues: unknown[] = [];
    const clientSnap = await client.snapshot(undefined, {
      onDecodeIssues: (issues) => decodeIssues.push(...issues),
    });
    expect(decodeIssues).toHaveLength(0);
    const syncedAsgn = clientSnap.assignments?.find((a) => a.id === "asgn-dirty-195");
    expect(syncedAsgn?.blockerDetail?.tool?.length).toBeLessThanOrEqual(160);
    expect(syncedAsgn?.blockerDetail?.tool?.endsWith("…")).toBe(true);

    // 2. Also verify saveAssignment itself normalizes before persisting and emitting
    host.repo.write(() => {
      host.repo.saveAssignment({
        ...dirtyAssignment,
        id: "asgn-save-195",
        blockerDetail: {
          kind: "approval",
          requestId: "req-save-195",
          summary: longTitle195,
          tool: longTitle195,
          command: longTitle195,
          options: [`Allow ${"y".repeat(250)}`],
        },
      });
    });
    const storedRow = host.repo.db
      .stmt<[string], { data: string }>("SELECT data FROM assignments WHERE id = ?")
      .get("asgn-save-195");
    const parsedStored = JSON.parse(storedRow!.data) as Assignment;
    expect(parsedStored.blockerDetail?.tool?.length).toBeLessThanOrEqual(160);
    expect(parsedStored.blockerDetail?.options?.[0]?.length).toBeLessThanOrEqual(200);

    // 3. Verify live inspectBlockerDetail on a pending 195-char permission_request item clamps tool and options
    const liveAgent = host.repo.agent(agentId)!;
    const turnId = "turn-live-perm";
    host.repo.write(() => {
      host.repo.saveTurn({
        id: turnId,
        agentId,
        index: 1,
        status: "running",
        startedAt: Date.now(),
        endedAt: null,
        message: null,
      });
      host.repo.saveItem({
        id: "item-perm-195",
        agentId,
        turnId,
        order: 1,
        createdAt: Date.now(),
        kind: "permission_request",
        requestId: "req-live-195",
        toolCallId: null,
        title: longTitle195,
        detail: longTitle195,
        options: [{ id: "allow", label: `Allow once ${"x".repeat(250)}`, kind: "allow_once" }],
        status: "pending",
        decision: null,
        decidedAt: null,
      });
    });
    const inspected = host.orchestration.inspectBlockerDetail(liveAgent, null);
    expect(inspected).not.toBeNull();
    expect(inspected?.kind).toBe("approval");
    expect(inspected?.tool?.length).toBeLessThanOrEqual(160);
    expect(inspected?.tool?.endsWith("…")).toBe(true);
    expect(inspected?.options?.[0]?.length).toBeLessThanOrEqual(200);
  });
});
