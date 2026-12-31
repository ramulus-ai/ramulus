import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentFailure, type CommandOf, ComputerSession, Item } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { visibleLiveControls } from "../../computer/live-context.ts";
import { createHost } from "../../host.ts";
import { createControlledAdapter, fullCaps } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import { LivePacing } from "./live-pacing.ts";
import { RuntimeError } from "./runtime.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function open(home: string, executor = "fake") {
  const adapter = createControlledAdapter(executor, { ...fullCaps, imageInput: true });
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Live recovery test",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      runtime: { shutdownCancelTimeoutMs: 0 },
      autoResume: { mode: "aggressive", graceDelayMs: 60_000 },
    },
  );
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  return { host, adapter };
}

const image = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
async function fixture(executor = "fake", permissionMode: "ask" | "auto" | "read-only" = "ask") {
  const home = mkdtempSync(join(tmpdir(), "ramulus-live-recovery-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const { host, adapter } = await open(home, executor);
  const workspaceId = host.repo.workspaces().find((w) => w.role === "home")!.id;
  const first = await executeCommand(host, {
    type: "agent.create",
    commandId: "first",
    executor: adapter.id,
    workspaceId,
    text: "Ordinary first turn",
    model: null,
    effort: null,
    permissionMode,
    mentions: [],
    parentId: null,
  });
  const agentId = first.result!.agentId!;
  const session = await adapter.waitForSend(1);
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
  const frame = host.attachments.create(workspaceId, {
    kind: "image",
    name: "image.png",
    mime: "image/png",
    bytes: image,
    width: 1,
    height: 1,
  });
  const request = { text: "Review the first chart", mentions: [], attachments: [frame] };
  return { home, host, adapter, workspaceId, agentId, session, request };
}

function guard(context: string) {
  return { context, verify: vi.fn(), sent: vi.fn(), failed: vi.fn(), responded: vi.fn() };
}

describe("Live input isolation", () => {
  it("reserves a change and receipt for each native plan input without opening ordinary motion", () => {
    const pace = new LivePacing();
    pace.accepted(0, false);
    for (const step of [undefined, 0, -1, 1.5, 9]) expect(pace.planReady(step, false)).toBe(false);
    for (const step of [1, 2, 8]) {
      expect(pace.planReady(step, false)).toBe(true);
      expect(pace.planReady(step, false)).toBe(true);
      pace.accepted(step * 2, false, step);
      expect(pace.planReady(step, false)).toBe(false);
      expect(pace.planReady(step, true)).toBe(true);
      pace.accepted(step * 2 + 1, true, step);
      expect(pace.planReady(step, true)).toBe(false);
      expect(pace.ready(step * 2 + 2, false)).toBe(false);
    }
    expect(pace.planReady(3, false)).toBe(false);
    expect(pace.planReady(9, true)).toBe(false);
  });

  it("slows continuous changes without freezing long turns and prioritizes fresh action results", () => {
    const pace = new LivePacing();
    expect(pace.ready(0, false)).toBe(true);
    pace.accepted(0, false);
    expect(pace.ready(500, false)).toBe(false);
    expect(pace.ready(1500, false)).toBe(true);
    pace.accepted(1500, false);
    expect(pace.ready(3000, false)).toBe(false);
    expect(pace.ready(4500, false)).toBe(true);
    pace.accepted(4500, false);
    expect(pace.ready(4900, true)).toBe(true);
    pace.accepted(4900, true);
    expect(pace.ready(5300, true)).toBe(false);
    pace.progress();
    expect(pace.ready(5300, false)).toBe(true);
    for (let n = 1; n < 20; n++) {
      expect(pace.ready(4900 + n * 24000, false)).toBe(true);
      pace.accepted(4900 + n * 24000, false);
    }
  });

  it("keeps an unsent image in the conversation but never attaches it to an ordinary follow-up", async () => {
    const { host, agentId, session, request } = await fixture();
    const input = guard("Temporary Live context");
    input.verify.mockImplementation(() => {
      throw new RuntimeError("live_input_cancelled", "Sharing stopped");
    });
    const live = host.runtime.startTurn(agentId, request, { protectedInput: input });
    await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe("failed");
    const items = host.repo.itemsForTurns(agentId, [live.id], false);
    expect(Item.parse(items.find((i) => i.kind === "user_message"))).toMatchObject({
      computerLiveInput: true,
      text: request.text,
      attachments: [{ kind: "image" }],
    });
    expect(JSON.stringify(items)).not.toContain(input.context);
    expect(input.sent).not.toHaveBeenCalled();
    expect(input.failed).toHaveBeenCalledOnce();
    const next = { text: "Only answer this one", mentions: [] };
    host.runtime.startTurn(agentId, next);
    await expect.poll(() => session.sent.length).toBe(2);
    expect(session.sent[1]).toEqual(next);
  });

  it("retains the no-replay boundary in SQLite across a restart before dispatch", async () => {
    const { home, host, agentId, request } = await fixture();
    const live = host.runtime.startTurn(agentId, request, { protectedInput: guard("Private instructions") });
    await host.runtime.closeAll();
    await host.close();
    const reopened = await open(home);
    expect(reopened.host.repo.latestTurn(agentId)).toMatchObject({
      id: live.id,
      status: "interrupted",
      nativeDispatched: false,
    });
    expect(reopened.host.repo.itemsForTurns(agentId, [live.id], false)).toContainEqual(
      expect.objectContaining({ kind: "user_message", computerLiveInput: true }),
    );
    reopened.host.autoResume.onHostStarted();
    expect(reopened.host.repo.agent(agentId)?.autoResumeState ?? null).toBeNull();
    expect(reopened.adapter.sessions).toHaveLength(0);
    const next = { text: "Start a different request", mentions: [] };
    reopened.host.runtime.startTurn(agentId, next);
    expect((await reopened.adapter.waitForSend(1)).sent).toEqual([next]);
  });

  it("associates an in-flight original send and overlapping Live corrections with their own callbacks", async () => {
    const { host, agentId, session, request } = await fixture();
    const first = guard("A");
    let acknowledgeOriginal!: () => void;
    const original = new Promise<void>((resolve) => {
      acknowledgeOriginal = resolve;
    });
    const originalSend = vi.spyOn(session, "send").mockImplementationOnce(() => original);
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: first });
    await expect.poll(() => originalSend.mock.calls.length).toBe(1);
    const older = guard("B");
    const newer = guard("C");
    let rejectCorrection!: (error: Error) => void;
    const correction = new Promise<void>((_, reject) => {
      rejectCorrection = reject;
    });
    const steer = vi.spyOn(session, "steer").mockImplementationOnce(() => correction);
    const pending = host.runtime.steer(agentId, { ...request, text: "First correction" }, { protectedInput: older });
    await expect.poll(() => steer.mock.calls.length).toBe(1);
    const receipt = await host.runtime.steer(
      agentId,
      { ...request, text: "Second correction" },
      { protectedInput: newer },
    );
    expect(receipt).toEqual({ agentId, turnId: turn.id, itemId: expect.any(String) });
    expect(newer.sent).toHaveBeenCalledOnce();
    expect(first.sent).not.toHaveBeenCalled();
    acknowledgeOriginal();
    await expect.poll(() => first.sent.mock.calls.length).toBe(1);
    expect(newer.sent).toHaveBeenCalledOnce();
    rejectCorrection(new RuntimeError("unsupported", "Steer declined"));
    await expect(pending).rejects.toThrow("Steer declined");
    expect(older.failed).toHaveBeenCalledOnce();
    expect(older.sent).not.toHaveBeenCalled();
    session.emit({ type: "text.delta", key: "response", delta: "Done" });
    await expect.poll(() => newer.responded.mock.calls.length).toBe(1);
    expect(first.responded).not.toHaveBeenCalled();
    expect(older.responded).not.toHaveBeenCalled();
    const recorded = host.repo.itemsForTurns(agentId, [turn.id], false).filter((i) => i.kind === "user_message");
    expect(recorded.map((i) => i.computerLiveInput)).toEqual([true, true, true]);
  });

  async function liveCommandFixture(...args: Parameters<typeof fixture>) {
    const setup = await fixture(...args);
    const { host, workspaceId, agentId } = setup;
    const screen = ComputerSession.parse({
      id: "screen",
      targetId: "window",
      agentId,
      workspaceId,
      mode: "live",
      liveSubMode: "guide",
      state: "observing",
      target: {
        id: "window",
        kind: "window",
        label: "Chart",
        detail: null,
        appName: "Fixture",
        pid: 123,
        windowId: 100,
        displayId: null,
        bounds: { x: 0, y: 0, width: 20, height: 20 },
        spaceId: 1,
        onCurrentSpace: true,
        backgroundCapable: true,
        geometryEpoch: 1,
      },
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "none",
      qualityPreset: "auto",
      recordingPath: null,
      handoff: null,
      createdAt: 1,
      updatedAt: 1,
    });
    vi.spyOn(host.computer, "getSession").mockReturnValue(screen);
    vi.spyOn(host.computer, "beginStandardCorrection").mockReturnValue(new AbortController().signal);
    const onPreview = vi.fn();
    const capture = vi.spyOn(host.computer.liveRunner, "prepareAgentFrame").mockResolvedValue({
      watchButton: vi.fn(),
      joinControls: vi.fn(),
      joinReceipt: vi.fn(),
      prepareMoves: vi.fn(),
      joinMoves: vi.fn(),
      recheckPlanView: vi.fn(),
      preview: (_actor, submit, _id, options) => {
        onPreview(options);
        void submit();
      },
      describeView: () => ({
        mode: "guide",
        surface: "window",
        view: "changed",
        previousFrameSeq: 0,
        elapsedMs: 20,
        controls: { ageMs: 5, items: [{ role: "button", name: "Continue", center: [0.3, 0.5] }] },
      }),
      frame: {
        frameBase64: image.toString("base64"),
        mimeType: "image/png",
        width: 1,
        height: 1,
        anchor: { captureTsUs: 1, frameSeq: 1, geometryEpoch: 1, displayId: null },
      },
      assertCurrent: vi.fn(),
      instructions: undefined,
      accepted: vi.fn(),
      follow: vi.fn(),
      echoed: vi.fn(),
      failed: vi.fn(),
      responded: vi.fn(),
      timing: vi.fn(),
    });
    const cmd: CommandOf<"agent.send"> = {
      type: "agent.send",
      commandId: "live-correction",
      mode: "steer",
      agentId,
      text: "Review this chart",
      mentions: [],
      computerSessionId: screen.id,
      computerLiveRunId: "run",
    };
    return { ...setup, capture, cmd, onPreview };
  }

  it.each(["old text", " "])(
    "does not count the old message tail as a steer response (first delta %j)",
    async (delta) => {
      const { host, agentId, session, request } = await fixture();
      const first = guard("original");
      const second = guard("correction");
      host.runtime.startTurn(agentId, request, { protectedInput: first });
      await expect.poll(() => first.sent.mock.calls.length).toBe(1);
      session.emit({ type: "text.delta", key: "old", delta });
      await expect
        .poll(() => host.repo.items(agentId).some((i) => i.kind === "agent_message" && i.text === delta))
        .toBe(true);
      await host.runtime.steer(agentId, { text: "Change", mentions: [] }, { protectedInput: second });
      session.emit({ type: "text.delta", key: "old", delta: " tail" });
      session.emit({ type: "text.done", key: "old", text: "old text tail" });
      await expect
        .poll(() => host.repo.items(agentId).some((i) => i.kind === "agent_message" && i.text === "old text tail"))
        .toBe(true);
      expect(second.responded).not.toHaveBeenCalled();
      expect(first.responded).toHaveBeenCalledOnce();
      session.emit({ type: "text.done", key: "corrected", text: "new text" });
      await expect.poll(() => second.responded.mock.calls.length).toBe(1);
    },
  );

  it("projects only the latest native input boundary onto a new root message", async () => {
    const { host, agentId, session, request } = await fixture();
    const first = guard("original");
    const second = guard("correction");
    host.runtime.startTurn(agentId, request, { protectedInput: first });
    await expect.poll(() => first.sent.mock.calls.length).toBe(1);
    const steer = vi.spyOn(session, "steer");
    const receipt = await host.runtime.steer(agentId, { text: "Change", mentions: [] }, { protectedInput: second });
    const items = () => host.repo.itemsForTurns(agentId, [receipt!.turnId], false);
    const itemId = items().find((i) => i.kind === "user_message" && i.text === "Change")!.id;
    expect(receipt).toMatchObject({ itemId });
    expect(steer.mock.calls[0]?.[1]).toEqual({ inputItemId: itemId });
    session.emit({ type: "text.delta", key: "late", delta: "Old", afterInputId: null });
    session.emit({ type: "text.delta", key: "wrong", delta: "Ignored", afterInputId: "unrelated" });
    session.emit({ type: "text.delta", key: "fresh", delta: " ", afterInputId: itemId });
    const messages = () =>
      items()
        .filter((i) => i.kind === "agent_message")
        .sort((a, b) => a.order - b.order);
    await expect.poll(() => messages().length).toBe(3);
    expect(second.responded).not.toHaveBeenCalled();
    expect(messages().map((i) => Item.parse(i))).toMatchObject([
      { text: "Old" },
      { text: "Ignored" },
      { streaming: true, computerLiveInputId: itemId },
    ]);
    expect(
      messages()
        .slice(0, 2)
        .some((i) => i.computerLiveInputId),
    ).toBe(false);
    session.emit({ type: "text.delta", key: "fresh", delta: "Blue", afterInputId: itemId });
    session.emit({ type: "text.done", key: "fresh", text: "Blue", afterInputId: itemId });
    await expect.poll(() => messages().at(-1)?.streaming).toBe(false);
    expect(messages().at(-1)?.computerLiveInputId).toBe(itemId);
    expect(second.responded).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("times only the current native correction echo and its first linked nonblank root text", async () => {
    const { host, agentId, session, request } = await fixture();
    const start = guard("original");
    host.runtime.startTurn(agentId, request, { protectedInput: start });
    await expect.poll(() => start.sent.mock.calls.length).toBe(1);
    const timing = vi.fn();
    const correct = async (text: string) => {
      const receipt = await host.runtime.steer(
        agentId,
        { text, mentions: [] },
        { protectedInput: { ...guard(text), timing } },
      );
      return receipt!.itemId!;
    };
    const old = await correct("Left");
    const id = await correct("Right");
    const stages = () => timing.mock.calls.map(([stage]) => stage).filter((stage) => stage.startsWith("steer"));
    session.emit({ type: "turn.steerEcho", inputItemId: old });
    session.emit({ type: "turn.steerEcho", inputItemId: id });
    session.emit({ type: "turn.steerEcho", inputItemId: id });
    session.emit({ type: "reasoning.delta", key: "thinking", delta: "Thinking" });
    session.emit({ type: "text.delta", key: "stale", delta: "Left", afterInputId: old });
    session.emit({ type: "text.delta", key: "unlinked", delta: "Pending", afterInputId: null });
    session.emit({ type: "text.delta", key: "right", delta: " ", afterInputId: id });
    await expect
      .poll(() => host.repo.items(agentId).some((i) => i.kind === "agent_message" && i.text === " "))
      .toBe(true);
    expect(stages()).toEqual(["steerEcho"]);
    session.emit({ type: "text.delta", key: "right", delta: "Blue", afterInputId: id });
    session.emit({ type: "text.done", key: "right", text: "Blue", afterInputId: id });
    session.emit({ type: "text.done", key: "extra", text: "Done", afterInputId: id });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
    expect(stages()).toEqual(["steerEcho", "steerFirstText"]);
    expect(timing.mock.calls.every(([, ms]) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  });

  it("reports send, startup, and turn lifetime independently of native steer output", async () => {
    const { host, agentId, session, request } = await fixture();
    const timing = vi.fn();
    host.runtime.startTurn(agentId, request, { protectedInput: { ...guard("Initial"), timing } });
    await expect.poll(() => timing.mock.calls.some(([s]) => s === "nativeSend")).toBe(true);
    session.emit({ type: "text.delta", key: "a", delta: " " });
    session.emit({ type: "reasoning.delta", key: "r", delta: "internal" });
    await host.runtime.steer(
      agentId,
      { text: "Now", mentions: [] },
      { protectedInput: { ...guard("Correction"), timing } },
    );
    expect(timing.mock.calls.some(([s]) => s === "turnFirstText")).toBe(false);
    session.emit({ type: "text.done", key: "a", text: "A" });
    session.emit({ type: "text.done", key: "b", text: "B" });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
    expect(timing.mock.calls.map(([s]) => s).sort()).toEqual([
      "attachmentResolve",
      "attachmentResolve",
      "nativeSend",
      "nativeSteer",
      "sessionReady",
      "turnElapsed",
      "turnFirstText",
    ]);
    expect(timing.mock.calls.every(([, v]) => Number.isFinite(v) && v >= 0)).toBe(true);
  });

  it.each(["向下滚动", "往上滑一点", "向下滚动然后删除", "不要往下滑", "点击按钮", "请往上滚动。"])(
    "limits early local action to a single authorized direction in %s",
    async (text) => {
      const { host, cmd, session, agentId, onPreview } = await liveCommandFixture();
      const current = host.computer.getSession("screen");
      vi.mocked(host.computer.getSession).mockReturnValue({ ...current, liveSubMode: "act" });
      const run = vi.spyOn(host.computer, "executeLivePlan").mockResolvedValue({
        completedSteps: 1,
        results: [{ kind: "wheel", status: "sent" }],
        verificationPending: true,
      });
      const preview: typeof cmd = {
        ...cmd,
        text,
        computerLiveSpeechPhase: text === "请往上滚动。" ? "final" : "preview",
      };
      const receipt = await executeCommand(host, preview);
      expect(receipt.status).toBe("accepted");
      expect(await executeCommand(host, preview)).toEqual(receipt);
      await vi.waitFor(() => expect(session.sent.length).toBe(2));
      const dy = text === "向下滚动" ? 100 : text === "往上滑一点" || text === "请往上滚动。" ? -100 : null;
      expect(vi.mocked(host.computer.liveRunner.prepareAgentFrame).mock.calls.at(-1)?.[4]).toBe("normal");
      expect(vi.mocked(host.computer.liveRunner.prepareAgentFrame).mock.calls.at(-1)?.[5]).toBe(preview.commandId);
      if (dy === null) expect(run).not.toHaveBeenCalled();
      else {
        expect(onPreview).toHaveBeenCalledWith(
          expect.objectContaining({ provisionalWheel: preview.computerLiveSpeechPhase === "preview" }),
        );
        expect(run).toHaveBeenCalledOnce();
        const digest = host.repo.receiptBinding(preview.commandId)?.digest;
        expect(digest).toMatch(/^[a-f0-9]{64}$/u);
        expect(run.mock.calls[0]?.[1]).toMatchObject({
          liveRunId: "run",
          observedFrameSeq: 1,
          planId: `speech-${digest}`,
          steps: [{ kind: "wheel", dy }],
        });
        expect(run.mock.calls[0]?.[2]).toMatchObject({ kind: "agent", agentPrincipal: { agentId } });
        expect(session.sent[1]?.text).toContain("Do not dispatch another action");
        expect(session.sent[1]?.text).toContain("Do not use tools");
        expect(session.sent[1]?.text).not.toContain("$RAMULUS_CLI_BIN");
        expect(session.sent[1]?.text).not.toContain("replan only the affected step");
      }
    },
  );

  it.each([
    ["请你帮我往 下 滚动一下吧", "preview", "enabled", "wheel"],
    ["请点击设置按钮。", "final", "enabled", "click_control"],
    ["点击设置", "preview", "enabled", null],
    ["点击设置", "final", "disabled", null],
    ["点击设置", "final", "unknown", null],
    ["点击设置", "final", "duplicate", null],
    ["点击支付", "final", "enabled", null],
    ["告诉我怎么点击设置", "final", "enabled", null],
    ["点击设置然后确认", "final", "enabled", null],
  ] as const)("checks %s against the %s and %s control state", async (text, phase, state, kind) => {
    const { host, cmd, session, capture } = await liveCommandFixture();
    const current = host.computer.getSession("screen");
    vi.mocked(host.computer.getSession).mockReturnValue({ ...current, liveSubMode: "act" });
    const base = await capture.getMockImplementation()!("screen", "run", "operator");
    const button = {
      role: "button",
      name: text === "点击支付" ? "支付" : "设置",
      center: [0.3, 0.5] as [number, number],
      ...(state === "unknown" ? {} : { enabled: state !== "disabled" }),
    };
    capture.mockResolvedValue({
      ...base,
      describeView: () => ({
        ...base.describeView(),
        mode: "act",
        controls: { ageMs: 5, items: state === "duplicate" ? [button, button] : [button] },
      }),
    });
    const run = vi.spyOn(host.computer, "executeLivePlan").mockResolvedValue({
      completedSteps: 1,
      results: [{ kind: kind ?? "unexpected", status: "sent" }],
      verificationPending: true,
    });
    const input = { ...cmd, text, computerLiveSpeechPhase: phase };
    const receipt = await executeCommand(host, input);
    expect(receipt.status).toBe("accepted");
    expect(await executeCommand(host, input)).toEqual(receipt);
    await vi.waitFor(() => expect(session.sent.length).toBe(2));
    if (kind) {
      expect(run).toHaveBeenCalledOnce();
      const step = kind === "wheel" ? { kind, dy: 100 } : { kind, role: "button", name: "设置" };
      expect(run.mock.calls[0]?.[1].steps).toMatchObject([step]);
      expect(session.sent[1]?.text).toContain("Do not dispatch another action");
    } else {
      expect(run).not.toHaveBeenCalled();
      expect(session.sent[1]?.text).not.toContain("The Host owns this single");
    }
  });

  it.each([
    ["codex", "preview", "请向上滚动", true, true],
    ["pi", "final", "往上滑一点", true, true],
    ["codex", "preview", "请向上滚动", false, false],
    ["codex", "final", "不要往上滑", true, false],
  ] as const)(
    "binds one opening speech receipt to %s %s %s (follow %s)",
    async (executor, phase, text, follow, joins) => {
      const { host, cmd, session, capture } = await liveCommandFixture(executor, "auto");
      const current = host.computer.getSession("screen");
      vi.mocked(host.computer.getSession).mockReturnValue({ ...current, liveSubMode: "act" });
      const base = await capture.getMockImplementation()!("screen", "run", "operator");
      capture.mockResolvedValue({
        ...base,
        instructions: "Report the new value after scrolling.",
        accepted: (_signal, _commandId, _waitForEcho, onCurrent) => onCurrent?.(),
      });
      const run = vi.spyOn(host.computer, "executeLivePlan").mockResolvedValue({
        completedSteps: 1,
        results: [{ kind: "wheel", status: "sent" }],
        verificationPending: true,
      });
      const dispatch = vi.spyOn(session, "send");
      const input = { ...cmd, text, computerLiveSpeechPhase: phase, computerLiveFollow: follow };
      const receipt = await executeCommand(host, input);
      expect(receipt.status).toBe("accepted");
      expect(await executeCommand(host, input)).toEqual(receipt);
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
      expect(capture.mock.calls.at(-1)?.slice(4)).toEqual([joins ? "speech-wheel" : "normal", input.commandId]);
      const opening = dispatch.mock.calls[0]?.[2];
      const items = () =>
        host.repo.itemsForTurns(cmd.agentId, [receipt.result!.turnId!], false).filter((i) => i.kind === "user_message");
      expect(items()[0]).toMatchObject({ attachments: [{ kind: "image" }] });
      if (joins) {
        expect(dispatch.mock.calls[0]?.[0].attachments).toBeUndefined();
        expect(session.sent.at(-1)?.text).not.toContain("Continue");
        expect(opening).toEqual(expect.any(Function));
        await opening?.();
        expect(base.joinReceipt).toHaveBeenCalledWith(cmd.agentId, "speech");
        expect(run).toHaveBeenCalledOnce();
        const steer = { ...input, commandId: "revise-speech", text: "请向下滚动" };
        const update = await executeCommand(host, steer);
        expect(update.status).toBe("accepted");
        expect(await executeCommand(host, steer)).toEqual(update);
        expect(session.steered).toHaveLength(1);
        expect(session.steered[0]?.attachments).toBeUndefined();
        expect(items()[1]).toMatchObject({ attachments: [{ kind: "image" }] });
        expect(run).toHaveBeenCalledTimes(2);
        expect(base.joinReceipt).toHaveBeenCalledOnce();
      } else {
        expect(opening).toBeUndefined();
        expect(dispatch.mock.calls[0]?.[0].attachments).toHaveLength(1);
      }
    },
  );

  it.each([
    "capture",
    "save",
    "horizontal",
    "preview",
    "interrupted",
    "failed",
    "stopped",
    "superseded",
    "same",
    "axis",
    "final first",
    "typed",
    "other session",
    "other run",
    "newer",
    "newer completed",
    "changed window",
  ])("binds an unsent speech reversal when its preview ends before admission (%s)", async (phase) => {
    const { host, cmd, session, capture, agentId, request } = await liveCommandFixture(
      phase === "horizontal" ? "pi" : "codex",
      "auto",
    );
    const screen = { ...host.computer.getSession("screen"), liveSubMode: "act" as const };
    vi.mocked(host.computer.getSession).mockReturnValue(screen);
    const stop = new AbortController();
    vi.mocked(host.computer.beginStandardCorrection).mockReturnValue(stop.signal);
    const frame = await capture.getMockImplementation()!("screen", "run", "operator");
    capture.mockResolvedValue(frame);
    const run = vi.spyOn(host.computer, "executeLivePlan").mockResolvedValue({
      completedSteps: 1,
      results: [{ kind: "wheel", status: "sent" }],
      verificationPending: true,
    });
    const send = vi.spyOn(session, "send");
    const horizontal = phase === "horizontal";
    const first: CommandOf<"agent.send"> = {
      ...cmd,
      text: horizontal ? "往左滚" : "往下滚",
      computerLiveFollow: true,
      computerLiveSpeechPhase: phase === "final first" ? "final" : "preview",
    };
    const original = await executeCommand(host, first);
    expect(original.status).toBe("accepted");
    await expect.poll(() => vi.mocked(frame.accepted).mock.calls.length).toBe(1);
    expect(run).toHaveBeenCalledOnce();
    const reversal: CommandOf<"agent.send"> = {
      ...first,
      commandId: "reverse",
      text: phase === "same" ? "请往下滚" : horizontal || phase === "axis" ? "往右滚" : "往上滚动",
      computerLiveSpeechPhase: phase === "preview" ? "preview" : "final",
      ...(phase === "other session" ? { computerSessionId: "elsewhere" } : {}),
      ...(phase === "other run" ? { computerLiveRunId: "elsewhere" } : {}),
    };
    if (phase === "typed") delete reversal.computerLiveSpeechPhase;
    const entered = hold(),
      gate = hold();
    if (phase === "save") {
      const save = host.attachments.createAsync.bind(host.attachments);
      vi.spyOn(host.attachments, "createAsync").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await gate.promise;
        return save(...args);
      });
    } else {
      capture.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return frame;
      });
    }
    const pending = executeCommand(host, reversal);
    try {
      await entered.promise;
      const status = phase === "interrupted" || phase === "failed" ? phase : "completed";
      session.emit({ type: "turn.done", status, message: null });
      await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe(status);
      if (phase === "stopped") stop.abort();
      if (phase === "superseded")
        vi.mocked(frame.assertCurrent).mockImplementation((signal?: AbortSignal) => {
          if (signal) throw new RuntimeError("live_input_cancelled", "New correction");
        });
      if (phase === "changed window")
        vi.mocked(host.computer.getSession).mockReturnValue({ ...screen, targetId: "other" });
      if (phase === "newer" || phase === "newer completed") {
        host.runtime.startTurn(agentId, request);
        await expect.poll(() => send.mock.calls.length).toBe(2);
        if (phase === "newer completed") {
          session.emit({ type: "turn.done", status: "completed", message: null });
          await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
        }
      }
    } finally {
      gate.resolve();
    }
    const receipt = await pending;
    expect(await executeCommand(host, reversal)).toEqual(receipt);
    expect(session.steered).toHaveLength(0);
    if (!["capture", "save", "horizontal", "preview"].includes(phase)) {
      expect(receipt.status).toBe("rejected");
      expect(run).toHaveBeenCalledOnce();
      return;
    }
    expect(receipt.status).toBe("accepted");
    expect(receipt.result?.turnId).toBeTruthy();
    expect(receipt.result?.turnId).not.toBe(original.result?.turnId);
    expect(frame.assertCurrent).toHaveBeenCalledWith(stop.signal);
    await expect.poll(() => send.mock.calls.length).toBe(2);
    expect(send.mock.calls[1]?.[0].attachments).toBeUndefined();
    const opening = send.mock.calls[1]?.[2];
    expect(opening).toBeTypeOf("function");
    await opening?.();
    expect(frame.joinReceipt).toHaveBeenCalledWith(agentId, "speech");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[1].steps).toMatchObject([
      horizontal ? { kind: "wheel", dx: 100 } : { kind: "wheel", dy: -100 },
    ]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
    const next = await executeCommand(host, { ...first, commandId: "next-utterance" });
    expect(next.status).toBe("accepted");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["点击设置按钮", "auto", true, undefined, "click_control"],
    ["往下滚一下", "auto", true, undefined, "wheel"],
    ["不要点击设置", "auto", true, undefined, null],
    ["点击设置，然后删除", "auto", true, undefined, null],
    ["点击设置", "auto", true, "Ask me first", null],
    ["点击设置", "auto", false, undefined, null],
    ["点击设置", "ask", true, undefined, null],
    ["点击设置", "read-only", true, undefined, null],
  ] as const)(
    "limits standalone operator input %s to continuous auto Act (%s, %s, %s)",
    async (text, mode, follow, instructions, kind) => {
      const { host, cmd, session, capture } = await liveCommandFixture("pi", mode);
      const current = host.computer.getSession("screen");
      vi.mocked(host.computer.getSession).mockReturnValue({ ...current, liveSubMode: "act" });
      const base = await capture.getMockImplementation()!("screen", "run", "operator");
      capture.mockResolvedValue({
        ...base,
        instructions,
        describeView: () => ({
          ...base.describeView(),
          mode: "act",
          controls: { ageMs: 5, items: [{ role: "button", name: "设置", center: [0.3, 0.5], enabled: true }] },
        }),
      });
      const run = vi.spyOn(host.computer, "executeLivePlan").mockResolvedValue({
        completedSteps: 1,
        results: [{ kind: kind ?? "unexpected", status: "sent" }],
        verificationPending: true,
      });
      const dispatch = vi.spyOn(session, "send");
      const input = { ...cmd, text, computerLiveFollow: follow };
      const receipt = await executeCommand(host, input);
      expect(receipt.status).toBe("accepted");
      expect(await executeCommand(host, input)).toEqual(receipt);
      await vi.waitFor(() => expect(session.sent.length).toBe(2));
      expect(run).toHaveBeenCalledTimes(kind ? 1 : 0);
      const opening = dispatch.mock.calls[0]?.[2];
      if (kind) {
        expect(opening).toEqual(expect.any(Function));
        await opening?.();
        expect(base.joinReceipt).toHaveBeenCalledWith(cmd.agentId);
        expect(run.mock.calls[0]?.[1].steps).toMatchObject([{ kind }]);
        expect(session.sent[1]?.text).toContain("Do not dispatch another action");
        expect(session.sent[1]?.text).not.toContain("ramulus_live_plan");
      } else {
        expect(opening).toBeUndefined();
        expect(session.sent[1]?.text).not.toContain("The Host owns this single");
      }
    },
  );

  it.each([
    ["先点击左边，等待右边按钮变为可用，再点击右边", "normal", true],
    ["Click Left, wait for 右边 to become enabled, then click 右边", "normal", true],
    ["请按顺序操作。先点击一次左边按钮，等待 右边 按钮变为可用（上限五秒），再点击一次 右边。", "normal", true],
    ["请先点击左边，等待右边按钮可用，再点击右边。", "normal", true],
    ["点击左边，等待右边按钮可用（上限一秒），再点击右边", "normal", true],
    ["点击左边，等待右边按钮可用，别点击右边", "normal", false],
    ["请不要点击左边，等待右边按钮可用，再点击右边", "normal", false],
    ["Click Left, wait until 右边 is enabled, then click Left", "normal", false],
    ["点击左边，等待右边可用，再点击右边菜单", "normal", false],
    ["等待左边启用，点击左边，等待右边可用，再点击右边", "normal", false],
    ["Click Left, wait until 右边 is enabled, then click 右边", "normal", true],
    ["等待右边按钮可用，再点击右边", "normal", false],
    ["请点击左边，等待右边按钮变为可用", "normal", false],
    ["点击左边，等待右边按钮可用，再点击右边", "already enabled", false],
    ["点击左边，等待右边按钮可用，再点击右边", "first missing", false],
    ["点击左边，等待右边按钮可用，再点击右边", "first duplicate", false],
    ["点击左边，等待右边按钮可用，再点击右边，打开日志", "plan", "defer"],
    ["先阅读说明。点击左边，等待右边按钮可用，再点击右边", "plan", "defer"],
    ["点击左边，等待右边按钮可用（需先确认），再点击右边", "plan", "defer"],
    ["Click Left, wait until 右边 is enabled, then click 右边. Open the log.", "plan", "defer"],
    ["点击左边，等待右边按钮可用，再点击右边", "duplicate", false],
    ["点击左边，等待右边按钮可用，再点击右边", "speech", false],
    ["先选择左边。第二步等待右边可用。然后点右边。", "plan", "defer"],
    ["点击左边，等待右边按钮可用，再点击右边", "spoken plan", "defer"],
    ["点击左边，等待右边按钮可用，再点击右边", "preview", false],
    ["打开左边", "plan", false],
    ["请在 右边 按钮可用后按其名称点击一次。只调用一次。", "activation", false],
    ["等到右边按钮启用后点击它", "activation", false],
    ["Click the 右边 button when it becomes enabled.", "activation", false],
    ["在右边按钮可用后点击。不要点击", "normal", false],
    ["在右边按钮可用后点击", "preview", false],
    ["在右边按钮可用后点击", "ordinary", false],
    ["点击左边，等待右边按钮可用，再点击右边", "ordinary", false],
    ["点击左边，等待右边按钮可用，再点击右边", "unscoped", false],
  ] as const)(
    "binds the upcoming button to the original protected Pi request (%s, %s)",
    async (text, state, enabled) => {
      const { host, cmd, session, capture } = await liveCommandFixture("pi", "auto");
      const current = host.computer.getSession("screen");
      vi.mocked(host.computer.getSession).mockReturnValue({
        ...current,
        liveSubMode: "act",
        ...(state === "unscoped" ? {} : { isolationMode: "background_only" as const }),
      });
      const base = await capture.getMockImplementation()!("screen", "run", "operator");
      const next = {
        role: "button",
        name: "右边",
        enabled: state === "already enabled",
        center: [0.73, 0.5] as [number, number],
      };
      const items = [next];
      const first = { ...next, name: text.includes("Left") ? "Left" : "左边", enabled: true };
      if (enabled === true || state === "duplicate" || state === "already enabled") items.push(first);
      if (state === "duplicate") items.push(next);
      if (state === "first duplicate") items.push(first, first);
      if (["plan", "spoken plan", "preview"].includes(state)) items.push({ ...next, name: "左边", enabled: true });
      capture.mockResolvedValue({
        ...base,
        describeView: () => ({
          ...base.describeView(),
          mode: "act",
          controls: { ageMs: 5, items },
        }),
      });
      const send = vi.spyOn(session, "send");
      const receipt = await executeCommand(host, {
        ...cmd,
        text,
        computerLiveFollow: state !== "ordinary",
        ...(state === "speech" || state === "spoken plan"
          ? { computerLiveSpeechPhase: "final" as const }
          : state === "preview"
            ? { computerLiveSpeechPhase: "preview" as const }
            : {}),
      });
      expect(receipt.status).toBe("accepted");
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      const plan = send.mock.calls[0]?.[1];
      if (
        state === "normal" ||
        state === "plan" ||
        state === "spoken plan" ||
        state === "preview" ||
        state === "unscoped" ||
        state === "ordinary"
      ) {
        expect(capture.mock.calls.at(-1)?.[4]).toBe(state === "normal" && enabled === true ? "confirm" : "normal");
      }
      if (state === "activation") expect(base.watchButton).toHaveBeenCalledWith(plan?.request.planId, "右边", items);
      else expect(base.watchButton).not.toHaveBeenCalled();
      if (enabled) {
        expect(plan?.upcomingWait).toEqual({
          ...(enabled === "defer" ? {} : { index: 0 }),
          ...(enabled === true && !text.includes("上限") ? { firstIndex: 1 } : {}),
          viewDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(JSON.stringify(plan?.upcomingWait)).not.toContain("右边");
        if (enabled !== "defer") {
          expect(session.sent.at(-1)?.text).toContain("click_control, wait_control and click_control");
          expect(session.sent.at(-1)?.text).toContain(
            text.includes("上限") ? "ramulus_live_plan" : "ramulus_live_click_wait_click",
          );
          expect(session.sent.at(-1)?.text).not.toContain("computer live plan");
        } else expect(session.sent.at(-1)?.text).not.toContain("click_control, wait_control and click_control");
      } else expect(plan?.upcomingWait).toBeUndefined();
    },
  );

  it.each([
    "pi",
    "codex",
    "english",
    "stopped",
    "unavailable",
    "click",
    "negated",
    "conditional",
    "repeated",
    "question",
    "custom",
    "preview",
    "speech",
    "ask",
    "read-only",
    "ordinary",
    "guide",
    "unscoped",
    "short list",
  ])("admits one durable, typed operator movement list (%s)", async (state) => {
    const { host, cmd, session, capture } = await liveCommandFixture(
      state === "codex" ? "codex" : "pi",
      state === "ask" || state === "read-only" ? state : "auto",
    );
    const original = host.computer.getSession("screen");
    vi.mocked(host.computer.getSession).mockReturnValue({
      ...original,
      liveSubMode: state === "guide" ? "guide" : "act",
      ...(state === "unscoped" ? {} : { isolationMode: "background_only" as const }),
    });
    const base = await capture.getMockImplementation()!("screen", "run", "operator");
    const steps = [0.25, 0.75].map((nx) => ({ kind: "pointer_move" as const, nx, ny: 0.5 }));
    const prepareMoves = vi.fn(() => (state === "unavailable" ? undefined : { steps, prepare: vi.fn() }));
    const receipt = {
      completedSteps: state === "stopped" ? 1 : 2,
      verificationPending: true,
      results: steps.slice(0, state === "stopped" ? 1 : 2).map(({ kind }) => ({ kind, status: "sent" as const })),
      ...(state === "stopped" ? { stopped: "stale_frame_nack" } : {}),
    };
    const joinMoves = vi.fn(async () => receipt);
    capture.mockResolvedValue({
      ...base,
      prepareMoves,
      joinMoves,
      instructions: state === "custom" ? "Ask me before every move." : undefined,
    });
    const run = vi.spyOn(host.computer, "executeLivePlan").mockResolvedValue(receipt);
    const send = vi.spyOn(session, "send");
    const normal = "请先把鼠标指针移到 Left 按钮中心，再移到 Right 按钮中心。";
    const cases: Record<string, string> = {
      english: "Move the pointer to the center of the Left button, then move it to the center of the Right button.",
      click: normal.replace("。", "，最后点击 Right 按钮一次。"),
      negated: `不要${normal}`,
      conditional: `如果可以，${normal}`,
      repeated: normal.replace("Right", "Left"),
      question: normal.replace("。", "？"),
      "short list": "依次指向 Left、Right",
    };
    const input = {
      ...cmd,
      text: cases[state] ?? normal,
      computerLiveFollow: state !== "ordinary",
      ...(state === "speech"
        ? { computerLiveSpeechPhase: "final" as const }
        : state === "preview"
          ? { computerLiveSpeechPhase: "preview" as const }
          : {}),
    };
    const first = await executeCommand(host, input);
    expect(first.status).toBe("accepted");
    expect(await executeCommand(host, input)).toEqual(first);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const eligible = ["pi", "english", "codex", "stopped"].includes(state);
    expect(run).toHaveBeenCalledTimes(eligible ? 1 : 0);
    expect(prepareMoves).toHaveBeenCalledTimes(eligible || state === "unavailable" ? 1 : 0);
    expect(joinMoves).toHaveBeenCalledTimes(eligible ? 1 : 0);
    if (!eligible) return;
    const digest = host.repo.receiptBinding(input.commandId)?.digest;
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(run.mock.calls[0]?.[1]).toMatchObject({
      steps,
      planId: `operator-${digest}`,
    });
    expect(send.mock.calls[0]?.[1]).toBeUndefined();
    const text = send.mock.calls[0]?.[0].text;
    expect(text).toContain(JSON.stringify(receipt));
    expect(text).not.toContain("$RAMULUS_CLI_BIN");
    expect(text).not.toContain("ramulus_live_point");
  });

  it.each([
    ["请依次用鼠标指向：右边、左边。只移动，不要点击。", "valid", [0, 1]],
    ["Point to Left, then Right in order.", "english", [1, 0]],
    ["依次指向左边、右边", "valid", [1, 0]],
    ["请用鼠标依次指向左边、右边。只移动，不要点击。", "valid", [1, 0]],
    ["请用鼠标依次指向左边、右边。再点击左边。", "valid", undefined],
    ["请用鼠标依次指向左边、右边", "preview", undefined],
    ["依次指向左边、右边", "duplicate", undefined],
    ["依次指向左边、右边", "disabled", undefined],
    ["依次指向左边、右边", "preview", undefined],
    ["依次指向左边、右边", "speech", undefined],
    ["依次指向左边、右边", "ordinary", undefined],
    ["依次指向左边、右边", "unscoped", undefined],
    ["依次指向左边、右边，再点击", "valid", undefined],
    ["依次指向左边、左边", "valid", undefined],
    ["依次指向左边、其他", "valid", undefined],
    ["依次指向左边、右边。改为右边", "valid", undefined],
    ["不要依次指向左边、右边", "valid", undefined],
    ["依次指向左边、右边？", "valid", undefined],
    ["依次指向左边、右边。再滚动", "valid", undefined],
    ["How do I point at Left, Right?", "english", undefined],
    ["点击左边和右边", "valid", undefined],
  ] as const)(
    "stages only the indices of explicitly ordered visible buttons (%s, %s)",
    async (text, state, indices) => {
      const { host, cmd, session, capture } = await liveCommandFixture("pi", "auto");
      const current = host.computer.getSession("screen");
      vi.mocked(host.computer.getSession).mockReturnValue({
        ...current,
        liveSubMode: "act",
        ...(state === "unscoped" ? {} : { isolationMode: "background_only" as const }),
      });
      const base = await capture.getMockImplementation()!("screen", "run", "operator");
      const items = (state === "english" ? ["Right", "Left"] : ["右边", "左边"]).map((name, i) => ({
        name,
        role: "button",
        enabled: state !== "disabled" || i === 0,
        center: [i ? 0.25 : 0.75, 0.5] as [number, number],
      }));
      if (state === "duplicate") items.push(items[0]!);
      capture.mockResolvedValue({
        ...base,
        describeView: () => ({ ...base.describeView(), mode: "act", controls: { ageMs: 5, items } }),
      });
      const send = vi.spyOn(session, "send");
      const receipt = await executeCommand(host, {
        ...cmd,
        text,
        computerLiveFollow: state !== "ordinary",
        ...(state === "speech"
          ? { computerLiveSpeechPhase: "final" as const }
          : state === "preview"
            ? { computerLiveSpeechPhase: "preview" as const }
            : {}),
      });
      expect(receipt.status).toBe("accepted");
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      const plan = send.mock.calls[0]?.[1];
      if (indices) {
        expect(plan?.upcomingPoints).toEqual({ indices, viewDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(plan?.upcomingWait).toBeUndefined();
      } else expect(plan?.upcomingPoints).toBeUndefined();
    },
  );

  it.each([
    ["请用鼠标依次指向窗口里的六个按钮，上排从左到右，然后下排从右到左。只移动，不要点击。", "ok", [1, 4, 3, 2, 5, 0]],
    ["依次指向6个按钮，下行从左到右，再上行从右到左", "ok", [0, 5, 2, 3, 4, 1]],
    [
      "Point at the six buttons, bottom row right to left, then top row left to right. Do not click.",
      "ok",
      [2, 5, 0, 1, 4, 3],
    ],
    [
      "Point to 6 buttons, right column from top to bottom, then left column from bottom to top.",
      "columns",
      [0, 5, 2, 3, 4, 1],
    ],
    ["依次指向六个按钮，左列从上到下，然后右列从下到上", "columns", [1, 4, 3, 2, 5, 0]],
    [
      "请用鼠标依次指向窗口里所有的按钮，先从左到右移过上面一排，再从右到左移过下面一排。只移动，不要点击。",
      "ok",
      [1, 4, 3, 2, 5, 0],
    ],
    ["依次指向全部按钮，先从右到左经过下排，再从左到右经过上排", "ok", [2, 5, 0, 1, 4, 3]],
    ["依次指向窗口中的所有按钮，右列从下到上，然后左列从上到下", "columns", [2, 5, 0, 1, 4, 3]],
    ["依次指向所有按钮，先从上到下移过左边一列，然后从下到上移过右边一列", "columns", [1, 4, 3, 2, 5, 0]],
    [
      "Point at all the buttons in the window, bottom row right to left, then top row left to right.",
      "ok",
      [2, 5, 0, 1, 4, 3],
    ],
    ["Point to all buttons, top row left to right, then bottom row right to left.", "ok", [1, 4, 3, 2, 5, 0]],
    [
      "Point at all buttons, first from left to right across the top row, then from right to left across the bottom row.",
      "ok",
      [1, 4, 3, 2, 5, 0],
    ],
    [
      "Point at all buttons, first from top to bottom across the top row, then bottom row left to right.",
      "ok",
      undefined,
    ],
    ["依次指向窗口里的按钮，上排从左到右，下排从右到左", "ok", undefined],
    ["依次指向所有按钮，先从左到右移过上排，改成从右到左移过下排", "ok", undefined],
    ["依次指向所有按钮，先从左到右移过上排，再从上到下移过下排", "ok", undefined],
    ["依次指向所有按钮，先从左到右移过上排，再从右到左移过下面一排，然后单击", "ok", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "disabled", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "duplicate", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "overlap", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "truncated", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "missing bounds", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "clipped", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "extra", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "speech", undefined],
    ["依次指向所有按钮，上排从左到右，下排从右到左", "instructions", undefined],
    ["Point at all buttons except Archive, top row left to right, bottom row right to left", "ok", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "disabled", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "duplicate", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "unknown", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "overlap", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "extra", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "truncated", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "offset", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "speech", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左", "instructions", undefined],
    ["依次指向六个按钮，上排从左到右，上排从右到左", "ok", undefined],
    ["依次指向六个按钮，上排从左到右，先下排从右到左", "ok", undefined],
    ["依次指向六个按钮，上排从左到右，下排从左到左", "ok", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左，然后点击", "ok", undefined],
    ["依次指向六个按钮，上排从左到右，改为下排从右到左", "ok", undefined],
    ["依次指向六个按钮，上排从左到右，下排从右到左？", "ok", undefined],
    ["别依次指向六个按钮，上排从左到右，下排从右到左", "ok", undefined],
    ["依次指向八个按钮，上排从左到右，下排从右到左", "ok", undefined],
  ] as const)("binds only an unambiguous traversal of the whole button grid (%s, %s)", async (text, state, order) => {
    const { host, cmd, session, capture } = await liveCommandFixture("pi", "auto");
    const current = host.computer.getSession("screen");
    vi.mocked(host.computer.getSession).mockReturnValue({
      ...current,
      liveSubMode: "act",
      isolationMode: "background_only",
    });
    const base = await capture.getMockImplementation()!("screen", "run", "operator");
    // The AX order differs from the two visual axes. A native title-bar
    // button is not a content cell, but extra application buttons matter.
    const rows = [3, 0, 5, 2, 1, 4].map((cell, i) => {
      const x = 0.1 + (cell % 3) * 0.3;
      const y = 0.25 + Math.floor(cell / 3) * 0.4;
      return {
        role: "AXButton",
        title: state === "duplicate" && !i ? "B1" : `B${cell}`,
        nx: state === "columns" ? y : x,
        ny: state === "columns" ? x : state === "offset" && !i ? y + 0.01 : y,
        nw: 0.12,
        nh: 0.12,
        enabled: i === 0 && state === "unknown" ? undefined : i !== 0 || state !== "disabled",
      };
    });
    const chrome = { role: "AXButton", subrole: "AXCloseButton", nx: 0, ny: 0, nw: 0.1, nh: 0.1, enabled: true };
    const items = visibleLiveControls(
      [
        ...rows,
        state === "extra" ? { ...chrome, subrole: undefined, title: "Extra" } : chrome,
        ...(state === "missing bounds" ? [{ role: "AXButton", title: "Unknown" }] : []),
        ...(state === "clipped" ? [{ ...chrome, subrole: undefined, title: "Partly visible", nx: 0.95 }] : []),
        ...(state === "overlap" ? [{ ...rows[0], role: "AXTextField" }] : []),
      ],
      current.target.bounds,
      state === "truncated",
    );
    capture.mockResolvedValue({
      ...base,
      instructions: state === "instructions" ? "Ask before pointing." : undefined,
      describeView: () => ({ ...base.describeView(), mode: "act", controls: { ageMs: 5, items } }),
    });
    const send = vi.spyOn(session, "send");
    const receipt = await executeCommand(host, {
      ...cmd,
      text,
      computerLiveFollow: true,
      ...(state === "speech" ? { computerLiveSpeechPhase: "final" as const } : {}),
    });
    expect(receipt.status).toBe("accepted");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const [input, plan] = send.mock.calls[0]!;
    expect(base.prepareMoves).not.toHaveBeenCalled();
    expect(base.watchButton).not.toHaveBeenCalled();
    if (!order) return expect(plan?.upcomingPoints).toBeUndefined();
    const view = input.text.split("\n").find((line) => line.startsWith('{"sessionId":"screen"'))!;
    expect(plan?.upcomingPoints).toEqual({
      indices: order,
      viewDigest: createHash("sha256").update(view).digest("hex"),
    });
    expect(plan?.upcomingWait).toBeUndefined();
  });

  it.each([
    ["point", "ready"],
    ["point", "slow"],
    ["point", "changed"],
    ["spatial", "ready"],
    ["spatial", "slow"],
    ["spatial", "changed"],
    ["descriptions", "slow"],
    ["wait", "ready"],
    ["wait", "slow"],
    ["wait", "changed"],
    ["inferred", "slow"],
  ] as const)("binds the Pi %s request and projection to the same unsent view (%s)", async (kind, state) => {
    const { host, adapter, capture, workspaceId } = await liveCommandFixture("pi", "auto");
    const screen = host.computer.getSession("screen");
    vi.mocked(host.computer.getSession).mockReturnValue({
      ...screen,
      agentId: null,
      liveSubMode: "act",
      isolationMode: "background_only",
    });
    const base = await capture.getMockImplementation()!("screen", "run", "operator");
    const fresh = { ...base.frame.anchor, frameSeq: 11, captureTsUs: 3000 };
    const items = ["Left", "Right"].map((name, i) => ({
      name,
      role: "button",
      enabled: (kind !== "wait" && kind !== "inferred") || i === 0,
      center: [i ? 0.75 : 0.25, 0.5] as [number, number],
    }));
    const recheck = vi.fn(async () => {
      if (state === "changed") throw new RuntimeError("live_input_cancelled", "View changed");
      return { anchor: fresh, ageMs: 10, view: base.describeView() };
    });
    capture.mockResolvedValue({
      ...base,
      recheckPlanView: recheck,
      describeView: () => ({ ...base.describeView(), mode: "act", controls: { ageMs: 1, items } }),
    });
    const start = adapter.start.bind(adapter);
    const now = performance.now.bind(performance);
    let offset = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
    vi.spyOn(adapter, "start").mockImplementation(async (opts) => {
      const session = await start(opts);
      vi.spyOn(session, "send");
      if (state !== "ready") offset = 3000;
      return session;
    });
    const receipt = await executeCommand(host, {
      type: "agent.create",
      commandId: "cold",
      executor: "pi",
      workspaceId,
      permissionMode: "auto",
      model: null,
      effort: null,
      mentions: [],
      parentId: null,
      text:
        kind === "point"
          ? "Point to Left, then Right in order."
          : kind === "spatial"
            ? "请用鼠标依次指向窗口里的八个按钮，上排从左到右，然后下排从右到左。只移动，不要点击。"
            : kind === "descriptions"
              ? "Point at the leftmost button, then the rightmost button. Do not click."
              : kind === "wait"
                ? "请先点击 Left，等待 Right 按钮可用，再点击 Right。"
                : "Wait until the other button is ready.",
      computerSessionId: "screen",
      computerLiveRunId: "run",
      computerLiveFollow: true,
    });
    expect(receipt.status).toBe("accepted");
    await vi.waitFor(() =>
      expect(vi.mocked(base.failed).mock.calls.length + vi.mocked(base.accepted).mock.calls.length).toBe(1),
    );
    const send = vi.mocked(adapter.sessions[1]!.send);
    const refresh = state !== "ready" && kind !== "inferred";
    expect(recheck).toHaveBeenCalledTimes(refresh ? 1 : 0);
    expect(capture.mock.calls.at(-1)?.[4]).toBe(kind !== "inferred" ? "confirm" : "normal");
    if (state === "changed") {
      expect(send).not.toHaveBeenCalled();
      expect(base.failed).toHaveBeenCalledOnce();
      return;
    }
    expect(send).toHaveBeenCalledOnce();
    const [input, plan] = send.mock.calls[0]!;
    expect(input.attachments).toHaveLength(1);
    const projection = input.text.split("\n").find((line) => line.startsWith('{"sessionId":"screen"'))!;
    expect(JSON.parse(projection).frame).toEqual(refresh ? fresh : base.frame.anchor);
    expect(plan?.request.observedFrameSeq).toBe(JSON.parse(projection).frame.frameSeq);
    if (kind === "spatial" || kind === "descriptions") {
      expect(plan?.upcomingPoints).toBeUndefined();
      expect(plan?.upcomingWait).toBeUndefined();
      expect(plan?.pointingImageDigest).toBe(createHash("sha256").update(base.frame.frameBase64).digest("hex"));
      const seq = JSON.parse(projection).frame.frameSeq;
      expect(input.text).toContain(`"planId":"plan-${seq}","observedFrameSeq":${seq},`);
      return;
    }
    const target = kind === "point" ? plan?.upcomingPoints : plan?.upcomingWait;
    expect(target?.viewDigest).toBe(createHash("sha256").update(projection).digest("hex"));
    if (kind === "wait") expect(plan?.upcomingWait).toMatchObject({ firstIndex: 0, index: 1 });
    if (kind === "inferred") expect(plan?.upcomingWait?.index).toBeUndefined();
  });

  it("declines unavailable Live launches before capturing or saving an image", async () => {
    const { host, cmd, agentId, capture } = await liveCommandFixture();
    const original = host.executors.info.bind(host.executors);
    const lookup = vi.spyOn(host.executors, "info").mockImplementation((key) => {
      const info = original(key);
      return info ? { ...info, readiness: { ...info.readiness, status: "probing" as const } } : null;
    });
    const save = vi.spyOn(host.attachments, "createAsync");
    try {
      const receipt = await executeCommand(host, cmd);
      expect(receipt).toMatchObject({ status: "rejected", error: { code: "executor_not_ready" } });
      expect(capture).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(host.runtime.hasActiveTurn(agentId)).toBe(false);
    } finally {
      lookup.mockRestore();
    }
  });

  function hold() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function pendingGuide() {
    const setup = await liveCommandFixture();
    const { host, agentId, request } = setup;
    const gate = hold();
    const resolve = host.attachments.resolveWithExtractionForWorkspace.bind(host.attachments);
    vi.spyOn(host.attachments, "resolveWithExtractionForWorkspace").mockImplementationOnce(async (...args) => {
      await gate.promise;
      return resolve(...args);
    });
    const original = { ...guard("Original"), guideRunId: "run" };
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: original });
    return { ...setup, gate, original, turn };
  }

  it("sends one Guide prompt with two protected inputs if the correction is ready before dispatch", async () => {
    const { host, agentId, gate, cmd, turn, capture, session, original } = await pendingGuide();
    const pending = executeCommand(host, cmd);
    try {
      await expect.poll(() => capture.mock.calls.length, { timeout: 1000 }).toBe(1);
      const receipt = await pending;
      expect(receipt).toMatchObject({ status: "accepted", result: { agentId, turnId: turn.id } });
      expect(await executeCommand(host, cmd)).toEqual(receipt);
      expect(session.sent).toHaveLength(1);
      expect(capture).toHaveBeenCalledOnce();
      expect(original.sent).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
    }
    await expect.poll(() => original.sent.mock.calls.length).toBe(1);
    expect(session.steered).toHaveLength(0);
    expect(session.sent).toHaveLength(2);
    expect(session.sent[1]?.attachments).toHaveLength(2);
    expect(session.sent[1]?.text).toMatch(
      /Review the first chart[\s\S]+Original[\s\S]+Review this chart[\s\S]+Ramulus Live/,
    );
    expect(session.sent[1]?.text).toContain("Follow the latest correction");
    expect(session.sent[1]?.text).toContain("Keep the pending step separate");
    expect(session.sent[1]?.text).toContain("last attached image (frame 1)");
    expect(session.sent[1]?.text).toContain('"$RAMULUS_CLI_BIN" computer');
    expect(session.sent[1]?.text).toContain("controller.liveGesture");
    expect(session.sent[1]?.text).toContain('"previousFrameSeq":0');
    expect(session.sent[1]?.text).toContain('"name":"Continue"');
    const saved = host.repo.itemsForTurns(agentId, [turn.id], false).filter((i) => i.kind === "user_message");
    expect(saved.map((i) => [i.text, i.computerLiveInput, i.attachments?.length])).toEqual([
      ["Review the first chart", true, 1],
      ["Review this chart", true, 1],
    ]);
    const second = await capture.mock.results[0]!.value;
    expect(second.accepted).toHaveBeenCalledOnce();
    session.emit({ type: "text.done", key: "answer", text: "corrected" });
    await expect.poll(() => second.responded.mock.calls.length).toBe(1);
    expect(original.responded).not.toHaveBeenCalled();
  });

  it("rechecks the second Guide frame before the combined send and never sends a superseded original alone", async () => {
    const { host, agentId, gate, cmd, capture, session, original } = await pendingGuide();
    try {
      const pending = executeCommand(host, cmd);
      await expect.poll(() => capture.mock.calls.length, { timeout: 1000 }).toBe(1);
      expect((await pending).status).toBe("accepted");
      const second = await capture.mock.results[0]!.value;
      second.assertCurrent.mockImplementation(() => {
        throw new Error("retired");
      });
    } finally {
      gate.resolve();
    }
    await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe("failed");
    expect(session.sent).toHaveLength(1);
    expect(original.failed).toHaveBeenCalledOnce();
    expect((await capture.mock.results[0]!.value).failed).toHaveBeenCalledOnce();
  });

  it.each(["refused", "accepted", "echoed", "unknown", "interrupted", "newer", "stopped", "same", "active"])(
    "keeps a single speech reversal across the native completion race (%s)",
    async (phase) => {
      const { host, cmd, session, capture, agentId, request } = await liveCommandFixture("codex", "auto");
      const screen = { ...host.computer.getSession("screen"), liveSubMode: "act" as const };
      vi.mocked(host.computer.getSession).mockReturnValue(screen);
      const stop = new AbortController();
      vi.mocked(host.computer.beginStandardCorrection).mockReturnValue(stop.signal);
      const frame = await capture.getMockImplementation()!("screen", "run", "operator");
      capture.mockResolvedValue(frame);
      const run = vi.spyOn(host.computer, "executeLivePlan").mockResolvedValue({
        completedSteps: 1,
        results: [{ kind: "wheel", status: "sent" }],
        verificationPending: true,
      });
      const first: CommandOf<"agent.send"> = {
        ...cmd,
        text: "往下滚",
        computerLiveFollow: true,
        computerLiveSpeechPhase: "preview",
      };
      const original = await executeCommand(host, first);
      await expect.poll(() => vi.mocked(frame.accepted).mock.calls.length).toBe(1);
      const entering = hold();
      const gate = hold();
      const steer = vi.spyOn(session, "steer").mockImplementationOnce(async (_, options) => {
        entering.resolve();
        await gate.promise;
        if (phase === "accepted") return;
        if (phase !== "unknown") options?.onTurnUnavailable?.();
        throw new AgentFailure("protocol_error", "no active turn to steer");
      });
      const correction: typeof first = {
        ...first,
        text: phase === "same" ? "请往下滚" : "请往上滚",
        commandId: "native-reversal",
        computerLiveSpeechPhase: "final",
      };
      const pending = executeCommand(host, correction);
      try {
        await entering.promise;
        expect(run).toHaveBeenCalledOnce();
        if (phase === "echoed")
          session.emit({ type: "turn.steerEcho", inputItemId: steer.mock.calls[0]![1]!.inputItemId });
        if (phase !== "active" && phase !== "accepted") {
          const status = phase === "interrupted" ? "interrupted" : "completed";
          session.emit({ type: "turn.done", status, message: null });
          await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe(status);
        }
        if (phase === "newer") host.runtime.startTurn(agentId, request);
        if (phase === "stopped") stop.abort();
      } finally {
        gate.resolve();
      }
      const receipt = await pending;
      expect(await executeCommand(host, correction)).toEqual(receipt);
      expect(steer).toHaveBeenCalledOnce();
      const ok = phase === "refused" || phase === "accepted";
      expect(receipt.status).toBe(ok ? "accepted" : "rejected");
      if (ok) {
        const turnId = receipt.result!.turnId!;
        expect(turnId === original.result?.turnId).toBe(phase === "accepted");
        const items = host.repo.itemsForTurns(agentId, [...new Set([turnId, original.result!.turnId!])], false);
        const matching = items.filter((item) => item.kind === "user_message" && item.text === correction.text);
        expect(matching).toHaveLength(1);
        expect(matching[0]).toMatchObject({ id: receipt.result?.itemId, turnId });
      }
      expect(run).toHaveBeenCalledTimes(phase === "refused" ? 2 : 1);
    },
  );

  it("uses native steering exactly once when dispatch wins the race with the Guide capture", async () => {
    const { host, gate, cmd, capture, session, turn } = await pendingGuide();
    const getFrame = capture.getMockImplementation()!;
    const pixels = hold(),
      ack = hold();
    capture.mockImplementationOnce(async (...args) => {
      await pixels.promise;
      return getFrame(...args);
    });
    const send = vi.spyOn(session, "send").mockImplementationOnce(() => ack.promise);
    const pending = executeCommand(host, cmd);
    try {
      await expect.poll(() => capture.mock.calls.length).toBe(1);
      gate.resolve();
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(send.mock.calls[0]?.[0].attachments).toHaveLength(1);
      pixels.resolve();
      await expect.poll(() => host.repo.receipt(cmd.commandId)?.error?.code).toBe("outcome_unknown");
      expect(session.steered).toHaveLength(0);
    } finally {
      gate.resolve();
      pixels.resolve();
      ack.resolve();
    }
    expect(await pending).toMatchObject({ status: "accepted", result: { turnId: turn.id } });
    expect(capture).toHaveBeenCalledOnce();
    expect(session.steered).toHaveLength(1);
  });

  it("limits the initial Guide send to one update and steers a third instruction after admission", async () => {
    const { host, gate, cmd, session, capture } = await pendingGuide();
    const second = executeCommand(host, cmd);
    let third: ReturnType<typeof executeCommand>;
    try {
      expect((await second).status).toBe("accepted");
      third = executeCommand(host, { ...cmd, text: "Third", commandId: "live-third" });
      await vi.waitFor(() => expect(host.computer.beginStandardCorrection).toHaveBeenCalledTimes(2));
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
    }
    expect((await third).status).toBe("accepted");
    expect(session.sent[1]?.attachments).toHaveLength(2);
    expect(session.sent[1]?.text).not.toContain("Third");
    expect(session.steered).toHaveLength(1);
    expect(session.steered[0]?.text).toContain("Third");
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("keeps an Act correction on native steering even before dispatch", async () => {
    const { host, cmd, capture, session, gate } = await pendingGuide();
    const current = host.computer.getSession("screen");
    vi.mocked(host.computer.getSession).mockReturnValue({ ...current, liveSubMode: "act" });
    const pending = executeCommand(host, cmd);
    try {
      await vi.waitFor(() => expect(host.computer.beginStandardCorrection).toHaveBeenCalledOnce());
      expect(capture).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
    }
    expect((await pending).status).toBe("accepted");
    expect(session.steered).toHaveLength(1);
  });

  it("keeps an early Live correction on the original turn until native admission and does not duplicate its frame", async () => {
    const { host, agentId, session, request, capture, cmd } = await liveCommandFixture();
    let admit!: () => void;
    const gate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const send = vi.spyOn(session, "send").mockImplementationOnce(() => gate);
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: guard("Original") });
    const pending = executeCommand(host, cmd);
    const repeat = executeCommand(host, cmd);
    try {
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(capture).not.toHaveBeenCalled();
      expect(session.steered).toHaveLength(0);
    } finally {
      admit();
    }
    const receipt = await pending;
    expect(receipt).toMatchObject({ status: "accepted", result: { turnId: turn.id, agentId } });
    expect(await repeat).toEqual(receipt);
    expect(capture).toHaveBeenCalledOnce();
    expect(session.steered).toHaveLength(1);
  });

  it("never lets an early correction move to another turn after cancellation", async () => {
    const { host, agentId, request, capture, cmd, session } = await liveCommandFixture();
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: guard("Original") });
    const pending = executeCommand(host, cmd);
    await Promise.resolve();
    await host.runtime.stop(agentId, turn.id);
    await expect(pending).resolves.toMatchObject({ status: "rejected" });
    expect(capture).not.toHaveBeenCalled();
    expect(session.steered).toHaveLength(0);
  });

  it("abandons an early correction when sharing ends during startup", async () => {
    const { host, agentId, session, request, capture, cmd } = await liveCommandFixture();
    const stop = new AbortController();
    vi.mocked(host.computer.beginStandardCorrection).mockReturnValue(stop.signal);
    let admit!: () => void;
    const gate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const send = vi.spyOn(session, "send").mockImplementationOnce(() => gate);
    host.runtime.startTurn(agentId, request, { protectedInput: guard("Original") });
    const pending = executeCommand(host, cmd);
    try {
      await expect.poll(() => send.mock.calls.length).toBe(1);
      stop.abort();
      await expect(pending).resolves.toMatchObject({ status: "rejected", error: { code: "live_input_cancelled" } });
      expect(capture).not.toHaveBeenCalled();
      expect(session.steered).toHaveLength(0);
    } finally {
      admit();
    }
  });

  it("identifies a new Live turn's initial message even if the caller expected a steer", async () => {
    const { host, cmd, agentId, capture, home } = await liveCommandFixture();
    const receipt = await executeCommand(host, cmd);
    const first = host.repo.itemsForTurns(agentId, [receipt.result!.turnId!], false).find((i) => i.order === 0);
    expect(first).toMatchObject({ kind: "user_message", computerLiveInput: true });
    expect(receipt.result?.itemId).toBe(first!.id);
    await expect.poll(() => capture.mock.calls.length).toBe(1);
    await host.close();
    const reopened = await open(home);
    expect(await executeCommand(reopened.host, cmd)).toEqual(receipt);
    expect(reopened.adapter.sessions).toHaveLength(0);
  });

  it.each([true, false])(
    "requires both native acceptance and the latest matching echo (echo first %s)",
    async (early) => {
      const { host, agentId, session, cmd, capture } = await liveCommandFixture();
      Object.defineProperty(session, "expectsSteerEcho", { value: true });
      host.runtime.startTurn(agentId, { text: "Start", mentions: [] });
      await expect.poll(() => session.sent.length).toBe(2);
      const gate = hold();
      const spy = vi.spyOn(session, "steer").mockImplementationOnce(() => gate.promise);
      const receipt = executeCommand(host, cmd);
      await expect.poll(() => spy.mock.calls.length).toBe(1);
      const inputItemId = spy.mock.calls[0]![1]!.inputItemId;
      const prepared = await capture.mock.results[0]!.value;
      session.emit({ type: "turn.steerEcho", inputItemId: "wrong" });
      if (early) session.emit({ type: "turn.steerEcho", inputItemId });
      session.emit({ type: "reasoning.delta", key: "before", delta: "pending" });
      await expect
        .poll(() => host.repo.items(agentId).some((i) => i.kind === "reasoning" && i.text === "pending"))
        .toBe(true);
      expect(prepared.accepted).not.toHaveBeenCalled();
      expect(prepared.echoed).toHaveBeenCalledTimes(early ? 1 : 0);
      gate.resolve();
      expect(await receipt).toMatchObject({ status: "accepted", result: { itemId: inputItemId } });
      expect(prepared.accepted).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), cmd.commandId, !early);
      session.emit({ type: "turn.steerEcho", inputItemId });
      session.emit({ type: "turn.steerEcho", inputItemId });
      session.emit({ type: "turn.done", status: "completed", message: null });
      await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
      expect(prepared.echoed).toHaveBeenCalledOnce();
    },
  );

  it("returns the exact active turn in a replayable Live steer receipt without changing normal steer receipts", async () => {
    const { host, agentId, session, capture, cmd } = await liveCommandFixture();
    const turn = host.runtime.startTurn(agentId, { text: "Begin", mentions: [] });
    await expect.poll(() => session.sent.length).toBe(2);
    const live = await executeCommand(host, cmd);
    expect(live).toMatchObject({
      status: "accepted",
      result: { agentId, turnId: turn.id, itemId: expect.any(String) },
    });
    expect(await executeCommand(host, cmd)).toEqual(live);
    expect(host.computer.beginStandardCorrection).toHaveBeenCalledOnce();
    const correction = vi.mocked(host.computer.beginStandardCorrection).mock.results[0]!.value;
    expect((await capture.mock.results[0]!.value).accepted).toHaveBeenCalledExactlyOnceWith(
      correction,
      cmd.commandId,
      false,
    );
    expect(capture).toHaveBeenCalledOnce();
    expect(session.steered).toHaveLength(1);
    expect(
      await executeCommand(host, {
        type: "agent.send",
        commandId: "ordinary-steer",
        agentId,
        text: "Only text",
        mentions: [],
        mode: "steer",
      }),
    ).toMatchObject({ status: "accepted", result: null });
    expect(session.steered[1]).toEqual({ text: "Only text", mentions: [] });
  });
});
