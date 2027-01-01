import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHostClient,
  createHostDirectoryStore,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "@ramulus/client";
import type { Receipt } from "@ramulus/core";
import { afterEach, expect, it } from "vitest";
import { createHost, type HostOptions } from "../../host.ts";
import { createApp } from "../../server.ts";
import { type ControlledSession, createControlledAdapter } from "../../testing/controlled-adapter.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const route = { kind: "lan", origin: "https://companion-b.test" } as const;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function newHome() {
  const root = mkdtempSync(join(tmpdir(), "companion-peer-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function boot(home = newHome(), peerRouteFetch?: HostOptions["peerRouteFetch"]) {
  const adapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      companionsDir: join(home, "companions"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Test",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      routes: [route],
      nativeSyncHome: home,
      env: { RAMULUS_VAULT_FILE_ONLY: "1", HOME: home },
      ...(peerRouteFetch ? { peerRouteFetch } : {}),
    },
  );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await host.remoteAccess.getStatus().catch(() => {});
    await host.close();
  };
  cleanup.push(close);
  await host.executors.refresh();
  const app = createApp(host);
  const agent = createApp(host, { agentSocket: true });
  const baseUrl = "http://127.0.0.1";
  const client = createHostClient({
    baseUrl,
    token: host.token,
    fetch: async (input, init) => app.fetch(new Request(input, init)),
  });
  const asAgent = (token: string) =>
    createHostClient({
      baseUrl,
      agentToken: token,
      fetch: async (input, init) => agent.fetch(new Request(input, init)),
    });
  const asTurn = (s: ControlledSession) => asAgent(s.options.env!.RAMULUS_AGENT_TOKEN!);
  const companionId = host.snapshot().primaryCompanionId!;
  const ref = { companionId, hostId: host.hostId, dataEpoch: host.identity.identity.dataEpoch };
  const wakes = () => host.repo.companionTurns(companionId).filter((t) => t.sourceKind === "internal_wake");
  return { home, host, adapter, app, client, asAgent, asTurn, ref, companionId, close, wakes };
}
type Harness = Awaited<ReturnType<typeof boot>>;

function accepted(r: Receipt) {
  expect(r.status, r.error?.message).toBe("accepted");
  return r.result!;
}

async function pair(a: Harness, b: Harness, workspaceId?: string) {
  const invite = b.host.devices.issue(
    workspaceId
      ? {
          scope: "selected_workspaces",
          capabilities: ["read", "operate", "dispatch"],
          workspaceIds: [workspaceId],
          agentDispatchWorkspaceIds: [workspaceId],
        }
      : { scope: "all_workspaces", capabilities: ["read", "operate"], workspaceIds: [], relay: false },
  );
  await a.host.peers.addPeer({ invitation: JSON.stringify(invite), alias: "Test B" });
  await expect.poll(() => a.host.repo.peerHost(b.host.hostId)?.connection).toBe("live");
}

async function start(a: Harness, b: Harness) {
  const result = accepted(
    await a.client.command("companion.delegate.start", {
      fromCompanionId: a.companionId,
      toCompanion: b.ref,
      title: "Review",
      brief: "Review a file",
    }),
  );
  return result.delegationId!;
}

