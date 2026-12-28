import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentEvent, CommandOf, Turn } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoResumeCoordinator, type AutoResumeOverrides } from "./application/agents/auto-resume.ts";
import type { RuntimeOptions } from "./application/agents/runtime.ts";
import { executeCommand } from "./application/commands.ts";
import { NotificationService } from "./application/notifications.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { now, openSchedulingFixture } from "./storage/scheduling-fixture.ts";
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

describe("multi-level auto-resume", () => {
  function tree(...edges: [string, string][]) {
    const clock = vi.isFakeTimers() ? Date.now : () => now;
    const { db, repo, runtime, scheduler, executors, launches, close } = openSchedulingFixture(":memory:", clock);
    cleanup.push(close);
    const saveTurn = (agentId: string, extra: Partial<Turn> = {}) => {
      const turn: Turn = {
        id: `original-${agentId}`,
        agentId,
        index: 1,
        status: "interrupted",
        interruptionKind: "host_restart",
        startedAt: now - 60_000,
        endedAt: now,
        message: null,
        ...extra,
      };
      repo.write(() => repo.saveTurn(turn));
      return turn;
    };
    for (const id of new Set(edges.flat())) {
      const agent = { id, workspaceId: "ws", executor: "fake", nativeRef: { executor: "fake", nativeId: id } };
      db.prepare("INSERT INTO agents(id,workspace_id,executor,data) VALUES (?,'ws','fake',?)").run(
        id,
        JSON.stringify({ ...agent, title: id, state: "interrupted", createdAt: now, updatedAt: now }),
      );
      saveTurn(id);
    }
    const ref = (agentId: string) => ({ agentId, hostId: "host" });
    for (const [parent, child] of edges) {
      const assignment = { fromAgent: ref(parent), toAgent: ref(child), status: "running" };
      db.prepare("INSERT INTO assignments(id,coordination_id,created_at,data) VALUES (?,'coord',0,?)").run(
        `${parent}-${child}`,
        JSON.stringify(assignment),
      );
    }
    runtime.setAutoResumeState = (id, state) => {
      db.prepare("UPDATE agents SET data=json_set(data,'$.autoResumeState',json(?)) WHERE id=?").run(
        JSON.stringify(state),
        id,
      );
      return repo.agent(id);
    };
    const coordinator = new AutoResumeCoordinator({
      repo,
      runtime,
      scheduler,
      executors,
      hostId: "host",
      now: clock,
      notifications: new NotificationService({ repo, hostId: "host" }),
      overrides: { clockDriftCheckMs: 0, graceDelayMs: 60_000, staggerMs: 0, maxConcurrent: 2 },
    });
    cleanup.push(() => coordinator.close());
    const state = (id: string) => repo.agent(id)?.autoResumeState;
    const trigger = async (id?: string) => {
      expect(coordinator.triggerNow(id)).toEqual({ triggered: 1 });
      await setImmediate();
    };
    return { db, repo, coordinator, runtime, executors, state, saveTurn, trigger, launches };
  }

  const waiting = { status: "scheduled", runAt: null, reason: "waiting_for_child_workers" };

  function startWithChildProbing(edges: [string, string][] = [], unknownParent = false) {
    vi.useFakeTimers({ now, toFake: ["Date", "setTimeout", "clearTimeout"] });
    cleanup.push(() => {
      vi.useRealTimers();
    });
    const fixture = tree(["parent", "child"], ...edges);
    const { db, executors, coordinator, state } = fixture;
    db.exec(`UPDATE agents SET executor='worker',
      data=json_set(data,'$.executor','worker','$.nativeRef.executor','worker') WHERE id='child'`);
    const info = executors.info.bind(executors);
    const worker = info("fake");
    if (!worker) throw new Error("Missing test executor");
    worker.id = "worker";
    worker.readiness.status = "probing";
    executors.info = (id) => (id === worker.id ? worker : info(id));
    if (unknownParent) {
      fixture.saveTurn("parent", { status: "unknown", interruptionKind: "host_crash" });
      db.exec("UPDATE agents SET data=json_set(data,'$.state','unknown') WHERE id='parent'");
    }
    coordinator.onHostStarted();
    expect(state("child")).toMatchObject({ status: "skipped", reason: "executor_unavailable" });
    expect(state("parent")).toMatchObject({ status: "scheduled", runAt: now + 60_000, reason: null });
    return { ...fixture, worker };
  }

  it("pauses the parent countdown when a child executor becomes ready", async () => {
    const { repo, coordinator, worker, state, launches } = startWithChildProbing();
    await vi.advanceTimersByTimeAsync(10_000);
    const timers = vi.getTimerCount();
    worker.readiness.status = "ready";
    coordinator.onExecutorsUpdated();
    expect(vi.getTimerCount()).toBe(timers);
    expect(state("child")).toMatchObject({ status: "scheduled", runAt: now + 70_000 });
    expect(state("parent")).toMatchObject({ ...waiting, rootTurnId: "original-parent", attempt: 0 });
    expect(coordinator.triggerNow("parent")).toEqual({ triggered: 0 });

    await vi.advanceTimersByTimeAsync(50_000);
    expect(launches).toEqual([]);
    expect(repo.receipt("auto-resume:original-parent:1")).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(launches).toEqual(["child"]);
    expect(repo.receipt("auto-resume:original-child:1")?.status).toBe("accepted");
    expect(state("parent")).toMatchObject({ status: "scheduled", runAt: now + 130_000, reason: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launches).toEqual(["child", "parent"]);
    expect(repo.receipt("auto-resume:original-parent:1")?.status).toBe("accepted");
    expect(coordinator.triggerNow()).toEqual({ triggered: 0 });
  });

  it("removes a queued parent before rearming it on child cancellation", async () => {
    const { coordinator, worker, state, launches } = startWithChildProbing([
      ["a", "child"],
      ["b", "child"],
    ]);
    // Both slots stay occupied until the dispatch promises settle on the next microtask.
    for (const id of ["a", "b", "parent"]) expect(coordinator.triggerNow(id)).toEqual({ triggered: 1 });
    expect(launches).toEqual(["a", "b"]);
    worker.readiness.status = "ready";
    expect(coordinator.onPowerResume().scheduled).toBe(1);
    expect(state("parent")).toMatchObject(waiting);
    expect(coordinator.cancel("child")).toEqual({ cancelled: 1 });
    expect(state("parent")).toMatchObject({ status: "scheduled", runAt: now + 60_000, reason: null });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(launches).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(launches).toEqual(["a", "b", "parent"]);
    expect(state("child")?.status).toBe("cancelled");
  });

  async function suspendParent(phase: "check" | "settle" = "check") {
    const fixture = startWithChildProbing([["root", "parent"]], true);
    const { runtime, coordinator, db, saveTurn, worker, state } = fixture;
    let resume!: () => void;
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      resume = resolve;
      fail = reject;
    });
    const reconcile = vi.fn<typeof runtime.reconcileUnknown>(async (id, mode) => {
      if (mode !== phase) return { settledAs: "unknown" };
      await gate;
      // Native reconciliation commits the interruption before returning to the coordinator.
      saveTurn(id, { interruptionKind: "host_crash" });
      db.exec("UPDATE agents SET data=json_set(data,'$.state','interrupted') WHERE id='parent'");
      return { settledAs: "interrupted" };
    });
    runtime.reconcileUnknown = reconcile;
    expect(coordinator.triggerNow("parent")).toEqual({ triggered: 1 });
    await setImmediate();
    expect(reconcile.mock.calls.at(-1)?.[1]).toBe(phase);
    expect(state("parent")?.status).toBe("reconciling");
    worker.readiness.status = "ready";
    coordinator.onExecutorsUpdated();
    expect(state("child")?.status).toBe("scheduled");
    const finish = async (error?: Error) => {
      if (error) fail(error);
      else resume();
      await setImmediate();
    };
    return { ...fixture, finish, reconcile };
  }

  it.each(["check", "settle"] as const)("rechecks children after a suspended %s", async (phase) => {
    const { coordinator, repo, state, finish, trigger, launches, reconcile } = await suspendParent(phase);
    await finish();
    expect(state("parent")).toMatchObject({ ...waiting, attempt: 0 });
    expect(state("root")).toMatchObject(waiting);
    expect(repo.receipt("auto-resume:original-parent:1")).toBeNull();
    expect(coordinator.triggerNow("parent")).toEqual({ triggered: 0 });
    await trigger("child");
    expect(state("root")).toMatchObject(waiting);
    await trigger("parent");
    await trigger("root");
    expect(launches).toEqual(["child", "parent", "root"]);
    expect(state("parent")?.tier).toBe(phase === "check" ? "clean_interrupted" : "unknown_aggressive");
    expect(repo.receipt("auto-resume:original-parent:1")?.status).toBe("accepted");
    expect(reconcile).toHaveBeenCalledTimes(phase === "check" ? 1 : 2);
    expect(coordinator.cancel()).toEqual({ cancelled: 0 });
  });

  it("frees the last slot on cancellation before a hung check rejects", async () => {
    const { coordinator, state, finish, launches, trigger } = await suspendParent();
    const settings = vi.spyOn(coordinator, "settings").mockReturnValue({ ...coordinator.settings(), maxConcurrent: 1 });
    try {
      expect(coordinator.triggerNow("child")).toEqual({ triggered: 1 });
      expect(launches).toEqual([]);
      expect(coordinator.cancel("parent")).toEqual({ cancelled: 1 });
      await vi.advanceTimersByTimeAsync(1);
      expect(launches).toEqual(["child"]);
      await finish(new Error("Native history unavailable"));
      expect(state("parent")?.status).toBe("cancelled");
      await trigger("root");
      expect(launches).toEqual(["child", "root"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      settings.mockRestore();
    }
  });

  it("ignores children already admitted during reconciliation", async () => {
    const { coordinator, finish, trigger, launches } = await suspendParent();
    expect(coordinator.triggerNow("child")).toEqual({ triggered: 1 });
    expect(launches).toEqual(["child"]);
    expect(coordinator.cancel("child")).toEqual({ cancelled: 0 });
    await setImmediate();
    await finish();
    expect(launches).toEqual(["child", "parent"]);
    expect(coordinator.cancel("parent")).toEqual({ cancelled: 0 });
    await trigger("root");
    expect(launches).toEqual(["child", "parent", "root"]);
  });

  it.each(["cancel", "cancel all", "manual", "close"])("discards late reconciliation after %s", async (action) => {
    const { coordinator, repo, finish, launches, state } = await suspendParent();
    if (action === "cancel") expect(coordinator.cancel("parent")).toEqual({ cancelled: 1 });
    else if (action === "cancel all") expect(coordinator.cancel()).toEqual({ cancelled: 3 });
    else if (action === "manual") coordinator.onManualActivity("parent");
    else coordinator.close();
    const before = state("parent");
    await finish();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state("parent")).toEqual(before);
    expect(repo.receipt("auto-resume:original-parent:1")).toBeNull();
    if (action === "manual") expect(before).toBeNull();
    else if (action !== "close") expect(before?.status).toBe("cancelled");
    expect(launches).toEqual(action === "cancel" || action === "manual" ? ["child", "root"] : []);
    expect(coordinator.triggerNow()).toEqual({ triggered: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("orders pending retries on wake without new candidates", async () => {
    const { repo, coordinator, worker, saveTurn, state, launches } = startWithChildProbing();
    worker.readiness.status = "ready";
    const lost = saveTurn("child", { id: "lost-child", index: 2, interruptionKind: "transport_lost" });
    coordinator.onTurnFinished("child", lost);
    expect(state("child")).toMatchObject({ status: "scheduled", trigger: "transport_lost" });
    const read = vi.spyOn(repo, "latestTurnsForResume");
    try {
      expect(coordinator.onPowerResume().scheduled).toBe(0);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    expect(state("parent")).toMatchObject(waiting);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(launches).toEqual(["child"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launches).toEqual(["child", "parent"]);
  });

  it("waits for a shared leaf and a sibling that becomes eligible on wake", async () => {
    const { coordinator, runtime, state, trigger, launches } = tree(
      ["root", "middle"],
      ["middle", "leaf"],
      ["root", "leaf"],
      ["root", "sibling"],
    );
    runtime.isStarting = (id) => id === "sibling";
    coordinator.onHostStarted();
    expect(state("sibling")).toBeUndefined();
    expect(state("root")).toMatchObject(waiting);
    expect(state("middle")).toMatchObject(waiting);
    runtime.isStarting = () => false;
    coordinator.onPowerResume();
    expect(state("sibling")?.status).toBe("scheduled");
    expect(coordinator.triggerNow("root")).toEqual({ triggered: 0 });
    expect(coordinator.triggerNow("middle")).toEqual({ triggered: 0 });
    await trigger("leaf");
    await trigger("middle");
    expect(state("root")).toMatchObject(waiting);
    await trigger("sibling");
    await trigger("root");
    expect(launches).toEqual(["leaf", "middle", "sibling", "root"]);
  });

  it("waits through a live child retry and denies a deferred retry after original authority revocation", async () => {
    const { db, repo, coordinator, runtime, saveTurn, state, trigger, launches } = tree(
      ["root", "mid"],
      ["mid", "leaf"],
    );
    const fail = (id: string) =>
      saveTurn(id, {
        id: `failed-${id}`,
        index: 2,
        status: "failed",
        interruptionKind: null,
        origin: "auto_resume",
        autoResumeOfTurnId: `original-${id}`,
        autoResumeAttempt: 1,
      });
    fail("mid");
    db.exec(`INSERT INTO work_runs(id,workspace_id,agent_id,turn_id,pending,created_at,data)
      VALUES ('run','ws','mid','original-mid',0,0,'{"authorityId":"allowed","run":{"id":"run","agentId":"mid"}}')`);
    runtime.isActive = (id) => id === "leaf";
    coordinator.onPowerResume();
    expect(state("mid")).toMatchObject({ ...waiting, attempt: 1 });
    expect(state("root")).toMatchObject(waiting);
    runtime.isActive = () => false;
    coordinator.onTurnFinished("leaf", fail("leaf"));
    expect(state("mid")).toMatchObject(waiting);
    db.exec("UPDATE work_runs SET data=json_set(data,'$.authorityId','revoked') WHERE id='run'");
    await trigger("leaf");
    expect(repo.receipt("auto-resume:original-leaf:2")?.status).toBe("accepted");
    await trigger("mid");
    expect(state("mid")).toMatchObject({ status: "skipped", reason: expect.stringContaining("revoked") });
    expect(repo.receipt("auto-resume:original-mid:2")).toBeNull();
    await trigger("root");
    expect(launches).toEqual(["leaf", "root"]);
  });

  it.each(["cancelled", "awaiting approval", "expired"])("unblocks ancestors when a waiter is %s", async (mode) => {
    const { coordinator, saveTurn, state, trigger, launches } = tree(["root", "mid"], ["mid", "leaf"]);
    coordinator.onHostStarted();
    expect(state("root")).toMatchObject(waiting);
    expect(state("mid")).toMatchObject(waiting);
    if (mode === "cancelled") expect(coordinator.cancel("mid")).toEqual({ cancelled: 1 });
    else if (mode === "awaiting approval") saveTurn("mid", { interruptedWaitingForHuman: true });
    else saveTurn("mid", { startedAt: now - 10_000_000, endedAt: now - 9_000_000 });
    await trigger("leaf");
    if (mode === "expired") expect(state("mid")).toBeNull();
    else expect(state("mid")?.reason).toBe(mode === "cancelled" ? "cancelled_by_user" : "awaiting_human");
    await trigger("root");
    expect(launches).toEqual(["leaf", "root"]);
    expect(coordinator.triggerNow()).toEqual({ triggered: 0 });
  });

  it("does not rearm a cancelled held run on wake", async () => {
    const { db, coordinator, saveTurn, state, trigger, launches } = tree(["root", "mid"], ["mid", "leaf"]);
    saveTurn("mid", { status: "completed", interruptionKind: null });
    db.exec(`INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
      VALUES ('held','ws','mid',1,0,'{"run":{"id":"held","agentId":"mid","status":"held","trigger":"interactive","createdAt":0}}')`);
    coordinator.onHostStarted();
    expect(state("mid")).toMatchObject({ ...waiting, rootTurnId: "held" });
    expect(coordinator.cancel("mid")).toEqual({ cancelled: 1 });
    coordinator.onPowerResume();
    await trigger("leaf");
    expect(state("mid")?.status).toBe("cancelled");
    expect(coordinator.triggerNow("mid")).toEqual({ triggered: 0 });
    await trigger("root");
    expect(launches).toEqual(["leaf", "root"]);
  });

  it.each(["leaf", "mid"])("releases ancestors after a read failure at %s", async (failed) => {
    const { repo, coordinator, state, trigger, launches } = tree(["root", "mid"], ["mid", "leaf"]);
    coordinator.onHostStarted();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const latest = repo.latestTurnsForResume.bind(repo);
    const read = vi.spyOn(repo, "latestTurnsForResume").mockImplementation((ids) => {
      if (ids.includes(failed)) throw new Error("Cannot read the latest turn");
      return latest(ids);
    });
    try {
      await trigger("leaf");
      expect(state(failed)).toMatchObject({ status: "skipped", runAt: null, reason: "recovery_failed" });
      expect(error).toHaveBeenCalledOnce();
      if (failed === "leaf") await trigger("mid");
      await trigger("root");
      expect(launches).toEqual([failed === "leaf" ? "mid" : "leaf", "root"]);
    } finally {
      read.mockRestore();
      error.mockRestore();
    }
  });

  it("breaks cyclic assignment history without duplicate admissions or stranded waiters", async () => {
    const { coordinator, trigger, launches } = tree(["a", "b"], ["b", "c"], ["c", "a"]);
    coordinator.onHostStarted();
    for (let i = 0; i < 3; i++) await trigger();
    expect(launches.toSorted()).toEqual(["a", "b", "c"]);
    expect(coordinator.cancel()).toEqual({ cancelled: 0 });
  });
});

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

  it("handles unknown turns with open tool calls aggressively by default (with read-only check guardrail) and skips in safe mode", async () => {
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

    // Now reopen in default AGGRESSIVE mode: auto-reconciles, releases lock, and resumes with tool-check guardrail!
    const aggressiveHost = await openHost(cfg, {
      autoResume: { mode: "aggressive", graceDelayMs: 20, staggerMs: 0 },
    });
    const resumed = await aggressiveHost.adapter.waitForSend(1);
    expect(resumed.resumedFrom).toEqual({ executor: "fake", nativeId: "native-tool-1" });
    expect(resumed.sent[0]?.text).toContain("Unconfirmed State");
    expect(resumed.sent[0]?.text).toContain("pnpm test");
    expect(resumed.sent[0]?.text).toContain("read-only checks");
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
    await first.close();

    // Native session actually finished before Host died.
    const reopened = await openHost(cfg, { autoResume: { graceDelayMs: 25, staggerMs: 0 } });
    reopened.adapter.readNativeHistory = async () => [
      {
        userText: "Summarize README",
        assistantText: "Here is the complete summary.",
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
