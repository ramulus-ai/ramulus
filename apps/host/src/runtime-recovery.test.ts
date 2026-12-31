import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentError, createAgentAdapters } from "@ramulus/agents";
import { type AgentEvent, type CommandOf, pendingFollowUps, type Receipt } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeOptions } from "./application/agents/runtime.ts";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { type ControlledSession, createControlledAdapter } from "./testing/controlled-adapter.ts";
import { handoffAccount } from "./testing/handoff-account.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function config(): HostConfig {
  const home = mkdtempSync(join(tmpdir(), "ramulus-runtime-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Runtime fixture",
  };
}

async function open(cfg: HostConfig, runtime: RuntimeOptions = {}) {
  const adapter = createControlledAdapter();
  const host = createHost(cfg, { adapters: [adapter], probeOnStart: false, runtime });
  const close = async () => {
    if (host.repo.db.open) await host.close();
  };
  cleanup.push(close);
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal Workspace");
  const create: CommandOf<"agent.create"> = {
    type: "agent.create",
    commandId: "create-once",
    workspaceId: ws.id,
    executor: adapter.id,
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    text: "First message",
    mentions: [],
  };
  return { host, adapter, close, create };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function admitted(receipt: Awaited<ReturnType<typeof executeCommand>>) {
  const agentId = receipt.result?.agentId;
  if (!agentId) throw new Error("Test Agent was not admitted");
  return agentId;
}

async function releaseUnresolved(host: ReturnType<typeof createHost>, agentId: string) {
  const run = host.scheduler.recentRuns().find((entry) => entry.agentId === agentId && entry.status === "unknown");
  if (!run) throw new Error("Missing unresolved run");
  expect(
    await executeCommand(host, {
      type: "workRun.release",
      commandId: `release-${run.id}`,
      runId: run.id,
      revision: run.revision,
    }),
  ).toMatchObject({ status: "accepted" });
}

const permission: Extract<AgentEvent, { type: "permission.requested" }> = {
  type: "permission.requested",
  requestId: "native-request",
  toolCallId: null,
  title: "Test request",
  detail: null,
  options: [{ id: "deny", label: "Deny", kind: "reject_once" }],
};

function answerCommand(agentId: string, commandId: string): CommandOf<"agent.answer"> {
  return {
    type: "agent.answer",
    commandId,
    agentId,
    requestId: permission.requestId,
    answer: {
      kind: "permission",
      optionId: "deny",
    },
  };
}

it("rolls back agent, first turn and event log when the receipt insert fails", async () => {
  const cfg = config();
  const { host, adapter, close, create } = await open(cfg);
  const command = create;
  const before = host.repo.lastSeq();
  host.repo.db.exec(`
    CREATE TRIGGER fail_test_receipt BEFORE INSERT ON receipts
    WHEN new.command_id = 'create-once'
    BEGIN SELECT raise(ABORT, 'receipt write failed'); END;
  `);
  await expect(executeCommand(host, command)).rejects.toThrow("receipt write failed");
  expect(host.repo.lastSeq()).toBe(before);
  expect(adapter.sessions).toHaveLength(0);
  host.repo.db.exec("DROP TRIGGER fail_test_receipt");
  await close();

  const reopened = await open(cfg);
  expect(reopened.host.repo.agents()).toEqual([]);
  expect(reopened.host.repo.allItems()).toEqual([]);
  expect(reopened.host.repo.receipt(command.commandId)).toBeNull();
  const [first, duplicate] = await Promise.all([
    executeCommand(reopened.host, command),
    executeCommand(reopened.host, command),
  ]);
  expect(duplicate).toEqual(first);
  expect(reopened.host.repo.agents()).toHaveLength(1);
  const agentId = admitted(first);
  expect(reopened.host.repo.turns(agentId)).toHaveLength(1);
  expect(reopened.host.repo.items(agentId)).toEqual([expect.objectContaining({ text: command.text })]);
  const session = await reopened.adapter.waitForSend(1);
  expect(session.sent).toEqual([{ text: command.text, mentions: [] }]);
});

// Both crash tests cold-start a Host subprocess and reopen its database after a forced exit.
it("retains the original receipt and leaves an unacknowledged native answer unresolved after process loss", async () => {
  const cfg = config();
  const seed = await open(cfg);
  await seed.close();
  const commandId = "answer-before-crash";
  const child = fork(
    fileURLToPath(new URL("./testing/runtime-crash-child.ts", import.meta.url)),
    [JSON.stringify(cfg), JSON.stringify(seed.create), commandId],
    { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (data: string) => (stderr += data));
  const exited = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const delivered = await Promise.race([
    once(child, "message").then(([message]) => message as { agentId: string; sends: number; answers: number }),
    exited.then(() => {
      throw new Error(`Crash fixture exited before native dispatch: ${stderr}`);
    }),
  ]);
  expect(delivered.sends).toBe(1);
  expect(delivered.answers).toBe(1);
  expect(child.kill("SIGKILL")).toBe(true);
  await expect(exited).resolves.toEqual([null, "SIGKILL"]);

  const { host, adapter } = await open(cfg);
  const { agentId } = delivered;
  const original = host.repo.receipt(seed.create.commandId);
  expect(original).toMatchObject({ status: "accepted", result: { agentId } });
  const turnId = original?.result?.turnId;
  expect(host.repo.turns(agentId)).toEqual([expect.objectContaining({ id: turnId, status: "unknown" })]);
  expect(host.repo.agent(agentId)).toMatchObject({
    state: "unknown",
    attention: null,
    nativeRef: { executor: "fake", nativeId: "native-1" },
  });
  expect(host.repo.items(agentId)).toEqual([
    expect.objectContaining({ turnId, kind: "user_message", text: seed.create.text }),
    expect.objectContaining({ turnId, kind: "agent_message", text: "partial response", streaming: false }),
    expect.objectContaining({ turnId, requestId: permission.requestId, status: "expired", decision: null }),
  ]);
  expect(await executeCommand(host, seed.create)).toEqual(original);
  const unresolved = host.repo.receipt(commandId);
  expect(unresolved).toMatchObject({ status: "rejected", error: { code: "outcome_unknown" } });
  expect(await executeCommand(host, answerCommand(agentId, commandId))).toEqual(unresolved);
  expect((await executeCommand(host, answerCommand(agentId, "new-answer-after-restart"))).error?.code).toBe(
    "request_closed",
  );
  expect(adapter.sessions).toEqual([]);

  const continueAfterCrash = {
    type: "agent.send",
    commandId: "continue-after-crash",
    agentId,
    text: "Continue",
    mentions: [],
    mode: "queue",
  } as const;
  expect(
    (await executeCommand(host, { ...continueAfterCrash, mentions: [], commandId: "blocked-before-release" })).error
      ?.code,
  ).toBe("run_conflict");
  await releaseUnresolved(host, agentId);
  expect((await executeCommand(host, { ...continueAfterCrash, mentions: [] })).status).toBe("accepted");
  const resumed = await adapter.waitForSend(1);
  expect(resumed.resumedFrom).toEqual({ executor: "fake", nativeId: "native-1" });
  expect(resumed.sent).toEqual([{ text: "Continue", mentions: [] }]);
  expect(resumed.answers).toEqual([]);
}, 30_000);

it("retains the accepted follow-up and its full input after process loss, then admits it once on explicit continuation", async () => {
  const cfg = config();
  const seed = await open(cfg);
  await seed.close();
  const commandId = "follow-up-before-crash";
  const child = fork(
    fileURLToPath(new URL("./testing/runtime-crash-child.ts", import.meta.url)),
    [JSON.stringify(cfg), JSON.stringify(seed.create), "", commandId],
    { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exited = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const { agentId, sends, queued } = await Promise.race([
    once(child, "message").then(([message]) => message as { agentId: string; sends: number; queued: Receipt }),
    exited.then(() => {
      throw new Error("Crash fixture exited before queue admission");
    }),
  ]);
  expect(sends).toBe(1);
  const itemId = queued.result?.followUpId ?? "";
  expect(itemId).toBeTruthy();
  expect(child.kill("SIGKILL")).toBe(true);
  await expect(exited).resolves.toEqual([null, "SIGKILL"]);

  const { host, adapter } = await open(cfg);
  expect(host.repo.turns(agentId).map((turn) => turn.status)).toEqual(["unknown"]);
  const mention = { kind: "file" as const, ref: "README.md", label: "README.md" };
  const text = "Follow-up after recovery";
  expect(pendingFollowUps(host.repo.items(agentId))).toEqual([
    expect.objectContaining({ id: itemId, afterTurnId: null, text, mentions: [mention] }),
  ]);
  expect(host.repo.receipt(commandId)).toEqual(queued);
  expect(
    await executeCommand(host, { type: "agent.send", commandId, agentId, mode: "queue", text, mentions: [mention] }),
  ).toEqual(queued);
  expect(adapter.sessions).toHaveLength(0);

  const proceed = { type: "agent.followUp.continue", commandId: "continue-held-queue", agentId, itemId } as const;
  expect((await executeCommand(host, { ...proceed, commandId: "blocked-held-queue" })).error?.code).toBe(
    "run_conflict",
  );
  await releaseUnresolved(host, agentId);
  const [first, repeated] = await Promise.all([executeCommand(host, proceed), executeCommand(host, proceed)]);
  expect(first).toEqual(repeated);
  expect(first.status).toBe("accepted");
  const session = await adapter.waitForSend(1);
  expect(session.sent).toEqual([{ text, mentions: [mention] }]);
  expect(session.resumedFrom?.nativeId).toBe("native-1");
  expect(pendingFollowUps(host.repo.items(agentId))).toEqual([]);
  expect(host.repo.items(agentId).find((item) => item.id === itemId)).toMatchObject({
    status: "admitted",
    admittedTurnId: first.result?.turnId,
  });
  expect(host.repo.turns(agentId)).toHaveLength(2);
}, 30_000);

it("delivers a pending permission answer once and preserves a request that replaces it", async () => {
  const { host, adapter, create } = await open(config());
  const agentId = admitted(await executeCommand(host, create));
  const session = await adapter.waitForSend(1);
  const giveAnswer = session.answer;
  const ack = gate();
  const sent = gate();
  session.answer = async (id, answer) => {
    await giveAnswer(id, answer);
    sent.release();
    await ack.promise;
  };
  session.emit(permission);
  await expect.poll(() => host.repo.agent(agentId)?.attention).toBe("approval");

  const command = answerCommand(agentId, "answer-once");
  const first = executeCommand(host, command);
  await sent.promise;
  const duplicate = executeCommand(host, command);
  const competing = await executeCommand(host, answerCommand(agentId, "competing-answer"));
  expect(competing.error?.code).toBe("request_closed");
  expect(session.answers).toHaveLength(1);
  session.emit({ type: "request.cancelled", requestId: permission.requestId });
  session.emit({ ...permission, title: "Replacement request" });
  const requests = () => host.repo.items(agentId).filter((i) => i.kind === "permission_request");
  await expect.poll(() => requests().map((i) => i.status)).toEqual(["cancelled", "pending"]);
  ack.release();
  expect(await duplicate).toEqual(await first);
  expect((await first).status).toBe("accepted");
  expect(requests().map((i) => i.status)).toEqual(["cancelled", "pending"]);
  expect((await executeCommand(host, answerCommand(agentId, "answer-replacement"))).status).toBe("accepted");
  expect(requests().map((i) => i.status)).toEqual(["cancelled", "answered"]);
  expect(session.answers).toHaveLength(2);
});

it("marks an unacknowledged stop unknown and ignores buffered events from the retired session", async () => {
  const { host, adapter, create } = await open(config(), { stopTimeoutMs: 15 });
  const agentId = admitted(await executeCommand(host, create));
  const session = await adapter.waitForSend(1);
  const cancel = session.cancel;
  const close = session.close;
  const ack = gate();
  session.cancel = async () => {
    await cancel();
    await ack.promise;
  };
  session.close = async () => {
    await ack.promise;
    await close();
  };
  const stop = executeCommand(host, { type: "agent.stop", commandId: "stop-one", agentId });
  try {
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("unknown");
    expect(session.cancels).toBe(1);
    await releaseUnresolved(host, agentId);
    expect(
      (
        await executeCommand(host, {
          type: "agent.send",
          commandId: "new-after-stop",
          agentId,
          text: "Try again",
          mentions: [],
          mode: "queue",
        })
      ).status,
    ).toBe("accepted");
    const resumed = await adapter.waitForSend(2);
    session.emit({ type: "turn.done", status: "interrupted", message: "Late event" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(host.repo.turns(agentId).map((t) => t.status)).toEqual(["unknown", "running"]);
    expect(resumed.resumedFrom).toEqual(session.nativeRef());
  } finally {
    ack.release();
    await stop;
  }
});

it("keeps native title failures out of diagnostics and the unbound account inbox", async () => {
  const { host, adapter, create } = await open(config());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const start = adapter.start;
  const marker = "private-test-title";
  const rename = vi.fn(async (title: string) => {
    if (title.includes(marker)) throw new AgentError("auth_required", title, false);
    return true;
  });
  adapter.start = async (options) => {
    const session = await start(options);
    session.setTitle = rename;
    session.generateTitle = async (prompt) => {
      throw new Error(prompt);
    };
    return session;
  };
  adapter.renameNativeSession = async (_ref, title) => rename(title);
  const agentId = admitted(await executeCommand(host, { ...create, text: marker }));
  const session = await adapter.waitForSend(1);
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => warn.mock.calls.length).toBe(1);
  const notifications = host.notifications.list().notifications.filter((n) => n.agentId === agentId);
  expect(notifications).toHaveLength(1);
  expect(notifications[0]).toMatchObject({ kind: "agent.completed", deepLink: expect.stringContaining(agentId) });
  expect(JSON.stringify(notifications)).not.toContain(marker);
  expect(JSON.stringify(host.repo.eventsSince(0).filter((e) => e.type === "notification.upserted"))).not.toContain(
    marker,
  );
  expect(host.repo.agent(agentId)?.title).toContain(marker);

  for (const mode of ["live", "offline"]) {
    if (mode === "offline") host.runtime.closeIdle(agentId);
    const title = marker + mode;
    await executeCommand(host, { type: "agent.rename", commandId: mode, agentId, title });
    await expect.poll(() => rename.mock.calls.some(([value]) => value === title)).toBe(true);
    expect(host.repo.agent(agentId)?.pendingNativeTitle).toBe(title);
    await executeCommand(host, { type: "agent.rename", commandId: `${mode}-retry`, agentId, title: `Renamed ${mode}` });
    await expect.poll(() => host.repo.agent(agentId)?.pendingNativeTitle).toBeNull();
  }
  expect(warn.mock.calls).toEqual([
    [expect.stringContaining("native title generation failed"), "internal"],
    [expect.stringContaining("failed to sync native title to live session"), "auth_required"],
    [expect.stringContaining("failed to sync native title offline"), "auth_required"],
  ]);
});

it("does not persist transport exception text when the native event stream ends", async () => {
  const { host, adapter, create } = await open(config());
  const stop = gate();
  const start = adapter.start;
  adapter.start = async (options) => {
    const session = await start(options);
    session.events = async function* () {
      yield { type: "session.ref" as const, ref: { executor: "fake", nativeId: "connection" } };
      await stop.promise;
      throw new Error("synthetic-raw-transport-detail");
    };
    return session;
  };
  const agentId = admitted(await executeCommand(host, create));
  await adapter.waitForSend(1);
  stop.release();
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("unknown");
  expect(host.repo.items(agentId)).toContainEqual(expect.objectContaining({ kind: "error", code: "transport_lost" }));
  expect(JSON.stringify(host.repo.eventsSince(0))).not.toContain("synthetic-raw-transport-detail");
  expect(adapter.sessions[0]?.sent).toHaveLength(1);
});

it.each(["network_error", "overloaded", "transport_lost", "invalid_request", "internal", "protocol_error"] as const)(
  "retains retry metadata without storing provider text for %s",
  async (code) => {
    const { host, adapter, create } = await open(config());
    const agentId = admitted(await executeCommand(host, create));
    const session = await adapter.waitForSend(1);
    await expect.poll(() => host.repo.latestTurn(agentId)?.nativeDispatched).toBe(true);
    const marker = "private-upstream-diagnostic";
    session.emit({ type: "status.notice", level: "warning", code, title: marker, message: marker });
    session.emit({ type: "status.notice", level: "retry", code, message: marker, attempt: 2, retryDelayMs: 500 });
    await expect
      .poll(() => host.repo.latestTurn(agentId)?.retryNotice)
      .toMatchObject({
        code,
        attempt: 2,
        retryDelayMs: 500,
      });
    session.emit({
      type: "error",
      code,
      message: marker,
      detail: marker,
      nativeCode: marker,
      retryable: true,
      retryAfterSec: 12,
    });
    await expect
      .poll(() => host.repo.latestTurn(agentId)?.status)
      .toBe(code === "transport_lost" ? "unknown" : "failed");
    const items = host.repo.items(agentId);
    expect(items).toContainEqual(expect.objectContaining({ kind: "error", code, retryable: true, retryAfterSec: 12 }));
    expect(
      JSON.stringify([items, host.repo.turns(agentId), host.repo.eventsSinceRaw(0), host.notifications.list()]),
    ).not.toContain(marker);
    expect(session.sent).toHaveLength(1);
  },
);

it.each(["throw", "plain", "legacy"] as const)("keeps unknown provider prose private on %s", async (mode) => {
  const { host, adapter, create } = await open(config());
  const marker = "synthetic-private-document-body";
  const start = adapter.start;
  if (mode !== "legacy") {
    adapter.start = async (options) => {
      const session = await start(options);
      session.send = async () => {
        if (mode === "plain") throw new Error(marker);
        throw new AgentError("internal", marker, true, { detail: marker, nativeCode: marker, retryAfterSec: 7 });
      };
      return session;
    };
  }
  const agentId = admitted(await executeCommand(host, create));
  if (mode === "legacy") {
    const session = await adapter.waitForSend(1);
    await expect.poll(() => host.repo.latestTurn(agentId)?.nativeDispatched).toBe(true);
    session.emit({ type: "status.notice", level: "warning", title: marker, message: marker });
    session.emit({ type: "status.notice", level: "retry", message: marker, attempt: 2, maxAttempts: 4 });
    await expect.poll(() => host.repo.latestTurn(agentId)?.retryNotice).toMatchObject({ attempt: 2, maxAttempts: 4 });
    expect(host.repo.items(agentId).some((item) => item.kind === "note")).toBe(true);
    session.emit({ type: "turn.done", status: "failed", message: marker });
  }
  await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe(mode === "legacy" ? "failed" : "unknown");
  const items = host.repo.items(agentId);
  const error = items.find((item) => item.kind === "error");
  expect(error).toMatchObject({ code: mode === "plain" ? "start_failed" : "internal" });
  if (mode === "throw") expect(error).toMatchObject({ retryAfterSec: 7, retryable: true });
  expect(error).not.toHaveProperty("nativeCode");
  expect(error).not.toHaveProperty("detail");
  expect(
    JSON.stringify([
      items,
      host.repo.turns(agentId),
      host.repo.eventsSinceRaw(0),
      host.notifications.list(),
      host.scheduler.recentRuns(),
    ]),
  ).not.toContain(marker);
});

it("summarizes a legacy failed turn without forwarding the provider response", async () => {
  const { host, adapter, create } = await open(config());
  const agentId = admitted(await executeCommand(host, create));
  const session = await adapter.waitForSend(1);
  session.emit({ type: "turn.done", status: "failed", message: "HTTP 503 private-upstream-response" });
  await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe("failed");
  expect(host.repo.items(agentId)).toContainEqual(expect.objectContaining({ kind: "error", code: "overloaded" }));
  expect(JSON.stringify(host.repo.eventsSince(0))).not.toContain("private-upstream-response");
});

it("preserves unknown status when transport is lost during native send", async () => {
  const { host, adapter, create } = await open(config());
  const start = adapter.start;
  adapter.start = async (options) => {
    const session = await start(options);
    session.send = async () => {
      throw new AgentError("transport_lost", "The transport exited private-upstream-exception", true);
    };
    return session;
  };
  const agentId = admitted(await executeCommand(host, create));
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("unknown");
  expect(host.repo.items(agentId)).toContainEqual(expect.objectContaining({ kind: "error", code: "transport_lost" }));
  expect(adapter.sessions[0]?.closed).toBe(true);
  expect(JSON.stringify(host.repo.eventsSince(0))).not.toContain("private-upstream-exception");
});

it("provisions the registered personal directory and preserves a conflicting file", async () => {
  const cfg = config();
  const first = await open(cfg);
  expect(statSync(cfg.personalDir).isDirectory()).toBe(true);
  await first.close();
  rmdirSync(cfg.personalDir);
  const otherPath = join(cfg.home, "different-personal");
  const reopened = await open({ ...cfg, personalDir: otherPath });
  expect(statSync(cfg.personalDir).isDirectory()).toBe(true);
  expect(existsSync(otherPath)).toBe(false);
  expect(reopened.create.workspaceId).toBe(first.create.workspaceId);
  await reopened.close();
  rmdirSync(cfg.personalDir);
  writeFileSync(cfg.personalDir, "keep this file");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const conflicting = await open(cfg);
  expect(readFileSync(cfg.personalDir, "utf8")).toBe("keep this file");
  expect(conflicting.host.repo.workspace(first.create.workspaceId)?.unavailable).toBeTruthy();
  expect((await executeCommand(conflicting.host, conflicting.create)).error?.code).toBe("workspace_unavailable");
  expect(error).toHaveBeenCalledWith("[host] personal workspace directory unavailable:", expect.any(Error));
});

it("settles a pending executor refresh on close without publishing to the closed database", async () => {
  const cfg = config();
  const adapter = createControlledAdapter();
  const probe = adapter.probe;
  const started = gate();
  const finish = gate();
  const done = gate();
  adapter.probe = async () => {
    started.release();
    await finish.promise;
    const result = await probe();
    done.release();
    return result;
  };
  const host = createHost(cfg, { adapters: [adapter] });
  cleanup.push(async () => {
    finish.release();
    if (host.repo.db.open) await host.close();
  });
  const refresh = host.executors.refresh();
  await started.promise;
  await host.close();
  expect(host.repo.db.open).toBe(false);
  await refresh;
  finish.release();
  await done.promise;
  await host.executors.refresh();
  const reopened = await open(cfg);
  expect(reopened.host.repo.eventsSince(0).filter((event) => event.type === "executors.updated")).toHaveLength(1);
});

it("reconciles Pi's opening prompt, two steers and a tool once across two restarts without replay", async () => {
  const cfg = config();
  const nativeId = "01a20291-fe26-739c-a4bd-553768bd2c96";
  const sessions = join(cfg.home, "sessions");
  mkdirSync(sessions);
  const path = join(sessions, `${nativeId}.jsonl`);
  const trace = join(cfg.home, "dispatches.log");
  const script = join(cfg.home, "pi.mjs");
  // Drive the production Pi RPC adapter. The tool starts, but the Host never
  // receives tool_execution_end or agent_settled before losing the connection.
  writeFileSync(
    script,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const record = (kind) => appendFileSync(${JSON.stringify(trace)}, kind + "\\n");
const write = (entry) => appendFileSync(${JSON.stringify(path)}, JSON.stringify(entry) + "\\n");
const sessionId = ${JSON.stringify(nativeId)};
const users = [];
let parentId = null;
function append(id, message) {
  const entry = { type: "message", id, parentId, timestamp: new Date().toISOString(), message };
  parentId = id;
  write(entry);
  send({ type: "entry_appended", entry });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type, message } = JSON.parse(line);
  const reply = (data = {}) => send({ id, type: "response", command: type, success: true, data });
  if (type === "get_state") return reply({ sessionId, model: { id: "local", provider: "fixture" } });
  if (type === "get_commands") return reply({ commands: [] });
  if (type === "get_fork_messages") return reply({ messages: users });
  if (type !== "prompt" && type !== "steer") return reply();
  record(type);
  if (type === "prompt") {
    write({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
  }
  const entryId = "input-" + users.length;
  users.push({ entryId, text: message });
  append(entryId, { role: "user", content: [{ type: "text", text: message }] });
  if (type === "prompt") {
    const args = { path: "report.md", oldText: "old", newText: "new" };
    append("call", { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: "edit-1", name: "edit", arguments: args }
    ] });
    record("edit-1");
    send({ type: "tool_execution_start", toolCallId: "edit-1", toolName: "edit", args });
  }
  reply({ disposition: type === "prompt" ? "started" : "queued" });
});\n`,
    { mode: 0o700 },
  );
  const binary = process.platform === "win32" ? join(cfg.home, "pi.cmd") : script;
  if (binary !== script) writeFileSync(binary, `@echo off\r\n"${process.execPath}" "%~dp0pi.mjs" %*\r\n`);
  const env = {
    HOME: cfg.home,
    TMPDIR: cfg.home,
    PATH: dirname(process.execPath),
    PI_CODING_AGENT_DIR: cfg.home,
    RAMULUS_AGENT_PI_BIN: binary,
  };
  const openPi = async () => {
    const pi = createAgentAdapters({ env }).find((adapter) => adapter.id === "pi")!;
    pi.probe = async () => ({
      status: "ready",
      version: "1.0.0",
      binary,
      message: null,
      loginCommand: null,
      models: [],
    });
    const host = createHost(cfg, {
      adapters: [pi],
      env,
      probeOnStart: false,
      runtime: { shutdownCancelTimeoutMs: 0 },
      autoResume: { mode: "safe", graceDelayMs: 60_000, staggerMs: 0 },
    });
    cleanup.push(async () => {
      if (host.repo.db.open) await host.close();
    });
    await host.executors.refresh();
    return host;
  };
  const first = await openPi();
  const agentId = admitted(
    await executeCommand(first, {
      type: "agent.create",
      commandId: "create-pi",
      workspaceId: first.repo.workspaces().find((ws) => ws.role === "home")!.id,
      executor: "pi",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Edit the report",
      mentions: [],
    }),
  );
  await expect
    .poll(() => first.repo.items(agentId).find((item) => item.kind === "tool_call"), { timeout: 5_000 })
    .toMatchObject({
      callId: "edit-1",
      status: "running",
    });
  expect(first.repo.latestTurn(agentId)?.nativeEntryId).toBe("input-0");
  for (const [index, text] of ["Keep the heading", "Use the updated total"].entries()) {
    expect(
      await executeCommand(first, {
        type: "agent.send",
        mode: "steer",
        commandId: `pi-steer-${index}`,
        agentId,
        text,
        mentions: [],
      }),
    ).toMatchObject({ status: "accepted" });
  }
  const turnId = first.repo.latestTurn(agentId)!.id;
  expect(first.repo.agent(agentId)?.nativeRef).toMatchObject({ executor: "pi", nativeId });
  expect(first.repo.latestTurn(agentId)).toMatchObject({
    nativeEntryId: "input-0",
    steering: [{ messageId: expect.any(String) }, { messageId: expect.any(String) }],
  });
  await first.close();

  // Keep the exact RPC inputs (including Host envelopes). Re-link each variant
  // so a missing input also exercises ordered comparison on a valid parent chain.
  const transcript = readFileSync(path, "utf8");
  const [header, ...entries] = transcript
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { id: string; message: object });
  expect(entries.map((entry) => entry.id)).toEqual(["input-0", "call", "input-1", "input-2"]);
  const result = {
    id: "result",
    message: {
      role: "toolResult",
      toolCallId: "edit-1",
      toolName: "edit",
      isError: false,
      content: [{ type: "text", text: "Edited" }],
    },
  };
  const end = {
    id: "end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Report updated" }] },
  };
  const writeHistory = (rows: typeof entries) => {
    const chain = rows.map((row, i) => ({ type: "message", ...row, parentId: rows[i - 1]?.id ?? null }));
    writeFileSync(path, `${[header, ...chain].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  };
  const checkDispatches = () =>
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual(["prompt", "edit-1", "steer", "steer"]);
  const second = await openPi();
  const original = second.repo.latestTurn(agentId)!;
  expect(original).toMatchObject({
    id: turnId,
    status: "unknown",
    nativeEntryId: "input-0",
    interruptedWithOpenTool: true,
  });
  const complete = [...entries, result, end];
  for (const rows of [
    complete.filter((row) => row.id !== "input-1"),
    complete.filter((row) => row.id !== "call"),
    [entries[0]!, entries[1]!, entries[3]!, entries[2]!, result, end],
    [...entries, { ...entries[3]!, id: "extra" }, result, end],
    [{ ...entries[0]!, id: "other" }, ...complete.slice(1)],
    [...entries, result],
    [...entries, end],
    [...entries, { ...result, message: { role: "toolResult", toolCallId: "edit-1" } }, end],
    [...entries, { ...result, message: { ...result.message, toolCallId: "wrong" } }, end],
    [...entries, result, { ...result, id: "duplicate" }, end],
  ]) {
    writeHistory(rows);
    expect((await second.runtime.reconcileUnknown(agentId, "check")).settledAs).toBe("unknown");
    expect(second.repo.latestTurn(agentId)?.interruptedWithOpenTool).toBe(true);
    checkDispatches();
  }
  // For the success path keep the adapter's original parent links byte-for-byte.
  const tail = [
    { type: "message", parentId: "input-2", ...result },
    { type: "message", parentId: "result", ...end },
  ];
  writeFileSync(path, `${transcript + tail.map((row) => JSON.stringify(row)).join("\n")}\n`);
  second.repo.write(() => second.repo.saveTurn({ ...original, nativeEntryId: null }));
  expect((await second.runtime.reconcileUnknown(agentId, "check")).settledAs).toBe("unknown");
  second.repo.write(() => second.repo.saveTurn(original));
  expect(second.autoResume.triggerNow(agentId).triggered).toBe(1);
  await expect
    .poll(() => second.repo.agent(agentId)?.autoResumeState?.reason, { timeout: 5_000 })
    .toBe("recovered_from_native_history");
  const verifyOnce = async (host: typeof first) => {
    expect((await host.runtime.reconcileUnknown(agentId, "check")).settledAs).toBe("completed");
    expect(host.repo.turns(agentId)).toMatchObject([
      { id: turnId, status: "completed", interruptedWithOpenTool: false },
    ]);
    const items = host.repo.items(agentId);
    expect(
      items
        .filter((item) => item.kind === "user_message")
        .sort((a, b) => a.order - b.order)
        .map((item) => item.text),
    ).toEqual(["Edit the report", "Keep the heading", "Use the updated total"]);
    expect(items.filter((item) => item.kind === "tool_call")).toMatchObject([
      { callId: "edit-1", status: "completed" },
    ]);
    expect(items.filter((item) => item.kind === "agent_message")).toMatchObject([{ text: "Report updated" }]);
    expect(
      items.filter((item) => item.kind === "note" && item.text.includes("Reconciled and recovered turn reply")),
    ).toHaveLength(1);
    checkDispatches();
  };
  await verifyOnce(second);
  await second.close();
  const third = await openPi();
  expect(third.autoResume.triggerNow(agentId).triggered).toBe(0);
  await verifyOnce(third);
}, 15_000);

it("holds a queued correction across restart if native completion arrived before its ACK", async () => {
  const cfg = config();
  const first = await open(cfg, { shutdownCancelTimeoutMs: 0 });
  const agentId = admitted(await executeCommand(first.host, first.create));
  const session = await first.adapter.waitForSend(1);
  await executeCommand(first.host, {
    type: "agent.send",
    commandId: "queue-correction",
    agentId,
    mode: "queue",
    text: "Use the revised figures",
    mentions: [],
  });
  const item = first.host.repo.pendingFollowUps(agentId)[0]!;
  const ack = gate();
  session.steer = vi.fn(() => ack.promise);
  const steering = first.host.runtime.steerFollowUp(agentId, item.id, item.revision);
  expect(session.steer).toHaveBeenCalledOnce();
  session.emit({ type: "turn.done", status: "completed", message: null });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(first.host.repo.latestTurn(agentId)?.status).toBe("running");
  await first.close();
  ack.release();
  await steering;
  const reopened = await open(cfg);
  expect(reopened.host.repo.latestTurn(agentId)).toMatchObject({
    status: "unknown",
    steering: [{ id: item.id, messageId: null }],
  });
  expect(reopened.host.repo.pendingFollowUps(agentId)).toMatchObject([{ id: item.id, afterTurnId: null }]);
  expect(reopened.adapter.sessions).toHaveLength(0);
  expect(session.sent).toHaveLength(1);
});

it("settles active turn as interrupted during graceful shutdown when native session confirms cancel with no running tool", async () => {
  const cfg = config();
  const first = await open(cfg, { shutdownCancelTimeoutMs: 500 });
  const agentId = admitted(await executeCommand(first.host, first.create));
  const session = await first.adapter.waitForSend(1);
  session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-graceful-1" } });
  session.emit({ type: "reasoning.delta", key: "r1", delta: "Thinking before shutdown" });
  const origCancel = session.cancel;
  session.cancel = async () => {
    await origCancel();
    session.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
  };

  await first.close();
  expect(session.cancels).toBe(1);

  const reopened = await open(cfg);
  expect(reopened.host.repo.agent(agentId)?.state).toBe("interrupted");
  expect(reopened.host.repo.turns(agentId)[0]).toMatchObject({
    status: "interrupted",
    message: "Host restarted; turn cancelled cleanly",
  });
  // Unblocked immediately: user can continue without manual run release.
  const next = await executeCommand(reopened.host, {
    type: "agent.send",
    commandId: "continue-after-graceful",
    agentId,
    text: "Continue please",
    mentions: [],
    mode: "queue",
  });
  expect(next.status).toBe("accepted");
  const resumed = await reopened.adapter.waitForSend(1);
  expect(resumed.resumedFrom).toEqual({ executor: "fake", nativeId: "native-graceful-1" });
});

it("keeps turn unknown on graceful shutdown if a tool call is still running when cancel settles", async () => {
  const cfg = config();
  const first = await open(cfg, { shutdownCancelTimeoutMs: 500 });
  const agentId = admitted(await executeCommand(first.host, first.create));
  const session = await first.adapter.waitForSend(1);
  session.emit({
    type: "tool.started",
    callId: "tc-1",
    toolKind: "execute",
    title: "npm test",
    input: null,
    locations: [],
  });
  await expect.poll(() => first.host.repo.items(agentId).some((i) => i.kind === "tool_call")).toBe(true);
  const origCancel = session.cancel;
  session.cancel = async () => {
    await origCancel();
    // Native runtime claimed interrupted without ever reporting tool.done.
    session.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
  };

  await first.close();

  const reopened = await open(cfg);
  expect(reopened.host.repo.agent(agentId)?.state).toBe("unknown");
  expect(reopened.host.repo.turns(agentId)[0]?.status).toBe("unknown");
});

it("supports non-destructive reconcileUnknown(mode='check') for unknown, confirmed interrupted, unfinished tool, and completed turns", async () => {
  const cfg = config();
  const first = await open(cfg, { shutdownCancelTimeoutMs: 50 });
  const agentId = admitted(await executeCommand(first.host, first.create));
  const session = await first.adapter.waitForSend(1);
  session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-check-1" } });
  // Simulate crash / unconfirmed shutdown (cancel does not emit turn.done).
  await first.close();

  const reopened = await open(cfg);
  expect(reopened.host.repo.agent(agentId)?.state).toBe("unknown");

  // 1. Native history still unknown -> mode='check' MUST NOT force-clear state!
  reopened.adapter.readNativeHistory = async () => [
    { userText: first.create.text, assistantText: "", status: "unknown", timestamp: null },
  ];
  const checkStillUnknown = await executeCommand(reopened.host, {
    type: "agent.reconcileUnknown",
    commandId: "rec-check-1",
    agentId,
    mode: "check",
  });
  expect(checkStillUnknown).toMatchObject({
    status: "accepted",
    result: { settledAs: "unknown", backfilled: "false" },
  });
  expect(reopened.host.repo.agent(agentId)?.state).toBe("unknown");
  expect(reopened.host.repo.turns(agentId)[0]?.status).toBe("unknown");

  // 2. Native history confirms clean interrupted with no unfinished tool -> mode='check' settles cleanly & unblocks!
  reopened.adapter.readNativeHistory = async () => [
    {
      userText: first.create.text,
      assistantText: "",
      nativeTerminal: "interrupted",
      status: "interrupted",
      timestamp: null,
    },
  ];
  const checkInterrupted = await executeCommand(reopened.host, {
    type: "agent.reconcileUnknown",
    commandId: "rec-check-2",
    agentId,
    mode: "check",
  });
  expect(checkInterrupted).toMatchObject({
    status: "accepted",
    result: { settledAs: "interrupted", backfilled: "false" },
  });
  expect(reopened.host.repo.agent(agentId)?.state).toBe("interrupted");
  expect(reopened.host.repo.turns(agentId)[0]).toMatchObject({
    status: "interrupted",
    message: "Confirmed interrupted from native session records",
  });
  const sendAfter = await executeCommand(reopened.host, {
    type: "agent.send",
    commandId: "send-after-confirmed-check",
    agentId,
    text: "Proceed",
    mentions: [],
    mode: "queue",
  });
  expect(sendAfter.status).toBe("accepted");
});

it("reconcileUnknown ignores synthetic Turn 0, backfills completed text over partial chunks, and forwards isolated profile env/extraArgs", async () => {
  const cfg = config();
  const cline = createControlledAdapter("cline");
  const host = createHost(cfg, { adapters: [cline], probeOnStart: false });
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal workspace");

  // Create an isolated CLI-flag profile (`cline` uses CLINE_DIR + `--config <dir>`) and bind it as workspace default.
  const profile = await host.profiles.create({
    executor: "cline",
    name: "Work Cline",
    mode: "managed",
    cloneBaseConfig: false,
  });
  cline.auth = {
    probeProfile: async (env, args) => {
      expect(env.CLINE_DIR).toBe(profile.directory);
      expect(args).toEqual(["--config", profile.directory]);
      return { state: "authenticated", account: handoffAccount("cline").auth.accounts[0]! };
    },
  };
  expect(await host.profiles.probe(profile.id)).toMatchObject({
    state: "authenticated",
    account: { source: "isolated_profile", stableIdentity: true },
  });
  host.repo.write(() =>
    host.repo.saveExecutorBinding({
      id: "bind-cline-ws",
      executor: "cline",
      scope: { kind: "workspace", workspaceId: ws.id },
      target: { kind: "isolated_profile", profileId: profile.id },
      envOverrides: {},
      customBinary: null,
      updatedAt: Date.now(),
    }),
  );

  // The first verified login rotates the profile revision. Use the resolved
  // workspace route for both the original dispatch and the saved history.
  const { accountRoute, organization } = host.authResolver.resolveForTarget(
    { workspaceId: ws.id, executor: "cline" },
    null,
  );
  if (!accountRoute) throw new Error("Missing Cline account route");
  expect(accountRoute).toMatchObject({
    route: "isolated_profile",
    reference: profile.id,
    revision: host.repo.agentProfile(profile.id)!.configRevision,
  });
  // Seed an Agent with synthetic Turn 0 (carried_context) + Turn 1 (unknown) containing a partial agent_message chunk.
  const agentId = "a-reconcile-edge";
  const now = Date.now();
  host.repo.write(() => {
    host.repo.saveAgent({
      id: agentId,
      workspaceId: ws.id,
      title: "Carried Context Recovery",
      executor: "cline",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "unknown",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: { executor: "cline", nativeId: "cline-native-1" },
      accountHistory: {
        executor: "cline",
        subject: accountRoute.subject,
        reference: accountRoute.reference,
        revision: accountRoute.revision,
        organization: organization ?? null,
        lease: null,
      },
      createdAt: now,
      updatedAt: now,
    });
    host.repo.saveTurn({
      id: "t-carry-0",
      agentId,
      index: 0,
      status: "completed",
      startedAt: now,
      endedAt: now,
      message: null,
    });
    host.repo.saveItem({
      id: "i-carry-0",
      agentId,
      turnId: "t-carry-0",
      order: 0,
      createdAt: now,
      kind: "carried_context",
      reason: "handoff",
      deliveryStatus: "injected",
      injectedTurnId: "t-real-1",
      bundle: {
        sourceAgentId: "a-source",
        sourceTitle: "Source",
        sourceExecutor: "codex",
        sourceModel: null,
        sourceWorkspaceId: ws.id,
        sourceWorkspaceName: ws.name,
        sourceBranch: null,
        upToTurnId: null,
        upToTurnIndex: 1,
        turnCount: 1,
        preset: "compact",
        estimatedTokens: 10,
        truncated: false,
        omittedChars: 0,
        modifiedFiles: [],
        referencedFiles: [],
        previewLines: [],
        markdown: "## Context",
        createdAt: now,
      },
    });
    host.repo.saveTurn({
      id: "t-real-1",
      agentId,
      index: 1,
      executor: "cline",
      nativeDispatched: true,
      accountAttempts: [{ ...accountRoute, at: now + 1, outcome: "unknown" }],
      status: "unknown",
      startedAt: now + 1,
      endedAt: null,
      message: "transport_lost",
    });
    host.repo.saveItem({
      id: "i-user-1",
      agentId,
      turnId: "t-real-1",
      order: 0,
      createdAt: now + 1,
      kind: "user_message",
      text: "Fix the race",
      mentions: [],
    });
    host.repo.saveItem({
      id: "i-partial-1",
      agentId,
      turnId: "t-real-1",
      order: 1,
      createdAt: now + 2,
      kind: "agent_message",
      text: "partial reply",
      streaming: false,
    });
  });

  // 1. Native history only has the same partial reply -> check mode MUST stay unknown.
  const historyCalls: Array<{ env?: NodeJS.ProcessEnv | undefined; extraArgs?: string[] | undefined }> = [];
  cline.readNativeHistory = async (_ref, _cwd, env, extraArgs) => {
    historyCalls.push({ env, extraArgs });
    return [
      {
        userText: "<carried_context>...</carried_context>\n\nFix the race",
        assistantText: "partial reply",
        status: "unknown",
        timestamp: now + 3,
      },
    ];
  };
  const stillPartial = await host.runtime.reconcileUnknown(agentId, "check");
  expect(stillPartial).toEqual({ settledAs: "unknown", backfilled: "false" });
  expect(historyCalls).toEqual([
    {
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    },
  ]);

  // 2. A matching completed record can settle the turn and extend the existing partial message.
  cline.readNativeHistory = async (_ref, _cwd, env, extraArgs) => {
    historyCalls.push({ env, extraArgs });
    return [
      {
        userText: "<carried_context>...</carried_context>\n\nFix the race",
        assistantText: "partial reply — now completely finished with verification!",
        nativeTerminal: "completed",
        status: "completed",
        timestamp: now + 4,
      },
    ];
  };
  const settled = await host.runtime.reconcileUnknown(agentId, "check");
  expect(settled).toEqual({ settledAs: "completed", backfilled: "true" });
  expect(host.repo.agent(agentId)?.state).toBe("idle");
  expect(host.repo.turns(agentId).find((t) => t.id === "t-real-1")?.status).toBe("completed");
  expect(host.repo.latestTurn(agentId)?.accountAttempts).toEqual([
    { ...accountRoute, at: now + 1, outcome: "completed" },
  ]);
  const assistantItems = host.repo
    .itemsForTurns(agentId, ["t-real-1"], false)
    .filter((i) => i.kind === "agent_message");
  expect(assistantItems).toHaveLength(1);
  expect(assistantItems[0]).toMatchObject({
    id: "i-partial-1",
    text: "partial reply — now completely finished with verification!",
    streaming: false,
  });

  // 3. importNativeSession also forwards isolated profile env + extraArgs to readNativeHistoryPage.
  const pageCalls: Array<{ env?: NodeJS.ProcessEnv | undefined; extraArgs?: string[] | undefined }> = [];
  cline.readNativeHistoryPage = async (_ref, _cwd, opts) => {
    pageCalls.push({ env: opts?.env, extraArgs: opts?.extraArgs });
    return {
      turns: [{ userText: "Imported prompt", assistantText: "Imported answer", status: "completed", timestamp: now }],
      totalTurns: 1,
      hasMore: false,
      oldestTurnIndex: 1,
      truncatedLargeFile: false,
      sourceBytes: 128,
      title: "Imported Cline Session",
    };
  };
  const imported = await host.runtime.importNativeSession(ws.id, "cline", "cline-native-2");
  expect(imported.alreadyExisted).toBe("false");
  expect(pageCalls).toEqual([
    {
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    },
  ]);
  expect(host.repo.agent(imported.agentId)?.title).toBe("Imported Cline Session");
});

it("honors dynamically probed capabilities for resume, review, and renameNativeSession over static adapter defaults", async () => {
  const cfg = config();
  const adapter = createControlledAdapter("custom-acp");
  // Static capabilities report false, while live probe discovers resume, review, and renameNativeSession!
  adapter.capabilities = () => ({
    permissionRequests: true,
    permissionModes: ["ask", "auto"],
    questions: false,
    plans: false,
    cancel: true,
    steer: false,
    resume: false,
    fork: false,
    modelCatalog: false,
    review: false,
    renameNativeSession: false,
  });
  const baseProbe = adapter.probe;
  adapter.probe = async (signal, envOverride, probeOptions) => ({
    ...(await baseProbe(signal, envOverride, probeOptions)),
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto"],
      questions: false,
      plans: false,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: false,
      review: true,
      renameNativeSession: true,
    },
  });

  const reviewCalls: unknown[] = [];
  const origStart = adapter.start;
  const origResume = adapter.resume;
  const attachReview = (session: ControlledSession) => {
    session.review = async (target) => {
      reviewCalls.push(target);
      session.emit({ type: "text.done", key: "rev-1", text: "Looks good!" });
      session.emit({ type: "turn.done", status: "completed", message: null });
    };
    return session;
  };
  adapter.start = async (opts) => attachReview((await origStart(opts)) as ControlledSession);
  adapter.resume = async (ref, opts) => attachReview((await origResume(ref, opts)) as ControlledSession);

  const host = createHost(cfg, { adapters: [adapter], probeOnStart: false });
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal workspace");

  // 1. Seed an idle agent with nativeRef and pendingNativeTitle:
  //    - prewarm() MUST see probed resume: true (not skip as not_resumable!)
  //    - syncNativeTitle() MUST NOT prematurely clear pendingNativeTitle because probed renameNativeSession is true!
  const agentId = "a-dynamic-caps";
  const now = Date.now();
  host.repo.write(() => {
    host.repo.saveAgent({
      id: agentId,
      workspaceId: ws.id,
      title: "Dynamic Title",
      titleSource: "user",
      pendingNativeTitle: "Dynamic Title",
      executor: "custom-acp",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: { executor: "custom-acp", nativeId: "dyn-native-1" },
      createdAt: now,
      updatedAt: now,
    });
  });

  await host.runtime.syncNativeTitle(agentId, "Dynamic Title");
  expect(host.repo.agent(agentId)?.pendingNativeTitle).toBe("Dynamic Title");

  const prewarm = host.runtime.prewarm(agentId);
  expect(prewarm.status).toBe("warming");
  await expect.poll(() => adapter.sessions.length).toBe(1);
  expect(adapter.sessions[0]?.resumedFrom).toEqual({ executor: "custom-acp", nativeId: "dyn-native-1" });

  // 2. startReview() MUST succeed using dynamically probed review: true!
  const reviewTurn = host.runtime.startReview(agentId, { type: "uncommittedChanges" });
  expect(reviewTurn.status).toBe("running");
  await expect.poll(() => host.repo.turns(agentId).find((t) => t.id === reviewTurn.id)?.status).toBe("completed");
  expect(reviewCalls).toEqual([{ type: "uncommittedChanges" }]);
});

it("persists structured error diagnostics, live retryNotice lifecycle, failed turn.done fallback, and scoped auth override isolation", async () => {
  const cfg = config();
  const { host, adapter, create } = await open(cfg);
  const agentId = admitted(await executeCommand(host, create));
  const session = await adapter.waitForSend(1);

  // 1. Live retry notice updates Turn.retryNotice, warning creates deduplicated note, then text.delta clears retryNotice.
  session.emit({
    type: "status.notice",
    level: "retry",
    message: "HTTP 503 upstream overloaded private-retry-body",
    attempt: 1,
    maxAttempts: 3,
    retryDelayMs: 2000,
  });
  await expect
    .poll(() => host.repo.turns(agentId)[0]?.retryNotice)
    .toMatchObject({
      message: expect.stringMatching(/Service temporarily overloaded|服务暂时过载/),
      attempt: 1,
      maxAttempts: 3,
      retryDelayMs: 2000,
    });

  expect(JSON.stringify(host.repo.eventsSince(0))).not.toContain("private-retry-body");
  session.emit({ type: "status.notice", level: "warning", title: "Config", message: "Deprecated flag ignored" });
  session.emit({ type: "status.notice", level: "warning", title: "Config", message: "Deprecated flag ignored" });
  await expect.poll(() => host.repo.items(agentId).filter((i) => i.kind === "note")).toHaveLength(1);

  session.emit({ type: "text.delta", key: "m1", delta: "Recovered" });
  await expect.poll(() => host.repo.turns(agentId)[0]?.retryNotice ?? null).toBeNull();
  session.emit({ type: "text.done", key: "m1", text: "Recovered" });
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");

  // 2. Keep actionable recovery metadata without retaining adapter diagnostics.
  await executeCommand(host, {
    type: "agent.send",
    commandId: "send-ctx-overflow",
    agentId,
    mode: "queue",
    text: "Huge prompt",
    mentions: [],
  });
  await adapter.waitForSend(1, 2);
  session.emit({
    type: "error",
    code: "context_overflow",
    message: "Prompt exceeds 200k token limit",
    detail: "tokens=215000 limit=200000",
    nativeCode: "contextWindowExceeded",
    retryable: false,
  });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("failed");
  const ctxItem = host.repo.items(agentId).find((i) => i.kind === "error");
  expect(ctxItem).toMatchObject({
    kind: "error",
    code: "context_overflow",
    message: expect.stringMatching(/Context window exceeded|已超出上下文窗口/),
    retryable: false,
    recoveryAction: "compact",
  });
  expect(ctxItem).not.toHaveProperty("detail");
  expect(ctxItem).not.toHaveProperty("nativeCode");
  expect(JSON.stringify(host.repo.eventsSinceRaw(0))).not.toMatch(/200k token|tokens=215000|contextWindowExceeded/);

  // 3. Defense-in-depth: legacy turn.done(failed) without prior error event synthesizes a classified error item.
  await executeCommand(host, {
    type: "agent.send",
    commandId: "send-legacy-fail",
    agentId,
    mode: "queue",
    text: "Legacy fail",
    mentions: [],
  });
  await adapter.waitForSend(1, 3);
  session.emit({ type: "turn.done", status: "failed", message: "HTTP 402: insufficient credits" });
  await expect.poll(() => host.repo.items(agentId).filter((i) => i.kind === "error")).toHaveLength(2);
  const turn3 = host.repo.turns(agentId)[2];
  const synthesized = host.repo.items(agentId).find((i) => i.kind === "error" && i.turnId === turn3?.id);
  expect(synthesized).toMatchObject({
    kind: "error",
    code: "billing_required",
    recoveryAction: "billing",
    retryable: false,
  });

  // 4. auth_required on an agent with per-conversation authBindingOverride must NOT mark global executor needs-login.
  const currentAgent = host.repo.agent(agentId);
  if (!currentAgent) throw new Error("Missing test agent");
  host.repo.write(() => {
    host.repo.saveAgent({
      ...currentAgent,
      nativeRef: null,
      authBindingOverride: { kind: "host_credential", credentialId: "cred-override-1" },
    });
  });
  const unavailable = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-override-auth",
    agentId,
    mode: "queue",
    text: "Override auth fail",
    mentions: [],
  });
  expect(unavailable.status).toBe("accepted");
  await expect.poll(() => host.repo.latestTurn(agentId)?.id).toBe(unavailable.result?.turnId);
  await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe("failed");
  expect(host.repo.latestTurn(agentId)?.nativeDispatched).toBe(false);
  expect(adapter.sessions).toHaveLength(1);
  expect(host.executors.info(adapter.id)?.readiness.status).toBe("ready");

  const scoped = createControlledAdapter("codex");
  host.executors.registerAdapterSync(scoped);
  await host.executors.refresh();
  const credential = host.vault.create({
    label: "Scoped credential",
    kind: "api_key",
    provider: "openai",
    secrets: { apiKey: "synthetic-override-credential" },
  });
  const scopedId = admitted(
    await executeCommand(host, {
      ...create,
      executor: scoped.id,
      commandId: "create-scoped-override",
      authBindingOverride: { kind: "host_credential", credentialId: credential.id },
    }),
  );
  const session2 = await scoped.waitForSend(1);
  expect(session2.options.env?.OPENAI_API_KEY).toBe("synthetic-override-credential");
  await expect.poll(() => host.repo.latestTurn(scopedId)?.accountAttempts?.at(-1)?.outcome).toBe("accepted");
  session2.emit({ type: "error", code: "auth_required", message: "Invalid override key", retryable: false });
  await expect
    .poll(() => host.repo.latestTurn(scopedId)?.accountAttempts?.at(-1))
    .toMatchObject({
      reference: credential.id,
      outcome: "failed",
      reason: "auth_required",
      poolId: null,
    });
  expect(scoped.sessions).toHaveLength(1);
  expect(host.repo.items(scopedId).find((item) => item.kind === "error")).toMatchObject({ code: "auth_required" });
  expect(host.executors.info(scoped.id)?.readiness.status).toBe("ready");
});

it("recovers seamlessly from session_expired on an unmaterialized 0-turn session while still surfacing session_expired for real history and imported sessions", async () => {
  const cfg = config();
  const { host, adapter, create } = await open(cfg);
  const wsId = create.workspaceId;

  let startCalls = 0;
  let resumeCalls = 0;
  const origStart = adapter.start;
  adapter.start = async (opts) => {
    startCalls++;
    return origStart(opts);
  };
  adapter.resume = async (ref) => {
    resumeCalls++;
    throw new AgentError("session_expired", `Codex could not find native thread ${ref.nativeId}: no rollout found`);
  };

  // (a) 0-turn agent with an unmaterialized nativeRef (lastSyncedTurnIndex: 0) reopened before Turn 1:
  //     resume() fails with session_expired -> seamlessly clears stale nativeRef, falls back to start(), and completes Turn 1.
  const zeroTurnAgentId = "a-zero-turn-unmaterialized";
  const now = Date.now();
  host.repo.write(() => {
    host.repo.saveAgent({
      id: zeroTurnAgentId,
      workspaceId: wsId,
      title: "Prewarmed 0-Turn Agent",
      executor: adapter.id,
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: { executor: adapter.id, nativeId: "stale-unmaterialized-0" },
      nativeSessions: [
        {
          executor: adapter.id,
          nativeId: "stale-unmaterialized-0",
          lastSyncedTurnIndex: 0,
          lastSyncedTurnId: null,
          resumable: true,
          updatedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });
  });

  const sendZeroTurn = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-zero-turn-1",
    agentId: zeroTurnAgentId,
    text: "Hello Turn 1",
    mentions: [],
    mode: "queue",
  });
  expect(sendZeroTurn.status).toBe("accepted");
  const recoveredSession = await adapter.waitForSend(1);
  expect(resumeCalls).toBe(1);
  expect(startCalls).toBe(1);
  expect(recoveredSession.resumedFrom).toBeNull();
  expect(recoveredSession.sent).toEqual([{ text: "Hello Turn 1", mentions: [] }]);

  recoveredSession.emit({ type: "text.done", key: "m1", text: "Recovered cleanly!" });
  recoveredSession.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(zeroTurnAgentId)?.state).toBe("idle");
  const afterZeroTurn = host.repo.agent(zeroTurnAgentId);
  expect(afterZeroTurn?.nativeRef).toEqual(recoveredSession.nativeRef());
  expect(afterZeroTurn?.nativeSessions?.some((s) => s.nativeId === "stale-unmaterialized-0")).toBe(false);
  expect(
    afterZeroTurn?.nativeSessions?.some(
      (s) => s.nativeId === recoveredSession.nativeRef()?.nativeId && s.lastSyncedTurnIndex === 1,
    ),
  ).toBe(true);

  // (b1) Agent WITH a prior real turn (Turn 1 completed above): closing idle session and sending Turn 2
  //      MUST surface session_expired and MUST NOT silently call start() or drop real history!
  await recoveredSession.close();
  await expect.poll(() => host.runtime.warmIdleSessionCount()).toBe(0);
  const startCallsBeforeTurn2 = startCalls;
  const sendTurn2 = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-turn-2-expired",
    agentId: zeroTurnAgentId,
    text: "Follow-up after real history",
    mentions: [],
    mode: "queue",
  });
  expect(sendTurn2.status).toBe("accepted");
  await expect.poll(() => host.repo.agent(zeroTurnAgentId)?.state).toBe("failed");
  expect(startCalls).toBe(startCallsBeforeTurn2);
  expect(host.repo.items(zeroTurnAgentId)).toContainEqual(
    expect.objectContaining({ kind: "error", code: "session_expired" }),
  );

  // (b2) Imported native session (even when 0 local turns were hydrated) MUST ALSO surface session_expired!
  adapter.readNativeHistory = async () => [];
  const imported = await host.runtime.importNativeSession(wsId, adapter.id, "imported-native-thread-1", "Imported");
  const startCallsBeforeImported = startCalls;
  const sendImported = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-imported-expired",
    agentId: imported.agentId,
    text: "Continue imported thread",
    mentions: [],
    mode: "queue",
  });
  expect(sendImported.status).toBe("accepted");
  await expect.poll(() => host.repo.agent(imported.agentId)?.state).toBe("failed");
  expect(startCalls).toBe(startCallsBeforeImported);
  expect(host.repo.items(imported.agentId)).toContainEqual(
    expect.objectContaining({ kind: "error", code: "session_expired" }),
  );
  expect(host.repo.agent(imported.agentId)?.nativeRef).toEqual({
    executor: adapter.id,
    nativeId: "imported-native-thread-1",
  });

  // (a2) Race an effort change, keeping the admitted model and account fixed.
  // Reopening the unsent native session must recover from session_expired without repeating the prompt.
  const resumeCallsBeforeRaced = resumeCalls;
  const startCallsBeforeRaced = startCalls;
  let racedTriggered = false;
  const wrappedStart = adapter.start;
  adapter.start = async (opts) => {
    const s = await wrappedStart(opts);
    if (!racedTriggered) {
      const target = host.repo.agents().find((a) => a.title === "Raced Turn 1 prompt");
      if (target) {
        racedTriggered = true;
        host.repo.write(() => host.repo.saveAgent({ ...target, effort: opts.effort === "high" ? "low" : "high" }));
      }
    }
    return s;
  };
  const racedAgentId = admitted(
    await executeCommand(host, {
      ...create,
      commandId: "create-raced-turn-1",
      text: "Raced Turn 1 prompt",
    }),
  );
  await expect.poll(() => host.repo.agent(racedAgentId)?.state).toBe("running");
  await expect.poll(() => startCalls).toBe(startCallsBeforeRaced + 2);
  expect(racedTriggered).toBe(true);
  expect(resumeCalls).toBe(resumeCallsBeforeRaced + 1);
  const racedSession = await adapter.waitForSend(adapter.sessions.length);
  expect(adapter.sessions.at(-2)?.sent).toEqual([]);
  expect(racedSession.options.effort).toBe(host.repo.agent(racedAgentId)?.effort);
  expect(racedSession.options.effort).not.toBe(adapter.sessions.at(-2)?.options.effort);
  expect(racedSession.sent).toEqual([{ text: "Raced Turn 1 prompt", mentions: [] }]);
  racedSession.emit({ type: "text.done", key: "raced-1", text: "Raced Turn 1 done" });
  racedSession.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(racedAgentId)?.state).toBe("idle");
});