it.each(["durable cancel", "legacy not_found"])(
  "cancels a delayed client relay across target restart with %s",
  async (mode) => {
    const a = await boot();
    let b = await boot();
    const gate = deferred();
    const started = deferred();
    const receipts: Receipt[] = [];
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const command = req.url.endsWith("/commands") && req.method === "POST" ? await req.clone().json() : null;
      const op = command?.type;
      if (mode === "legacy not_found" && op === "companion.delegate.cancel") {
        return Response.json({
          commandId: command.commandId,
          status: "rejected",
          result: null,
          error: { code: "not_found", message: "Not yet accepted" },
          at: Date.now(),
        } satisfies Receipt);
      }
      if (op === "companion.delegate.relayAccept" && !command.delegation.cancelRequested) {
        started.resolve();
        await gate.promise;
      }
      const response = await b.app.fetch(req);
      if (op) receipts.push((await response.clone().json()) as Receipt);
      return response;
    };
    const invite = b.host.devices.issue({
      scope: "all_workspaces",
      capabilities: ["read", "operate"],
      workspaceIds: [],
      relay: false,
    })!;
    const inspected = await inspectHostInvitation(invite, () => send);
    const redemption = await prepareDeviceRedemption(inspected, "Client");
    const binding = await redeemHostInvitation(inspected.invitation, redemption, () => send, undefined, route.origin);
    const directory = createHostDirectoryStore(a.client, () => send, { initialHosts: [{ binding, enabled: true }] });
    cleanup.push(() => {
      gate.resolve();
      directory.dispose?.();
    });
    directory.start();
    await expect.poll(() => directory.getState().hostSources?.filter((s) => s.connection === "live")).toHaveLength(2);
    const delegationId = await start(a, b);
    await started.promise;
    const pending = a.host.repo.companionDelegation(delegationId)!;
    expect(pending.transportMode).toBe("client_relay");
    accepted(await a.client.command("companion.delegate.cancel", { companionId: a.companionId, delegationId }));
    await expect.poll(() => receipts[0]?.result?.status).toBe("cancelled");
    await b.close();
    b = await boot(b.home);
    gate.resolve();
    await expect.poll(() => receipts[1]?.result?.status).toBe("cancelled");
    expect(b.host.repo.companionDelegation(delegationId)?.status).toBe("cancelled");
    const before = b.host.repo.companionDelegation(delegationId)!;
    expect(accepted(await b.client.command("companion.delegate.relayAccept", { delegation: pending })).version).toBe(
      String(before.version),
    );
    const mismatched = { ...pending, fromCompanion: { ...a.ref, dataEpoch: "other" } };
    expect((await b.client.command("companion.delegate.relayAccept", { delegation: mismatched })).status).toBe(
      "rejected",
    );
    expect(b.adapter.sessions).toHaveLength(0);
    expect(a.host.repo.companionDelegation(delegationId)?.status).toBe("cancelled");
    expect(
      (await b.client.command("companion.delegate.cancel", { companionId: b.companionId, delegationId: "unknown" }))
        .error?.code,
    ).toBe("not_found");
  },
);

it.each(["completed", "needs_input"] as const)(
  "recovers an offline %s with a verified artifact and one wake",
  async (status) => {
    const b = await boot();
    let reads = 0;
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "GET" && /\/delegations\/[^/]+$/.test(req.url)) reads++;
      return b.app.fetch(req);
    };
    let a = await boot(newHome(), () => send);
    await pair(a, b);
    const delegationId = await start(a, b);
    const session = await b.adapter.waitForSend(1);
    const running = a.host.repo.companionDelegation(delegationId)!;
    expect(running.status).toBe("running");
    expect(
      (
        await a.client.command("companion.delegate.relayDeliverResult", {
          delegationId,
          version: 99,
          status: "completed",
          resultSummary: "Wrong transport",
        })
      ).error?.code,
    ).toBe("forbidden");
    await a.close();
    writeFileSync(join(session.options.cwd, "review.txt"), "evidence");
    accepted(
      await b.asTurn(session).command("companion.delegate.report", {
        companionId: b.companionId,
        delegationId,
        status,
        summary: "Reviewed",
        needsInputPrompt: "Next?",
        artifacts: [{ name: "review.txt", path: "review.txt", mime: "text/plain" }],
      }),
    );
    session.emit({ type: "turn.done", status: "completed", message: null });
    a = await boot(a.home, () => send);
    const local = () => a.host.repo.companionDelegation(delegationId)!;
    await expect.poll(() => local().status).toBe(status);
    expect(reads).toBeGreaterThan(0);
    expect(local().needsInputPrompt).toBe(status === "needs_input" ? "Next?" : null);
    expect(readFileSync(join(a.home, "host", local().resultArtifacts[0]!.immutableRelPath), "utf8")).toBe("evidence");
    const wake = await a.adapter.waitForSend(1);
    const remote = b.host.repo.companionDelegation(delegationId)!;
    for (const event of [
      remote,
      running,
      { ...remote, version: remote.version + 1, toCompanion: { ...b.ref, dataEpoch: "old" } },
    ]) {
      await a.host.companion.onRemoteCompanionDelegationEvent(b.host.hostId, event);
    }
    expect(local()).toMatchObject({ status, version: remote.version, wakeDispatchedVersion: remote.version });
    expect(a.wakes()).toHaveLength(1);
    expect(b.adapter.sessions).toHaveLength(1);
    wake.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => a.wakes()[0]?.status).toBe("completed");
  },
);

