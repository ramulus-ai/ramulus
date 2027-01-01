import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, CommandOf } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutoResumeOverrides } from "./application/agents/auto-resume.ts";
import type { RuntimeOptions } from "./application/agents/runtime.ts";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function makeConfig(): HostConfig {
  const home = mkdtempSync(join(tmpdir(), "ramulus-auto-resume-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "AutoResume fixture",
  };
}

async function openHost(cfg: HostConfig, opts: { runtime?: RuntimeOptions; autoResume?: AutoResumeOverrides } = {}) {
  const adapter = createControlledAdapter();
  const host = createHost(cfg, {
    adapters: [adapter],
    probeOnStart: false,
    ...(opts.runtime ? { runtime: opts.runtime } : {}),
    ...(opts.autoResume ? { autoResume: opts.autoResume } : {}),
  });
  const close = async () => {
    if (host.repo.db.open) await host.close();
  };
  cleanup.push(close);
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal Workspace");
  const createCmd = (commandId: string, text = "Implement feature X"): CommandOf<"agent.create"> => ({
    type: "agent.create",
    commandId,
    workspaceId: ws.id,
    executor: adapter.id,
    model: null,
    effort: null,
    permissionMode: "auto",
    parentId: null,
    text,
    mentions: [],
  });
  return { host, adapter, ws, close, createCmd };
}

describe("Host automatic disconnect & restart resume", () => {
  it("auto-resumes cleanly interrupted turns after graceful Host restart using nativeRef and idempotent commandId", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 500 },
      autoResume: { graceDelayMs: 60_000 },
    });
    const created = await executeCommand(first.host, first.createCmd("create-graceful-1"));
    const agentId = created.result?.agentId ?? "";
    expect(agentId).toBeTruthy();

    const session = await first.adapter.waitForSend(1);
    session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-graceful-resume" } });
    const origCancel = session.cancel;
    session.cancel = async () => {
      await origCancel();
      session.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
    };
    await first.close();

    // Reopen Host with fast auto-resume countdown.
    const reopened = await openHost(cfg, { autoResume: { graceDelayMs: 25, staggerMs: 0 } });
    const resumedSession = await reopened.adapter.waitForSend(1);
    expect(resumedSession.resumedFrom).toEqual({ executor: "fake", nativeId: "native-graceful-resume" });
    expect(resumedSession.sent[0]?.text).toContain("[Ramulus Auto-Resume]");
    expect(resumedSession.sent[0]?.text).not.toContain("Unconfirmed State");

    const turns = reopened.host.repo.turns(agentId);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ status: "interrupted", interruptionKind: "host_restart" });
    expect(turns[1]).toMatchObject({
      origin: "auto_resume",
      autoResumeOfTurnId: turns[0]!.id,
      autoResumeAttempt: 1,
    });
    expect(reopened.host.repo.receipt(`auto-resume:${turns[0]!.id}:1`)?.status).toBe("accepted");

    // Completing the resumed turn clears autoResumeState cleanly.
    resumedSession.emit({ type: "text.delta", key: "a2", delta: "Finished feature X." });
    resumedSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => reopened.host.repo.agent(agentId)?.state).toBe("idle");
    expect(reopened.host.repo.agent(agentId)?.autoResumeState ?? null).toBeNull();
  });

  it("keeps an unconfirmed tool paused across restarts in safe and aggressive modes", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 50 },
      autoResume: { graceDelayMs: 60_000 },
    });
    const created = await executeCommand(first.host, first.createCmd("create-unknown-tool"));
    const agentId = created.result?.agentId ?? "";
    const session = await first.adapter.waitForSend(1);
    session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-tool-1" } });
    session.emit({
      type: "tool.started",
      callId: "tc-1",
      toolKind: "execute",
      title: "pnpm test",
      input: null,
      locations: [],
    });
    await expect.poll(() => first.host.repo.items(agentId).some((i) => i.kind === "tool_call")).toBe(true);
    await first.close();

    // First verify SAFE mode skips unconfirmed side-effecting turns honestly.
    const safeHost = await openHost(cfg, {
      autoResume: { mode: "safe", graceDelayMs: 20, staggerMs: 0 },
    });
    await expect.poll(() => safeHost.host.repo.agent(agentId)?.autoResumeState?.status).toBe("skipped");
    expect(safeHost.host.repo.agent(agentId)?.autoResumeState?.reason).toBe("unconfirmed_side_effects");
    expect(safeHost.host.repo.agent(agentId)?.state).toBe("unknown");
    expect(safeHost.adapter.sessions).toHaveLength(0);
    await safeHost.close();

    // A synthetic terminal timestamp from shutdown is never a native result.
    const aggressiveHost = await openHost(cfg, {
      autoResume: { mode: "aggressive", graceDelayMs: 20, staggerMs: 0 },
    });
    const { host, adapter } = aggressiveHost;
    const base = { userText: "Implement feature X", assistantText: "Draft", timestamp: null };
    adapter.readNativeHistory = async () => [{ ...base, status: "interrupted" }];
    await expect.poll(() => host.repo.agent(agentId)?.autoResumeState?.status).toBe("skipped");
    expect(host.repo.agent(agentId)?.autoResumeState?.reason).toBe("unconfirmed_side_effects");
    expect(host.repo.latestTurn(agentId)).toMatchObject({ status: "unknown", interruptedWithOpenTool: true });
    expect(adapter.sessions).toHaveLength(0);
    const check = () => host.runtime.reconcileUnknown(agentId, "check");
    const tool = { callId: "tc-1", title: "pnpm test", status: "completed" as const, files: [] };
    const complete = {
      ...base,
      assistantText: "Draft reply",
      nativeTerminal: "completed" as const,
      status: "completed" as const,
      tools: [tool],
    };
    for (const history of [
      [{ ...base, status: "failed" as const, assistantText: "Draft reply" }],
      [{ ...base, assistantText: "Draft reply", status: "completed" as const, tools: [tool] }],
      [{ ...complete, tools: [] }],
      [{ ...complete, tools: [{ ...tool, callId: "other" }] }],
      [{ ...complete, tools: [tool, tool] }],
      [complete, complete],
      [{ ...complete, userText: "Another task" }],
    ]) {
      adapter.readNativeHistory = async () => history;
      expect((await check()).settledAs).toBe("unknown");
      expect(host.repo.latestTurn(agentId)?.interruptedWithOpenTool).toBe(true);
    }
    adapter.readNativeHistory = async () => [complete];
    expect((await check()).settledAs).toBe("completed");
    expect(host.repo.latestTurn(agentId)?.interruptedWithOpenTool).toBe(false);
    const length = host.repo.items(agentId).length;
    expect((await check()).settledAs).toBe("completed");
    expect(host.repo.items(agentId)).toHaveLength(length);
    expect(host.repo.items(agentId).find((item) => item.kind === "tool_call")).toMatchObject({
      callId: "tc-1",
      status: "completed",
    });
    expect(adapter.sessions).toHaveLength(0);
  });

  it("admits only the unchanged follow-up after proving the exact tool completed", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 50 },
      autoResume: { graceDelayMs: 60_000 },
    });
    const created = await executeCommand(first.host, first.createCmd("create-verified-tool", "Inspect files"));
    const agentId = created.result!.agentId!;
    const session = await first.adapter.waitForSend(1);
    session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-verified" } });
    session.emit({
      type: "tool.started",
      callId: "inspect",
      toolKind: "execute",
      title: "List files",
      input: null,
      locations: [],
    });
    await expect.poll(() => first.host.repo.items(agentId).some((i) => i.kind === "tool_call")).toBe(true);
    await executeCommand(first.host, {
      type: "agent.send",
      commandId: "verified-queue",
      agentId,
      text: "Explain the results",
      mentions: [],
      mode: "queue",
    });
    await first.close();
    const reopened = await openHost(cfg, { autoResume: { mode: "safe", graceDelayMs: 60_000, staggerMs: 0 } });
    const tool = { callId: "inspect", title: "List files", status: "completed" as const, files: [] };
    reopened.adapter.readNativeHistory = async () => [
      {
        userText: "Inspect files",
        assistantText: "Files listed",
        nativeTerminal: "completed",
        status: "completed",
        timestamp: null,
        tools: [tool],
      },
    ];
    expect(reopened.host.repo.pendingFollowUps(agentId)).toMatchObject([{ afterTurnId: null }]);
    expect(reopened.host.autoResume.triggerNow(agentId).triggered).toBe(1);
    const next = await reopened.adapter.waitForSend(1);
    expect(next.sent.map((input) => input.text)).toEqual(["Explain the results"]);
    expect(reopened.host.repo.turns(agentId).map((turn) => turn.status)).toEqual(["completed", "running"]);
    expect(reopened.host.repo.pendingFollowUps(agentId)).toHaveLength(0);
    next.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => reopened.host.repo.agent(agentId)?.state).toBe("idle");
  });

  it("backfills completed replies via reconcileUnknown('check') instead of sending a duplicate resume turn", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 50 },
      autoResume: { graceDelayMs: 60_000 },
    });
    const created = await executeCommand(first.host, first.createCmd("create-backfill-1", "Summarize README"));
    const agentId = created.result?.agentId ?? "";
    const session = await first.adapter.waitForSend(1);
    session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-backfill-1" } });
    await executeCommand(first.host, {
      type: "agent.send",
      commandId: "backfill-follow-up",
      agentId,
      text: "Check before resending",
      mentions: [],
      mode: "queue",
    });
    await executeCommand(first.host, {
      type: "agent.followUp.pause",
      commandId: "backfill-hold",
      agentId,
      paused: true,
    });
    await first.close();

    // Native session actually finished before Host died.
    const reopened = await openHost(cfg, { autoResume: { graceDelayMs: 25, staggerMs: 0 } });
    reopened.adapter.readNativeHistory = async () => [
      {
        userText: "Summarize README",
        assistantText: "Here is the complete summary.",
        nativeTerminal: "completed",
        status: "completed",
        timestamp: null,
      },
    ];

    await expect.poll(() => reopened.host.repo.agent(agentId)?.state).toBe("idle");
    expect(reopened.adapter.sessions).toHaveLength(0);
    expect(reopened.host.repo.items(agentId)).toContainEqual(
      expect.objectContaining({ kind: "agent_message", text: "Here is the complete summary." }),
    );
    expect(reopened.host.repo.agent(agentId)?.autoResumeState?.reason).toBe("recovered_from_native_history");
    expect(reopened.host.repo.pendingFollowUps(agentId)).toMatchObject([
      { text: "Check before resending", afterTurnId: null },
    ]);
  });

  it("never auto-resumes explicit user_stop or turns awaiting human approval", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 50 },
      autoResume: { graceDelayMs: 60_000 },
    });

    // Agent 1: user explicitly stops it.
    const c1 = await executeCommand(first.host, first.createCmd("create-user-stop-1", "Task 1"));
    const a1 = c1.result?.agentId ?? "";
    const s1 = await first.adapter.waitForSend(1);
    s1.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-stop-1" } });
    const origCancel = s1.cancel;
    s1.cancel = async () => {
      await origCancel();
      s1.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
    };
    await executeCommand(first.host, { type: "agent.stop", commandId: "stop-explicit-1", agentId: a1 });
    await expect.poll(() => first.host.repo.agent(a1)?.state).toBe("interrupted");
    expect(first.host.repo.turns(a1)[0]?.interruptionKind).toBe("user_stop");

    // Agent 2: waiting on human permission request when Host shuts down.
    const c2 = await executeCommand(first.host, first.createCmd("create-approval-wait-2", "Task 2"));
    const a2 = c2.result?.agentId ?? "";
    const s2 = await first.adapter.waitForSend(2);
    s2.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-approval-2" } });
    const perm: Extract<AgentEvent, { type: "permission.requested" }> = {
      type: "permission.requested",
      requestId: "perm-wait-1",
      toolCallId: null,
      title: "Run rm -rf",
      detail: null,
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    };
    s2.emit(perm);
    await expect.poll(() => first.host.repo.agent(a2)?.attention).toBe("approval");
    await first.close();

    // Reopen Host in aggressive mode: NEITHER agent should auto-resume!
    const reopened = await openHost(cfg, { autoResume: { mode: "aggressive", graceDelayMs: 20, staggerMs: 0 } });
    await expect.poll(() => reopened.host.repo.agent(a2)?.autoResumeState?.status).toBe("skipped");
    expect(reopened.host.repo.agent(a2)?.autoResumeState?.reason).toBe("awaiting_human");
    expect(reopened.host.repo.agent(a1)?.autoResumeState ?? null).toBeNull();
    expect(reopened.adapter.sessions).toHaveLength(0);
  });

  it("recovers live transport_lost disconnects with backoff and accelerates on POST /api/host/power-resume", async () => {
    const cfg = makeConfig();
    const { host, adapter, createCmd } = await openHost(cfg, {
      autoResume: {
        mode: "aggressive",
        graceDelayMs: 20,
        liveBackoffMs: [30_000, 60_000],
        staggerMs: 0,
      },
    });
    const app = createApp(host);

    const created = await executeCommand(host, createCmd("create-live-drop-1", "Long task"));
    const agentId = created.result?.agentId ?? "";
    const s1 = await adapter.waitForSend(1);
    s1.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-live-1" } });
    adapter.readNativeHistory = async () => [
      {
        userText: "Long task",
        assistantText: "",
        nativeTerminal: "interrupted",
        status: "interrupted",
        timestamp: null,
      },
    ];

    // Simulate live transport loss mid-turn.
    s1.emit({ type: "error", code: "transport_lost", message: "Network sleep drop", retryable: true });
    await expect.poll(() => host.repo.agent(agentId)?.autoResumeState?.status).toBe("scheduled");
    expect(host.repo.turns(agentId)[0]?.interruptionKind).toBe("transport_lost");

    // Unauthenticated caller must be rejected.
    const unauthRes = await app.request("/api/host/power-resume", { method: "POST" });
    expect(unauthRes.status).toBe(401);

    // Local operator triggers power-resume -> accelerates 30s backoff to <= 20ms and resumes immediately!
    const wakeRes = await app.request("/api/host/power-resume", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}` },
    });
    expect(wakeRes.status).toBe(200);
    const wakeJson = (await wakeRes.json()) as { ok: boolean; woken: number };
    expect(wakeJson.ok).toBe(true);
    expect(wakeJson.woken).toBeGreaterThanOrEqual(1);

    const s2 = await adapter.waitForSend(2);
    expect(s2.resumedFrom).toEqual({ executor: "fake", nativeId: "native-live-1" });
    expect(s2.sent[0]?.text).toContain("system sleep/network interruption");
  });

  it("trips the crash-loop circuit breaker when an auto-resumed turn disconnects again immediately", async () => {
    const cfg = makeConfig();
    const { host, adapter, createCmd } = await openHost(cfg, {
      autoResume: {
        mode: "aggressive",
        graceDelayMs: 15,
        liveBackoffMs: [15, 15],
        maxAttempts: 3,
        crashLoopWindowMs: 60_000,
        staggerMs: 0,
      },
    });
    const created = await executeCommand(host, createCmd("create-crash-loop-1", "Crashy task"));
    const agentId = created.result?.agentId ?? "";
    const s1 = await adapter.waitForSend(1);
    s1.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-loop-1" } });
    adapter.readNativeHistory = async () => [
      {
        userText: "Crashy task",
        assistantText: "",
        nativeTerminal: "interrupted",
        status: "interrupted",
        timestamp: null,
      },
    ];

    // Disconnect 1 triggers Attempt 1.
    s1.emit({ type: "error", code: "transport_lost", message: "Drop 1", retryable: true });
    const s2 = await adapter.waitForSend(2);
    expect(host.repo.turns(agentId)).toHaveLength(2);

    // Disconnect 2 happens immediately (< 60s crashLoopWindowMs) -> MUST trip breaker and NOT spawn s3!
    s2.emit({ type: "error", code: "transport_lost", message: "Drop 2 rapid crash", retryable: true });
    await expect.poll(() => host.repo.agent(agentId)?.autoResumeState?.status).toBe("exhausted");
    expect(host.repo.agent(agentId)?.autoResumeState?.reason).toBe("crash_loop_detected");
    expect(adapter.sessions).toHaveLength(2);
  });

  it("honors per-conversation agent.setAutoResume overrides and explicit cancel/triggerNow commands", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 500 },
      autoResume: { graceDelayMs: 60_000 },
    });

    const c1 = await executeCommand(first.host, first.createCmd("create-override-disabled", "Sensitive deploy"));
    const aDisabled = c1.result?.agentId ?? "";
    const s1 = await first.adapter.waitForSend(1);
    s1.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-disabled" } });
    await executeCommand(first.host, {
      type: "agent.setAutoResume",
      commandId: "set-ar-disabled-1",
      agentId: aDisabled,
      mode: "disabled",
    });

    const c2 = await executeCommand(first.host, first.createCmd("create-trigger-now", "Normal task"));
    const aNormal = c2.result?.agentId ?? "";
    const s2 = await first.adapter.waitForSend(2);
    s2.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-normal" } });

    const c3 = await executeCommand(first.host, first.createCmd("create-cancel-me", "Cancellable task"));
    const aCancel = c3.result?.agentId ?? "";
    const s3 = await first.adapter.waitForSend(3);
    s3.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-cancel" } });

    for (const s of [s1, s2, s3]) {
      const orig = s.cancel;
      s.cancel = async () => {
        await orig();
        s.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
      };
    }
    await first.close();

    // Reopen with a long countdown (60s) so we can exercise cancel & triggerNow deterministically!
    const reopened = await openHost(cfg, { autoResume: { graceDelayMs: 60_000, staggerMs: 0 } });
    expect(reopened.host.repo.agent(aDisabled)?.autoResumeState ?? null).toBeNull();
    expect(reopened.host.repo.agent(aNormal)?.autoResumeState?.status).toBe("scheduled");
    expect(reopened.host.repo.agent(aCancel)?.autoResumeState?.status).toBe("scheduled");

    // Cancel aCancel
    const cancelRes = await executeCommand(reopened.host, {
      type: "autoResume.cancel",
      commandId: "cancel-ar-1",
      agentId: aCancel,
    });
    expect(cancelRes).toMatchObject({ status: "accepted", result: { cancelled: "1" } });
    expect(reopened.host.repo.agent(aCancel)?.autoResumeState?.status).toBe("cancelled");

    // Trigger aNormal immediately
    const trigRes = await executeCommand(reopened.host, {
      type: "autoResume.triggerNow",
      commandId: "trigger-ar-1",
      agentId: aNormal,
    });
    expect(trigRes).toMatchObject({ status: "accepted", result: { triggered: "1" } });

    const resumed = await reopened.adapter.waitForSend(1);
    expect(resumed.resumedFrom).toEqual({ executor: "fake", nativeId: "native-normal" });
    expect(reopened.adapter.sessions).toHaveLength(1);
  });

  it("resumes restart-held queued follow-up runs automatically with original user text", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 50 },
      autoResume: { graceDelayMs: 60_000 },
    });
    const c1 = await executeCommand(first.host, first.createCmd("create-held-base", "First turn"));
    const agentId = c1.result?.agentId ?? "";
    const s1 = await first.adapter.waitForSend(1);
    s1.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-held-1" } });

    // Queue a follow-up while Turn 1 is still running, then finish Turn 1 cleanly.
    const queued = await executeCommand(first.host, {
      type: "agent.send",
      commandId: "queue-follow-held-1",
      agentId,
      text: "Second queued step",
      mentions: [],
      mode: "queue",
    });
    const followUpId = queued.result?.followUpId ?? "";
    expect(followUpId).toBeTruthy();

    // Pause scheduler.tick() before finishing Turn 1 so the follow-up run stays `queued` in SQLite across restart!
    vi.spyOn(first.host.scheduler, "tick").mockImplementation(() => {});
    s1.emit({ type: "text.delta", key: "a1", delta: "First turn done." });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await expect
      .poll(() => first.host.scheduler.liveRuns().find((r) => r.agentId === agentId && r.status === "queued"))
      .toBeTruthy();
    await first.close();
    vi.restoreAllMocks();

    // On reopen, scheduler.start() marks the queued run as `held`, and AutoResumeCoordinator automatically resumes it!
    const reopened = await openHost(cfg, { autoResume: { graceDelayMs: 25, staggerMs: 0 } });
    const resumed = await reopened.adapter.waitForSend(1);
    expect(resumed.resumedFrom).toEqual({ executor: "fake", nativeId: "native-held-1" });
    expect(resumed.sent[0]?.text).toBe("Second queued step");
  });

  it("recovers Orchestration child workers before resuming a deferred parent coordinator", async () => {
    const cfg = makeConfig();
    const first = await openHost(cfg, {
      runtime: { shutdownCancelTimeoutMs: 500 },
      autoResume: { graceDelayMs: 60_000 },
    });

    // Parent coordinator starts running.
    const parentRes = await executeCommand(first.host, first.createCmd("create-orch-parent", "Coordinate feature"));
    const parentId = parentRes.result?.agentId ?? "";
    const parentSession = await first.adapter.waitForSend(1);
    parentSession.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-parent-1" } });

    // Delegate a child worker Assignment from parent -> child.
    const delegateRes = await executeCommand(first.host, {
      type: "agent.delegate",
      commandId: "delegate-orch-child-1",
      fromAgentId: parentId,
      targetWorkspaceId: first.ws.id,
      executor: first.adapter.id,
      model: null,
      effort: null,
      permissionMode: "auto",
      title: "Worker slice A",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Build slice A",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(delegateRes.status).toBe("accepted");
    const childId = delegateRes.result?.agentId ?? "";
    expect(childId).toBeTruthy();

    const childSession = await first.adapter.waitForSend(2);
    childSession.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-child-1" } });

    // Both parent and child confirm clean shutdown cancel.
    for (const s of [parentSession, childSession]) {
      const orig = s.cancel;
      s.cancel = async () => {
        await orig();
        s.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
      };
    }
    await first.close();

    // Reopen with 40ms grace delay: child must recover FIRST while parent waits (`waiting_for_child_workers`),
    // then parent resumes right after child Assignment returns to `running`!
    const reopened = await openHost(cfg, { autoResume: { graceDelayMs: 40, staggerMs: 0 } });
    expect(reopened.host.repo.agent(parentId)?.autoResumeState?.reason).toBe("waiting_for_child_workers");
    expect(reopened.host.repo.agent(childId)?.autoResumeState?.status).toBe("scheduled");

    const firstResumed = await reopened.adapter.waitForSend(1);
    expect(firstResumed.resumedFrom?.nativeId).toBe("native-child-1");

    const secondResumed = await reopened.adapter.waitForSend(2);
    expect(secondResumed.resumedFrom?.nativeId).toBe("native-parent-1");
  });

  it("never auto-resumes permanent failure categories (billing, context_overflow, content_filtered, auth_required)", async () => {
    const cfg = makeConfig();
    const { host, adapter, createCmd } = await openHost(cfg, {
      autoResume: {
        mode: "aggressive",
        graceDelayMs: 15,
        liveBackoffMs: [15],
        staggerMs: 0,
      },
    });
    const permanentCodes = ["billing_required", "context_overflow", "content_filtered", "auth_required"] as const;
    for (let i = 0; i < permanentCodes.length; i++) {
      const code = permanentCodes[i]!;
      const created = await executeCommand(host, createCmd(`perm-fail-${code}`, `Task ${code}`));
      const agentId = created.result?.agentId ?? "";
      const s = await adapter.waitForSend(i + 1);
      s.emit({ type: "session.ref", ref: { executor: "fake", nativeId: `native-${code}` } });
      s.emit({ type: "error", code, message: `Permanent failure: ${code}`, retryable: false });
      await expect.poll(() => host.repo.agent(agentId)?.state).toBe("failed");
      expect(host.repo.agent(agentId)?.autoResumeState ?? null).toBeNull();
    }
    expect(adapter.sessions).toHaveLength(permanentCodes.length);
  });
});
