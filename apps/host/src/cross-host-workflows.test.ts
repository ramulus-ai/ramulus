// Real two-Host HTTP/SSE end-to-end tests for Phase 5 Cross-Host Workflows:
// - Real non-null capacity limits + ranked scheduling recommendations filtered by allowedPeerHostIds
// - CompositeProject aggregation (including empty projects) + GitHub link suggestions
// - Cross-Host remote `createWorktree` delegation (with repo-family derived-worktree auth + negative boundary)
// - Host-to-Host reverse sync (`AgentReport` mirroring + remote permission/attention propagation)
// - Cross-Host `assignment.cancel` (remote `agent.stop`), `assignment.retry`, and live `assignment.reconcile`
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import {
  buildCompositeProjects,
  createHostClient,
  defaultRouteFetch,
  encodeHostInvitation,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
  suggestCompositeProjectLinks,
} from "@ramulus/client";
import { AgentReport, Assignment, type CommandInput } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost, type HostInstance } from "./host.ts";
import { createApp } from "./server.ts";
import { type ControlledAdapter, createControlledAdapter } from "./testing/controlled-adapter.ts";

interface HostHarness {
  dir: string;
  host: HostInstance;
  origin: string;
  server: Server;
  adapter: ControlledAdapter;
  client: ReturnType<typeof createHostClient>;
  repoDir: string;
  projectId: string;
  workspaceId: string;
  close(): Promise<void>;
}

const activeHarnesses: HostHarness[] = [];

function initGitRepo(dir: string, remoteUrl?: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# repo\n");
  mkdirSync(join(dir, "web"));
  writeFileSync(join(dir, "web/package.json"), JSON.stringify({ name: "@example/web" }));
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
  if (remoteUrl) {
    execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  }
}

async function startRealHost(name: string, remoteUrl?: string): Promise<HostHarness> {
  const dir = mkdtempSync(join(tmpdir(), `ramulus-p5-${name.toLowerCase()}-`));
  const home = join(dir, "home");
  const dataDir = join(home, "host");
  const personalDir = join(dir, "personal");
  const repoDir = join(dir, "repo");
  initGitRepo(repoDir, remoteUrl);

  const adapter = createControlledAdapter("fake");
  const host = createHost(
    {
      home,
      dataDir,
      personalDir,
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: name,
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }],
      env: { ...process.env, RAMULUS_VAULT_FILE_ONLY: "1" },
    },
  );
  await host.executors.refresh();

  const app = createApp(host);
  const server = await new Promise<Server>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(s as Server));
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  host.setBoundPort(port);
  const origin = `http://127.0.0.1:${port}`;
  const client = createHostClient({ baseUrl: origin, token: host.token });

  const addRes = await client.command("workspace.add", {
    path: repoDir,
    projectId: null,
    name: "app-repo",
  });
  if (addRes.status !== "accepted" || !addRes.result?.workspaceId || !addRes.result?.projectId) {
    throw new Error(`Failed to add workspace on ${name}: ${addRes.error?.message}`);
  }

  const h: HostHarness = {
    dir,
    host,
    origin,
    server,
    adapter,
    client,
    repoDir,
    projectId: addRes.result.projectId,
    workspaceId: addRes.result.workspaceId,
    async close() {
      await host.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  activeHarnesses.push(h);
  return h;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop();
    if (h) await h.close().catch(() => {});
  }
});