it("retries an undelivered cancellation after the source restarts", async () => {
  const b = await boot();
  let blocked = true;
  let attempts = 0;
  const send: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.url.endsWith("/cancel")) {
      attempts++;
      if (blocked) return new Response(null, { status: 503 });
    }
    return b.app.fetch(req);
  };
  let a = await boot(newHome(), () => send);
  await pair(a, b);
  const delegationId = await start(a, b);
  const session = await b.adapter.waitForSend(1);
  accepted(await a.client.command("companion.delegate.cancel", { companionId: a.companionId, delegationId }));
  expect(b.host.repo.companionDelegation(delegationId)?.status).toBe("running");
  await a.close();
  blocked = false;
  a = await boot(a.home, () => send);
  await expect.poll(() => session.cancels).toBe(1);
  expect(attempts).toBeGreaterThan(1);
  expect(a.host.repo.companionDelegation(delegationId)?.status).toBe("cancelled");
  expect(b.host.repo.companionDelegation(delegationId)?.status).toBe("cancelled");
  session.emit({ type: "turn.done", status: "interrupted", message: null });
  expect(a.wakes()).toHaveLength(0);
});

it("replays an undispatched private wake without requiring a newer remote version", async () => {
  const b = await boot();
  const send: typeof fetch = async (input, init) => b.app.fetch(new Request(input, init));
  let a = await boot(newHome(), () => send);
  await pair(a, b);
  const delegationId = await start(a, b);
  const session = await b.adapter.waitForSend(1);
  // Simulate a crash between the durable needs_input update and the wake timer.
  const waiting = {
    ...a.host.repo.companionDelegation(delegationId)!,
    status: "needs_input" as const,
    version: 3,
    needsInputPrompt: "Which branch?",
  };
  a.host.repo.write(() => a.host.repo.saveCompanionDelegation(waiting));
  await a.close();
  accepted(
    await b.asTurn(session).command("companion.delegate.report", {
      companionId: b.companionId,
      delegationId,
      status: "needs_input",
      summary: "Pending",
      needsInputPrompt: "Which branch?",
    }),
  );
  session.emit({ type: "turn.done", status: "completed", message: null });
  expect(b.host.repo.companionDelegation(delegationId)?.version).toBe(waiting.version);
  a = await boot(a.home, () => send);
  const wake = await a.adapter.waitForSend(1);
  expect(wake.sent[0]?.text).toContain("Which branch?");
  expect(a.host.repo.companionDelegation(delegationId)?.wakeDispatchedVersion).toBe(waiting.version);
  expect(a.wakes()).toHaveLength(1);
  wake.emit({ type: "turn.done", status: "completed", message: null });
});

