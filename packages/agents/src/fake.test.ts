import { describe, expect, it } from "vitest";
import { createFakeAdapter, fakeText } from "./fake.ts";
import { EventLog, startOptions } from "./testing/harness.ts";

const text = (t: string) => ({ text: t, mentions: [] });

describe("createFakeAdapter", () => {
  it("emits scripted events per turn and completes each turn", async () => {
    const adapter = createFakeAdapter({
      id: "fake",
      turns: [fakeText("t1", "hello world"), (input) => fakeText("t2", `echo ${input.text}`)],
    });
    const session = await adapter.start(startOptions("/w"));
    const events = new EventLog(session);
    expect(session.nativeRef()).toEqual({ executor: "fake", nativeId: "fake-1" });
    await session.send(text("a"));
    await events.waitFor("turn.done");
    expect(events.events.map((e) => e.type)).toEqual([
      "session.ref",
      "text.delta",
      "text.delta",
      "text.done",
      "turn.done",
    ]);
    await session.send(text("b"));
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("text.done").map((e) => e.text)).toEqual(["hello world", "echo b"]);
    expect(adapter.sessions[0]?.sent.map((i) => i.text)).toEqual(["a", "b"]);
  });

  it.each([
    ["allow", "allowed"],
    ["deny", "denied"],
  ])("round-trips a permission request answered %s", async (optionId, expected) => {
    const adapter = createFakeAdapter({
      turns: [
        [
          {
            kind: "permission",
            title: "Run ls",
            onAllow: fakeText("a", "allowed"),
            onDeny: fakeText("d", "denied"),
          },
        ],
      ],
    });
    const session = await adapter.start(startOptions("/w"));
    const events = new EventLog(session);
    await session.send(text("go"));
    const request = await events.waitFor("permission.requested");
    expect(request.options).toEqual([
      { id: "allow", label: "Allow once", kind: "allow_once" },
      { id: "deny", label: "Deny", kind: "reject_once" },
    ]);
    expect(request.riskView).toMatchObject({
      riskTier: "execute",
      actionKind: "run_command",
      cwd: "/w",
    });
    await session.answer(request.requestId, { kind: "permission", optionId });
    await events.waitFor("turn.done");
    expect(events.of("text.done")[0]?.text).toBe(expected);
    expect(adapter.sessions[0]?.answers).toEqual([
      { requestId: request.requestId, answer: { kind: "permission", optionId } },
    ]);
  });

  it("cancels a hanging turn and withdraws pending requests", async () => {
    const adapter = createFakeAdapter({
      turns: [[{ kind: "question", questions: [] }], [{ kind: "hang" }]],
    });
    const session = await adapter.start(startOptions("/w"));
    const events = new EventLog(session);
    await session.send(text("q"));
    const q = await events.waitFor("question.requested");
    await session.cancel();
    expect(await events.waitFor("request.cancelled")).toEqual({ type: "request.cancelled", requestId: q.requestId });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    await session.send(text("hang"));
    await session.cancel();
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("turn.done")[1]?.status).toBe("interrupted");
  });

  it("supports steer, crash and resume when scripted", async () => {
    const adapter = createFakeAdapter({
      capabilities: { steer: true },
      turns: [[{ kind: "sleep", ms: 20 }], [{ kind: "crash" }]],
    });
    const session = await adapter.resume({ executor: "fake", nativeId: "n-7" }, startOptions("/w"));
    const events = new EventLog(session);
    expect(session.nativeRef()?.nativeId).toBe("n-7");
    await session.send(text("one"));
    await session.steer?.(text("more"));
    await events.waitFor("turn.done");
    expect(adapter.sessions[0]?.steered.map((i) => i.text)).toEqual(["more"]);
    await session.send(text("two"));
    expect(await events.waitFor("error")).toMatchObject({ code: "transport_lost" });
    await events.waitEnd();
  });

  it("rejects unsupported permission modes and scripted start errors", async () => {
    const narrow = createFakeAdapter({ capabilities: { permissionModes: ["ask"] } });
    await expect(narrow.start(startOptions("/w", { permissionMode: "full" }))).rejects.toMatchObject({
      code: "unsupported",
    });
    const failing = createFakeAdapter({ startError: { code: "auth_required", message: "login" } });
    await expect(failing.start(startOptions("/w"))).rejects.toMatchObject({ code: "auth_required" });
    expect((await failing.probe()).status).toBe("ready");
  });

  it("records fork call options on FakeSession", async () => {
    const adapter = createFakeAdapter({
      capabilities: { fork: true, forkFromTurn: true, forkMaterialization: "eager" },
    });
    if (!adapter.fork) throw new Error("fake fork unavailable");
    const session = await adapter.fork(
      { executor: "fake", nativeId: "parent-1" },
      {
        ...startOptions("/w"),
        fromNativeTurnId: "turn-2",
        fromNativeEntryId: "entry-3",
        fromTurnIndex: 2,
        targetSessionId: "target-uuid-1",
      },
    );
    expect(session.nativeRef()).toEqual({ executor: "fake", nativeId: "target-uuid-1" });
    expect(adapter.sessions[0]?.forkedFrom).toEqual({ executor: "fake", nativeId: "parent-1" });
    expect(adapter.sessions[0]?.forkOptions).toEqual({
      fromNativeTurnId: "turn-2",
      fromNativeEntryId: "entry-3",
      fromTurnIndex: 2,
      targetSessionId: "target-uuid-1",
    });
  });
});