describe("Phase 5 Cross-Host CompositeProject & Full Cross-Host Scheduling E2E", () => {
  it("leaves late remote completion for reconciliation after shutdown", async () => {
    const { host, workspaceId } = await startRealHost("Coordinator");
    const root = { hostId: host.hostId, dataEpoch: "local", agentId: "operator", workspaceId };
    const peer = { hostId: "peer", dataEpoch: "remote", agentId: "worker", workspaceId: "worktree" };
    const assignment = Assignment.parse({
      id: "assignment",
      coordinationId: "coordination",
      rootAgent: root,
      parentAssignmentId: null,
      fromAgent: root,
      toAgent: peer,
      targetHostId: peer.hostId,
      targetWorkspaceId: peer.workspaceId,
      scope: "cross-host",
      depth: 1,
      title: "Check the Worktree",
      executor: "fake",
      model: null,
      effort: null,
      context: { objective: "Run tests" },
      status: "running",
      runId: null,
      latestReportId: null,
      dispatchCommandId: "dispatch",
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    });
    host.repo.write(() => {
      host.repo.savePeerHost({
        hostId: peer.hostId,
        dataEpoch: peer.dataEpoch,
        alias: "Worker",
        name: "Worker",
        paired: true,
        enabled: true,
        connection: "live",
        activeRoute: null,
        paths: ["lan"],
        capabilities: ["read", "dispatch"],
        scope: "all_workspaces",
        allowedWorkspaceIds: [],
        expiresAt: Date.now() + 60_000,
        capacity: null,
        error: null,
      });
      host.repo.saveAssignment(assignment);
    });
    const report = AgentReport.parse({
      id: "late",
      coordinationId: assignment.coordinationId,
      assignmentId: assignment.id,
      agentId: peer.agentId,
      turnId: null,
      status: "done",
      summary: "Tests passed",
      createdAt: 2,
    });
    const fetchReports = vi.spyOn(host.peers, "fetchRemoteAgentReports").mockResolvedValue([report]);
    host.orchestration.onRemoteAgentState(peer.hostId, peer.agentId, "idle", null);
    expect(fetchReports).toHaveBeenCalledTimes(1);
    // Close between receiving the idle event and applying its asynchronous report.
    host.orchestration.close();
    host.orchestration.onRemoteAgentState(peer.hostId, peer.agentId, "idle", null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(host.repo.assignment(assignment.id)).toMatchObject({ status: "running", latestReportId: null });
    expect(fetchReports).toHaveBeenCalledTimes(1);
  });

  it("checks the live destination dispatch grant on each delegated plugin request", async () => {
    const source = await startRealHost("Source");
    const destination = await startRealHost("Destination");
    const { host, origin, workspaceId } = destination;
    const otherRoot = join(destination.dir, "other");
    initGitRepo(otherRoot);
    const other = (
      await destination.client.command("workspace.add", {
        path: otherRoot,
        projectId: null,
        name: "other",
      })
    ).result!.workspaceId!;
    const invite = await destination.client.deviceAccess!.invite({
      lanOrigin: origin,
      capabilities: ["read", "operate", "dispatch"],
      scope: "selected_workspaces",
      workspaceIds: [workspaceId, other],
      agentDispatchWorkspaceIds: [workspaceId],
    });
    const reviewed = await inspectHostInvitation(invite, defaultRouteFetch);
    const input = await prepareDeviceRedemption(reviewed, "Source device");
    const binding = await redeemHostInvitation(invite, input, defaultRouteFetch, undefined, "Destination");
    await source.client.hostConnections!.update((current) => ({ ...current, hosts: [{ binding, enabled: true }] }));
    const { grant } = binding;
    const remote = source.host.peers.clientForPeer(host.hostId)!;
    const { receipt } = await source.host.peers.dispatchRemoteAgent(host.hostId, "delegated-worker", {
      workspaceId,
      executor: "fake",
      permissionMode: "ask",
      coordinationId: "remote-coordination",
      assignmentId: "remote-assignment",
      model: null,
      effort: null,
      parentId: null,
      text: "Review this workspace",
      mentions: [],
    });
    expect(receipt.status, receipt.error?.message).toBe("accepted");
    const agentId = receipt.result!.agentId!;
    // A dispatch receipt can precede account admission. Surface a rejection before waiting for a send.
    await expect
      .poll(
        () => {
          const turn = host.repo.latestTurn(agentId);
          if (turn?.status === "failed") return turn.message ?? "failed";
          return destination.adapter.sessions[0]?.sent.length;
        },
        { timeout: 8000 },
      )
      .toBe(1);
    const agent = createHostClient({
      baseUrl: origin,
      agentToken: host.agentAccess.issueSessionToken(agentId),
      retryDelaysMs: [],
    });
    const plugins = agent.plugins!;
    const available = async () => {
      expect(await plugins.list(workspaceId)).toMatchObject({
        canManage: false,
        items: [{ installationId: "builtin-changes-ranking", actions: ["open"] }],
      });
    };
    await available();
    // An old preview Host recorded the grant but not the admission path.
    // Keeping operate enabled must not implicitly authorize such a turn.
    const record = host.repo.plugins.record(workspaceId, "agentSource", agentId)!;
    expect(record.data).toMatchObject({ authority: grant.id, deviceInput: "dispatch" });
    const turn = host.repo.latestTurn(agentId)!.id;
    host.repo.write(() => host.repo.plugins.saveRecord({ ...record, data: { authority: grant.id, turn } }));
    await expect(plugins.list(workspaceId)).rejects.toThrow();
    host.repo.write(() => host.repo.plugins.saveRecord(record));
    await available();
    await expect(plugins.list(other)).rejects.toThrow();
    expect((await agent.command("plugin.draft.create", { workspaceId, title: "Private" })).error?.code).toBe(
      "permission_denied",
    );
    const invoke = {
      workspaceId,
      installationId: "builtin-changes-ranking",
      actionId: "open",
      generation: 1,
      input: {},
      resourceRefs: [],
    };
    const opened = await agent.command("plugin.invoke", invoke);
    const runId = opened.result!.runId!;
    await expect.poll(async () => (await plugins.run(workspaceId, runId)).status, { timeout: 8000 }).toBe("succeeded");
    await expect(remote.plugins!.run(workspaceId, runId)).rejects.toThrow();
    const stream = plugins.events(workspaceId, (await plugins.list(workspaceId)).seq, AbortSignal.timeout(8000));
    await stream.next();
    const closing = stream.next();
    // General device operation survives this change, but the assignment no longer has its destination.
    expect(
      host.devices.updateGrant(grant.id, {
        capabilities: ["read", "operate", "dispatch"],
        agentDispatchWorkspaceIds: [other],
      }),
    ).toBeTruthy();
    expect((await closing).done).toBe(true);
    expect(host.pluginService.activeResources()).toMatchObject({ views: 0, jobs: 0, sourceWatches: 0 });
    await expect(plugins.list(workspaceId)).rejects.toThrow();
    expect(await agent.getReceipt!(opened.commandId)).toBeNull();
    expect((await agent.command("plugin.invoke", invoke)).error?.code).toBe("permission_denied");
    expect((await remote.plugins!.list(workspaceId)).canManage).toBe(false);
    expect(host.devices.updateGrant(grant.id, { capabilities: ["read", "operate"] })).toBeTruthy();
    await expect(plugins.list(workspaceId)).rejects.toThrow();
    // A dispatch grant on its own may use the same read-only builtin, never an old lease.
    expect(
      host.devices.updateGrant(grant.id, {
        capabilities: ["read", "dispatch"],
        agentDispatchWorkspaceIds: [workspaceId],
      }),
    ).toBeTruthy();
    await available();
    await expect(plugins.run(workspaceId, runId)).rejects.toThrow();
    expect(host.devices.updateGrant(grant.id, { capabilities: ["read", "operate", "dispatch"] })).toBeTruthy();
    expect(
      (await remote.command("agent.send", { agentId, text: "Narrow further", mentions: [], mode: "steer" })).status,
    ).toBe("accepted");
    await available();
    // The same grant steered an active assignment. It must still satisfy both permissions.
    expect(host.devices.updateGrant(grant.id, { capabilities: ["read", "dispatch"] })).toBeTruthy();
    await expect(plugins.list(workspaceId)).rejects.toThrow();
    expect(host.devices.updateGrant(grant.id, { capabilities: ["read", "operate"] })).toBeTruthy();
    await expect(plugins.list(workspaceId)).rejects.toThrow();
    expect(host.devices.revoke(grant.id)).toBe(true);
    await expect(remote.plugins!.list(workspaceId)).rejects.toThrow();
    expect((await destination.client.plugins!.list(workspaceId)).canManage).toBe(true);
  }, 30000);

  it("supports capacity limits, ranked recommendations, CompositeProject link suggestions, remote worktree delegation, report/attention reverse sync, cancel, retry, and live reconcile", async () => {
    const hostA = await startRealHost("Mac-Alpha", "https://github.com/acme/ramulus-app.git");
    const hostB = await startRealHost("Linux-Beta", "https://github.com/acme/ramulus-app.git");

    // 1. Real non-null capacity limits on both Hosts
    const capA = await hostA.client.capacity!();
    expect(capA.slots.hostLimit).not.toBeNull();
    expect(capA.slots.hostLimit!).toBeGreaterThanOrEqual(4);
    expect(capA.slots.queueLimit).not.toBeNull();
    expect(capA.executors.find((e) => e.id === "fake")?.limit).not.toBeNull();

    // 2. CompositeProject link suggestions & empty-project hostIds
    const emptyProjRes = await hostA.client.command("project.create", { name: "Empty Cross Project" });
    expect(emptyProjRes.status).toBe("accepted");
    const emptyProjId = emptyProjRes.result!.projectId!;
    const projA = hostA.host.repo.project(hostA.projectId)!;
    const projB = hostB.host.repo.project(hostB.projectId)!;
    const wsA = hostA.host.repo.workspace(hostA.workspaceId)!;
    const wsB = hostB.host.repo.workspace(hostB.workspaceId)!;

    const suggestions = suggestCompositeProjectLinks(
      [projA, { ...projB, id: `b~${projB.id}` }],
      [wsA, { ...wsB, id: `b~${wsB.id}`, projectId: `b~${projB.id}` }],
      (pid) =>
        pid.startsWith("b~")
          ? ({ key: "b", name: "Linux-Beta", local: false, enabled: true, connection: "live" } as never)
          : ({ key: "local", name: "Mac-Alpha", local: true, enabled: true, connection: "live" } as never),
    );
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.groupKey).toBe("github:acme/ramulus-app");

    const composites = buildCompositeProjects(
      [
        hostA.host.repo.project(emptyProjId)!,
        { ...projA, groupKey: "github:acme/ramulus-app" },
        { ...projB, id: `b~${projB.id}`, groupKey: "github:acme/ramulus-app" },
      ],
      [wsA, { ...wsB, id: `b~${wsB.id}`, projectId: `b~${projB.id}` }],
      undefined,
      (pid) =>
        pid.startsWith("b~") ? { hostId: hostB.host.hostId, key: "b" } : { hostId: hostA.host.hostId, key: "local" },
    );
    const emptyComp = composites.find((c) => c.projectIds.includes(emptyProjId));
    expect(emptyComp?.hostIds).toContain(hostA.host.hostId);
    const linkedComp = composites.find((c) => c.groupKey === "github:acme/ramulus-app");
    expect(linkedComp?.hostIds).toEqual(expect.arrayContaining([hostA.host.hostId, hostB.host.hostId]));

    // 3. Pair Host B as a live Peer of Host A (with Host B's workspace authorized for dispatch + worktrees)
    const invite = hostB.host.devices.issue({
      capabilities: ["read", "operate", "dispatch"],
      scope: "selected_workspaces",
      workspaceIds: [hostB.workspaceId],
      agentDispatchWorkspaceIds: [hostB.workspaceId],
    });
    expect(invite).not.toBeNull();
    const peerSummary = await hostA.host.peers.addPeer({
      invitation: encodeHostInvitation({
        ...invite!,
        routes: [{ kind: "lan", origin: hostB.origin }],
      }),
      alias: "Linux-Beta",
    });
    expect(peerSummary.hostId).toBe(hostB.host.hostId);
    await expect
      .poll(() => hostA.host.peers.list().find((p) => p.hostId === hostB.host.hostId)?.connection, { timeout: 15_000 })
      .toBe("live");
    await expect
      .poll(() => Boolean(hostA.host.peers.list().find((p) => p.hostId === hostB.host.hostId)?.capacity), {
        timeout: 15_000,
      })
      .toBe(true);

    // Ranked `POST /api/scheduling/recommend` includes both Hosts and respects `allowedPeerHostIds`
    const recAll = await hostA.client.schedulingRecommend!({
      executor: "fake",
      preferredHostId: hostB.host.hostId,
      allowedPeerHostIds: [hostB.host.hostId],
    });
    expect(recAll.hostId).toBe(hostB.host.hostId);
    expect(recAll.candidates?.length).toBe(2);

    const recLocalOnly = await hostA.client.schedulingRecommend!({
      executor: "fake",
      preferredHostId: hostB.host.hostId,
      allowedPeerHostIds: [],
    });
    expect(recLocalOnly.hostId).toBe(hostA.host.hostId);
    expect(recLocalOnly.candidates?.length).toBe(1);

    // 4. Create coordinator on Host A allowed to dispatch to Host B
    const rootRes = await hostA.client.command("agent.create", {
      workspaceId: hostA.workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate cross-host remote worktree task",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
      allowedPeerHostIds: [hostB.host.hostId],
    });
    expect(rootRes.status, rootRes.error?.message).toBe("accepted");
    const rootAgentId = rootRes.result!.agentId!;
    const rootSession = await hostA.adapter.waitForSend(1);
    rootSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => hostA.host.repo.agent(rootAgentId)?.state).toBe("idle");

    // 5. Cross-Host `agent.delegate` with remote `createWorktree`!
    const delegation = {
      fromAgentId: rootAgentId,
      targetHostId: hostB.host.hostId,
      targetWorkspaceId: hostB.workspaceId,
      createWorktree: {
        sourceWorkspaceId: hostB.workspaceId,
        branch: "feat/remote-wt-p5",
        sparsePackages: ["@example/web"],
        createBranch: true,
        baseRef: "main",
        carryChanges: "none",
        includeUntracked: true,
        runBootstrap: false,
      },
      title: "Build on Linux-Beta worktree",
      profile: "builder",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Implement feature in remote worktree",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    } satisfies CommandInput<"agent.delegate">;
    const delRes = await hostA.client.command("agent.delegate", delegation);
    expect(delRes.status, delRes.error?.message).toBe("accepted");
    const asgnId = delRes.result!.assignmentId!;
    const remoteAgentId = delRes.result!.agentId!;
    const remoteWtWsId = delRes.result!.workspaceId!;
    expect(remoteWtWsId).not.toBe(hostB.workspaceId);
    expect(hostB.host.repo.workspace(remoteWtWsId)?.branch).toBe("feat/remote-wt-p5");
    expect(hostB.host.repo.agent(remoteAgentId)?.workspaceId).toBe(remoteWtWsId);
    expect(await hostB.client.workspaceSparseCheckout!(remoteWtWsId)).toMatchObject({ mode: "sparse", paths: ["web"] });

    // 6. Remote attention & AgentReport reverse sync back to Host A!
    const remoteSession1 = await hostB.adapter.waitForSend(1);
    remoteSession1.emit({
      type: "permission.requested",
      requestId: "perm-remote-1",
      toolCallId: null,
      title: "Run cargo test",
      detail: "cargo test --workspace",
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    await expect.poll(() => hostA.host.repo.assignment(asgnId)?.status).toBe("blocked");
    expect(hostA.host.repo.assignment(asgnId)?.blockerDetail?.kind).toBe("approval");

    await hostB.client.command("agent.answer", {
      agentId: remoteAgentId,
      requestId: "perm-remote-1",
      answer: { kind: "permission", optionId: "allow" },
    });
    const repRes = await hostB.client.command("agent.report", {
      agentId: remoteAgentId,
      assignmentId: asgnId,
      status: "done",
      summary: "Remote Linux-Beta feature built & tested",
      findings: [],
      artifacts: [],
      nextAction: null,
    });
    expect(repRes.status, repRes.error?.message).toBe("accepted");
    remoteSession1.emit({ type: "turn.done", status: "completed", message: null });

    await expect.poll(() => hostA.host.repo.assignment(asgnId)?.hasExplicitReport).toBe(true);
    expect(hostA.host.repo.assignment(asgnId)?.status).toBe("completed");
    const mirroredCard = hostA.host.repo
      .items(rootAgentId)
      .find((it) => it.kind === "agent_report" && it.assignmentId === asgnId);
    expect(mirroredCard?.kind === "agent_report" && mirroredCard.summary).toContain("Linux-Beta");

    // 7. Cross-Host `assignment.cancel` stops remote Agent, `assignment.retry` relaunches on Host B, and `assignment.reconcile` converges!
    const delRes2 = await hostA.client.command("agent.delegate", {
      fromAgentId: rootAgentId,
      targetHostId: hostB.host.hostId,
      targetWorkspaceId: hostB.workspaceId,
      title: "Second remote task",
      profile: "builder",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Test cancel & retry",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(delRes2.status, delRes2.error?.message).toBe("accepted");
    const asgn2Id = delRes2.result!.assignmentId!;
    const remoteAgent2Id = delRes2.result!.agentId!;
    const remoteSession2 = await hostB.adapter.waitForSend(2);

    const cancelRes = await hostA.client.command("assignment.cancel", {
      assignmentId: asgn2Id,
      cascade: false,
    });
    expect(cancelRes.status, cancelRes.error?.message).toBe("accepted");
    expect(hostA.host.repo.assignment(asgn2Id)?.status).toBe("cancelled");
    expect(hostA.host.repo.assignment(asgn2Id)?.remoteCancelPending).toBe(false);
    remoteSession2.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });

    // Retry cross-Host assignment in place!
    const retryRes = await hostA.client.command("assignment.retry", { assignmentId: asgn2Id });
    expect(retryRes.status, retryRes.error?.message).toBe("accepted");
    const remoteAgent3Id = retryRes.result!.agentId!;
    expect(remoteAgent3Id).not.toBe(remoteAgent2Id);
    const remoteSession3 = await hostB.adapter.waitForSend(3);
    remoteSession3.emit({ type: "turn.done", status: "completed", message: null });

    // Live `assignment.reconcile` converges status even when `toAgent` is already linked
    const recRes = await hostA.client.command("assignment.reconcile", { assignmentId: asgn2Id });
    expect(recRes.status, recRes.error?.message).toBe("accepted");
    expect(recRes.result?.status).toBe("completed");

    // 8. Negative boundary: creating a remote worktree on an UNAUTHORIZED repo on Host B is rejected with `peer_worktree_dispatch_forbidden`!
    const secretRepoDir = join(hostB.dir, "secret-repo");
    initGitRepo(secretRepoDir);
    const secretAdd = await hostB.client.command("workspace.add", {
      path: secretRepoDir,
      projectId: null,
      name: "secret-repo",
    });
    expect(secretAdd.status).toBe("accepted");
    const secretWsId = secretAdd.result!.workspaceId!;

    const badRemoteWt = await hostA.client.command("agent.delegate", {
      fromAgentId: rootAgentId,
      targetHostId: hostB.host.hostId,
      targetWorkspaceId: secretWsId,
      createWorktree: {
        sourceWorkspaceId: secretWsId,
        branch: "feat/unauthorized",
        createBranch: true,
        baseRef: "main",
        carryChanges: "none",
        includeUntracked: true,
        runBootstrap: false,
      },
      title: "Unauthorized remote worktree",
      profile: "builder",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Should be denied",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(badRemoteWt.status).toBe("rejected");
    expect(badRemoteWt.error?.code).toBe("peer_worktree_dispatch_forbidden");

    // Drop only the response after the real peer has committed its Worktree and receipt.
    const create = hostA.host.peers.createRemoteWorktree.bind(hostA.host.peers);
    const checkout = vi.spyOn(hostA.host.peers, "createRemoteWorktree").mockImplementationOnce(async (...args) => {
      const response = await create(...args);
      if (response.receipt.status !== "accepted") return response;
      throw new Error("Lost checkout response");
    });
    const send = hostA.host.peers.dispatchRemoteAgent.bind(hostA.host.peers);
    const dispatch = vi.spyOn(hostA.host.peers, "dispatchRemoteAgent");
    const lost = await hostA.client.command("agent.delegate", {
      ...delegation,
      createWorktree: { ...delegation.createWorktree, branch: "feat/lost-reply" },
    });
    expect(lost.error?.code, lost.error?.message).toBe("outcome_unknown");
    const assignmentId = lost.result!.assignmentId!;
    const assignment = hostA.host.repo.assignment(assignmentId)!;
    const created = hostB.host.repo.receipt(`${assignment.dispatchCommandId}-wt`)!.result!.workspaceId!;
    expect(hostB.host.repo.workspace(created)?.branch).toBe("feat/lost-reply");
    vi.spyOn(hostA.host.peers, "reconcileRemoteAssignment").mockResolvedValueOnce(null);
    const missing = await hostA.client.command("assignment.reconcile", { assignmentId });
    expect(missing.result?.status).toBe("unknown");
    expect((await hostA.client.command("assignment.retry", { assignmentId })).error?.code).toBe("outcome_unknown");
    const recovery = await hostA.client.command("assignment.reconcile", { assignmentId });
    expect(recovery.result, recovery.error?.message).toMatchObject({ status: "failed", workspaceId: created });
    expect(hostA.host.repo.assignment(assignmentId)).toMatchObject({
      remoteCreateWorktree: null,
      targetWorkspaceId: created,
      toAgent: null,
    });
    expect(dispatch).not.toHaveBeenCalled();

    // Lose the separate Agent response too. Only its own receipt can resolve this stage.
    dispatch.mockImplementationOnce(async (...args) => {
      const response = await send(...args);
      if (response.receipt.status !== "accepted") return response;
      throw new Error("Lost Agent response");
    });
    const resumed = await hostA.client.command("assignment.retry", { assignmentId });
    expect(resumed.error?.code, resumed.error?.message).toBe("outcome_unknown");
    expect((await hostA.client.command("assignment.retry", { assignmentId })).error?.code).toBe("outcome_unknown");
    const linked = await hostA.client.command("assignment.reconcile", { assignmentId });
    expect(linked.result, linked.error?.message).toMatchObject({ status: "running", workspaceId: created });
    expect(hostB.host.repo.agent(linked.result!.agentId!)?.workspaceId).toBe(created);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    (await hostB.adapter.waitForSend(4)).emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => hostA.host.repo.assignment(assignmentId)?.status).toBe("completed");
    expect(hostA.host.repo.assignment(assignmentId)?.targetWorkspaceId).toBe(created);
  }, 120_000);
});