it("keeps local cancellation when a prior result download finishes late", async () => {
  const b = await boot();
  const gate = deferred();
  const downloading = deferred();
  const a = await boot(newHome(), () => async (input, init) => {
    const req = new Request(input, init);
    const response = await b.app.fetch(req);
    if (req.url.includes("/artifacts/")) {
      downloading.resolve();
      await gate.promise;
    }
    return response;
  });
  cleanup.push(() => gate.resolve());
  await pair(a, b);
  const delegationId = await start(a, b);
  const session = await b.adapter.waitForSend(1);
  writeFileSync(join(session.options.cwd, "artifact"), "result");
  accepted(
    await b.asTurn(session).command("companion.delegate.report", {
      companionId: b.companionId,
      delegationId,
      status: "completed",
      summary: "Completed",
      artifacts: [{ name: "artifact", mime: "text/plain" }],
    }),
  );
  session.emit({ type: "turn.done", status: "completed", message: null });
  await downloading.promise;
  const remote = b.host.repo.companionDelegation(delegationId)!;
  const pending = a.host.companion.onRemoteCompanionDelegationEvent(b.host.hostId, remote);
  accepted(await a.client.command("companion.delegate.cancel", { companionId: a.companionId, delegationId }));
  gate.resolve();
  await pending;
  expect(a.host.repo.companionDelegation(delegationId)).toMatchObject({ status: "cancelled", resultArtifacts: [] });
  expect(a.wakes()).toHaveLength(0);
});