it("does not kill a brand-new 0-turn session when the CLI updates its own watched config during startup, and keeps lastSyncedTurnIndex=0 on pre-send session.ref", async () => {
  const codexHome = mkdtempSync(join(tmpdir(), "ramulus-codex-self-write-"));
  cleanup.push(() => rmSync(codexHome, { recursive: true, force: true }));
  const configPath = join(codexHome, "config.toml");
  writeFileSync(configPath, 'model = "gpt-6-luna"\n');

  const cfg = config();
  const adapter = createControlledAdapter("codex");
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  cleanup.push(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  let startCalls = 0;
  let resumeCalls = 0;
  const origStart = adapter.start;
  adapter.start = async (opts) => {
    startCalls++;
    // Simulate Codex writing workspace trust into `~/.codex/config.toml` during `thread/start`.
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8")}\n[projects."/ws/${startCalls}"]\ntrust_level = "trusted"\n`,
    );
    const s = (await origStart(opts)) as ControlledSession;
    // Emit `session.ref` immediately upon open (as real CodexSession does) before `send()`.
    const ref = s.nativeRef();
    if (ref) s.emit({ type: "session.ref", ref });
    return s;
  };
  adapter.resume = async (ref) => {
    resumeCalls++;
    throw new AgentError("session_expired", `Codex could not find native thread ${ref.nativeId}: no rollout found`);
  };

  const host = createHost(cfg, { adapters: [adapter], probeOnStart: false });
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal Workspace");
  const wsId = ws.id;

  const agentId = admitted(
    await executeCommand(host, {
      type: "agent.create",
      commandId: "create-self-write",
      workspaceId: wsId,
      executor: "codex",
      model: "auto/gpt-6-luna",
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "First turn after config self-write",
      mentions: [],
    }),
  );

  // Must deliver Turn 1 on the very first session without killing it or calling resume().
  const session = await adapter.waitForSend(1);
  expect(startCalls).toBe(1);
  expect(resumeCalls).toBe(0);
  expect(host.repo.agent(agentId)?.nativeSessions?.[0]?.lastSyncedTurnIndex).toBe(0);
  session.emit({ type: "text.done", key: "k1", text: "Delivered cleanly on Turn 1" });
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
});