it("scopes mirrored reports, wait events and single cancellation to the original authorized Main", async () => {
  const b = await boot();
  const a = await boot(newHome(), () => async (input, init) => b.app.fetch(new Request(input, init)));
  const targetWorkspaceId = accepted(
    await b.client.command("workspace.add", {
      path: newHome(),
      projectId: null,
      name: "Target",
    }),
  ).workspaceId!;
  await pair(a, b, targetWorkspaceId);
  const { host, companionId } = a;
  accepted(await a.client.command("companion.defaults.update", { patch: { allowCrossHostDelegation: true } }));
  accepted(await a.client.command("companion.send", { companionId, text: "Review", mode: "queue" }));
  const session = await a.adapter.waitForSend(1);
  const main = a.asTurn(session);
  const otherId = accepted(await a.client.command("companion.create", { name: "Other" })).companionId!;
  const other = a.asAgent(
    host.agentAccess.issueCompanionToken({ companionId: otherId, turnId: "other-turn", role: "main" }).token,
  );
  const delegate = async () =>
    accepted(
      await main.command("agent.delegate", {
        targetWorkspaceId,
        targetHostId: b.host.hostId,
        title: "Review",
        executor: "claude",
        model: null,
        effort: null,
        permissionMode: "auto",
        profile: "builder",
        dependsOn: [],
        gate: "auto",
        mentions: [],
        context: {
          objective: "Review",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
      }),
    );
  const first = await delegate();
  const assignmentId = first.assignmentId!;
  const visible = async (c: typeof main) => (await c.snapshot()).assignments?.some((a) => a.id === assignmentId);
  expect(await visible(main)).toBe(true);
  // Pruning the device receipt history must not erase a live task's bound owner.
  host.repo.pruneReceipts(0);
  expect(await visible(main)).toBe(true);
  expect(await visible(other)).toBe(false);
  const triage = a.asAgent(
    host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "triage-turn",
      role: "main",
      untrustedSource: true,
    }).token,
  );
  expect(await visible(triage)).toBe(false);
  await expect(triage.command("assignment.cancel", { assignmentId, cascade: false })).rejects.toMatchObject({
    status: 403,
  });
  await expect(other.command("assignment.cancel", { assignmentId, cascade: false })).rejects.toMatchObject({
    status: 403,
  });
  await expect(main.command("assignment.cancel", { assignmentId, cascade: true })).rejects.toMatchObject({
    status: 403,
  });
  const targetSession = await b.adapter.waitForSend(1);
  const before = await main.snapshot();
  const remoteReport = accepted(
    await b.client.command("agent.report", {
      assignmentId,
      agentId: first.agentId!,
      status: "done",
      summary: "Review result",
      findings: [],
      artifacts: [],
      nextAction: null,
    }),
  );
  targetSession.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.assignment(assignmentId)?.hasExplicitReport).toBe(true);
  const reportId = host.repo.assignment(assignmentId)!.latestReportId!;
  const reports = (c: typeof main) => c.listReports!({ reportId });
  expect(await reports(main)).toMatchObject([{ id: reportId, summary: "Review result" }]);
  expect(await reports(other)).toEqual([]);
  expect(await reports(triage)).toEqual([]);
  const observed = new Set<string>();
  const stream = new AbortController();
  try {
    for await (const event of main.observe(before.seq, AbortSignal.any([stream.signal, AbortSignal.timeout(3000)]))) {
      if (
        event.type === "assignment.upserted" &&
        event.assignment.id === assignmentId &&
        event.assignment.status === "completed"
      )
        observed.add(event.type);
      if (event.type === "report.created" && event.report.id === reportId) observed.add(event.type);
      if (observed.size === 2) break;
    }
  } finally {
    stream.abort();
  }
  expect(observed.size).toBe(2);
  const report = b.host.repo.report(remoteReport.reportId!)!;
  host.orchestration.onRemoteReport(b.host.hostId, report);
  host.orchestration.onRemoteReport(b.host.hostId, { ...report, id: "mismatch", agentId: "other", assignmentId });
  expect(a.wakes()).toHaveLength(1);
  expect(host.repo.assignment(assignmentId)?.latestReportId).toBe(reportId);
  const second = await delegate();
  const active = await b.adapter.waitForSend(2);
  host.repo.pruneReceipts(0);
  expect(await reports(main)).toHaveLength(1);
  // Keep the original Main active while checking its authority. The private
  // report reader now has its own session and must not inherit that token.
  const wake = await a.adapter.waitForSend(2);
  expect(wake.sent[0]?.text).toContain(reportId);
  expect(wake.options.env?.RAMULUS_AGENT_TOKEN).not.toBe(session.options.env?.RAMULUS_AGENT_TOKEN);
  expect(await reports(a.asTurn(wake))).toHaveLength(1);
  const cancel = () => main.command("assignment.cancel", { assignmentId: second.assignmentId!, cascade: false });
  const peer = host.repo.peerHost(b.host.hostId)!;
  for (const restricted of [
    { ...peer, dataEpoch: "next-epoch" },
    { ...peer, delegationWorkspaceIds: ["other"] },
    { ...peer, allowedWorkspaceIds: ["other"] },
    { ...peer, enabled: false },
    { ...peer, expiresAt: 1 },
    { ...peer, capabilities: peer.capabilities.filter((cap) => cap !== "dispatch") },
  ]) {
    host.repo.write(() => host.repo.savePeerHost(restricted));
    expect(await visible(main)).toBe(false);
    expect(await reports(main)).toEqual([]);
    await expect(cancel()).rejects.toMatchObject({ status: 403 });
  }
  host.repo.write(() => host.repo.savePeerHost(peer));
  const original = host.repo.assignment(assignmentId)!;
  host.repo.write(() => host.repo.saveAssignment({ ...original, fromCompanionId: otherId }));
  expect(await reports(other)).toEqual([]);
  expect(await reports(main)).toEqual([]);
  host.repo.write(() => host.repo.saveAssignment(original));
  expect(await reports(main)).toHaveLength(1);
  expect(accepted(await cancel()).cancelledCount).toBe("1");
  await expect.poll(() => active.cancels).toBe(1);
  expect(host.repo.assignment(second.assignmentId!)?.status).toBe("cancelled");
  active.emit({ type: "turn.done", status: "interrupted", message: null });
  const grant = b.host.devices.list()[0]!;
  expect(b.host.devices.updateGrant(grant.id, { capabilities: ["read", "operate"] })).not.toBeNull();
  await expect
    .poll(() => host.repo.peerHost(b.host.hostId), { timeout: 5000 })
    .toMatchObject({
      connection: "live",
      capabilities: ["read", "operate"],
    });
  expect(await visible(main)).toBe(false);
  expect(await reports(main)).toEqual([]);
  wake.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => a.wakes()[0]?.status).toBe("completed");
  session.emit({ type: "turn.done", status: "completed", message: null });
});
