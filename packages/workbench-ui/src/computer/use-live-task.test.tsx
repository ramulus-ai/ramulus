import { createHostStore, type HostStore } from "@ramulus/client";
import type { ComputerLiveRunnerStatus, ComputerLiveSubMode, Receipt } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore } from "../state/ui-store.ts";
import { useLiveTask } from "./use-live-task.tsx";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function accepted(commandId: string): Receipt {
  return {
    commandId,
    status: "accepted",
    result: { agentId: "a-scroll", turnId: "active" },
    error: null,
    at: Date.now(),
  };
}

const sessionId = "cs-fx-1";
const frozen = { ok: true as const, sessionId, paused: false };
const i18n = createI18n("en");
const tick = (ms = 100) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useComputerDestStore.setState({ liveDrafts: {} });
});

async function mount(mode: ComputerLiveSubMode = "act", create = false) {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const host = createHostStore(client);
  const computer = client.computer;
  const session = await computer.transferMode(sessionId, { mode: "live", liveSubMode: mode });
  if (create) session.agentId = null;
  const loop = await computer.startLiveLoop?.(sessionId, { provider: "standard_agent" });
  if (!loop) throw new Error("Missing fixture loop");
  const command = vi.spyOn(host, "command").mockImplementation(async (_type, _payload, id) => accepted(id!));
  const recover = vi.fn<NonNullable<HostStore["recoverReceipt"]>>().mockResolvedValue(null);
  host.recoverReceipt = recover;
  const interrupt = vi.spyOn(computer, "triggerBargeIn").mockResolvedValue(frozen);
  const load = vi.spyOn(host, "loadConversation").mockResolvedValue(undefined);
  const onInstruction = vi.fn();
  const shell = { host, ui: createUiStore(null) } as ShellApi;
  type Options = {
    listening: boolean;
    finalizing: boolean;
    enabled: boolean;
    status: ComputerLiveRunnerStatus;
  };
  let current!: ReturnType<typeof useLiveTask>;
  function Probe({ listening, finalizing, enabled, status }: Options) {
    const task = useLiveTask({
      session,
      computer,
      loop: status,
      enabled,
      followCapsule: false,
      allowDirect: false,
      onInstruction,
      onStatus: vi.fn(),
    });
    useLayoutEffect(() => {
      current = task;
    });
    useEffect(() => {
      task.continueVoice(listening, finalizing);
    });
    return task.panel;
  }

  function App(options: Options) {
    useEffect(() => {
      host.start();
      return () => host.stop();
    }, []);
    return (
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <ShellContext.Provider value={shell}>
            <Probe {...options} />
          </ShellContext.Provider>
        </HostProvider>
      </I18nProvider>
    );
  }

  let opts: Options = { listening: true, finalizing: false, enabled: true, status: loop };
  const view = render(<App {...opts} />);
  await waitFor(() => expect(current.ready).toBe(true));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    host,
    session,
    command,
    recover,
    interrupt,
    load,
    onInstruction,
    loop,
    view,
    id: (index = 0) => command.mock.calls[index]![2]!,
    texts: () => command.mock.calls.map(([, input]) => ("text" in input ? input.text : null)),
    field: () => screen.getByRole<HTMLInputElement>("textbox"),
    start: () => act(() => current.beginSpeech()),
    preview: (raw: string, catchingUp = false) => act(() => current.previewVoice(raw, catchingUp)),
    final: (raw: string) =>
      act(() => {
        void current.submit(raw, "voice");
      }),
    update: (change: Partial<Options>) => {
      opts = { ...opts, ...change };
      view.rerender(<App {...opts} />);
    },
  };
}

describe("Standard Live microphone with useLiveTask", () => {
  it("admits short Chinese speech while listening, deduplicates an accepted final, then permits an intentional repeat", async () => {
    const task = await mount();
    task.start();
    task.preview("向");
    await tick();
    expect(task.command).not.toHaveBeenCalled();
    task.preview("向下滚");
    await tick(48);
    expect(task.command).toHaveBeenCalledWith(
      "agent.send",
      expect.objectContaining({
        text: "向下滚",
        mode: "steer",
        computerLiveFollow: true,
        computerLiveRunId: task.loop.liveRunId,
      }),
      expect.any(String),
    );
    task.preview("向 下 滚。");
    task.final("向下滚！");
    await tick();
    expect(task.onInstruction).toHaveBeenCalledOnce();
    expect(task.load).toHaveBeenCalledOnce();
    expect(task.field().value).toBe("");
    task.start();
    task.final("向下滚");
    await tick();
    expect(task.texts()).toEqual(["向下滚", "向下滚"]);
    expect(task.id(1)).not.toBe(task.id());
  });

  it.each(["accepted", "pending"])(
    "sends one scroll as SenseVoice adds a suffix while the preview is %s",
    async (state) => {
      const task = await mount();
      const status = { ...task.loop, standardPreview: true };
      task.update({ status });
      const receipt = deferred<Receipt>();
      if (state === "pending") task.command.mockReturnValueOnce(receipt.promise);
      task.start();
      task.preview("请往下滚动一下");
      await tick(48);
      expect(task.texts()).toEqual(["请往下滚动一下"]);
      expect(task.command.mock.calls[0]?.[1]).toHaveProperty("computerLiveSpeechPhase", "preview");
      task.preview("请往下滚动一下吧");
      await tick(100);
      task.final("请往下滚动一下吧");
      if (state === "pending") {
        expect(task.field().value).toBe("请往下滚动一下");
        await act(async () => receipt.resolve(accepted(task.id())));
      }
      await tick();
      expect(task.texts()).toEqual(["请往下滚动一下"]);
      expect(task.interrupt).toHaveBeenCalledOnce();
      expect(task.field().value).toBe("");
    },
  );

  it.each([
    ["accepted", "一", true],
    ["pending", "一", true],
    ["accepted", "一", false],
    ["accepted", "一点", false],
    ["pending", "一", false],
    ["pending", "一点", false],
  ])(
    "keeps the %s SenseVoice scroll through %s and freezes it on 不对 (split marker %s)",
    async (state, fragment, split) => {
      const task = await mount();
      const status = { ...task.loop, standardPreview: true };
      task.update({ status });
      const receipt = deferred<Receipt>();
      if (state === "pending") task.command.mockReturnValueOnce(receipt.promise);
      task.start();
      task.preview("请往下滚");
      await tick(48);
      expect(task.texts()).toEqual(["请往下滚"]);
      task.preview(`请往下滚动${fragment}`);
      await tick();
      task.preview("请往下滚动一下");
      await tick();
      expect(task.texts()).toEqual(["请往下滚"]);
      expect(task.interrupt).toHaveBeenCalledOnce(); // Initial VAD only.
      task.preview(split ? "请往下滚动一下不 对" : "请往下滚动一下不对");
      expect(task.interrupt).toHaveBeenCalledTimes(2);
      expect(task.interrupt).toHaveBeenLastCalledWith(sessionId, "vad_speech_onset", undefined, {
        liveRunId: task.loop.liveRunId,
        ...(state === "pending" ? { pendingCommandId: task.id() } : {}),
      });
      task.preview(split ? "请往下滚动一下 不 对 往 上" : "请往下滚动一下不对往上");
      await tick(0);
      expect(task.texts()).toEqual(state === "pending" ? ["请往下滚"] : ["请往下滚", "往上滚"]);
      task.preview("请往下滚动一下不对往上滚");
      if (state === "pending") await act(async () => receipt.resolve(accepted(task.id())));
      await tick(0);
      expect(task.texts()).toEqual(["请往下滚", "往上滚"]);
      // A recognizer can retract even the direction before completing
      // the same correction. Do not release its receipt or roll twice.
      for (const suffix of ["往", "往上", "往上滚动一", "往上滚动一下"]) {
        task.preview(`请往下滚动一下不对${suffix}`);
        await tick();
        expect(task.texts()).toEqual(["请往下滚", "往上滚"]);
      }
      task.final(split ? "请往下滚动一下，不 对，往上滚动。" : "请往下滚动一下不对往上滚动");
      await tick();
      expect(task.texts()).toEqual(["请往下滚", "往上滚"]);
      expect(task.interrupt).toHaveBeenCalledTimes(2);
      expect(task.field().value).toBe("");
    },
  );

  it.each([
    ["请往下滚动一下", "请往下"],
    ["open settings", "open set"],
    ["请往下滚动一下不对往上滚", "请往下滚动一下不对往上"],
  ])("does not replay an accepted %s when ASR briefly retreats to %s", async (text, prefix) => {
    const task = await mount();
    task.preview(text);
    await tick();
    expect(task.command).toHaveBeenCalledOnce();
    const interruptions = task.interrupt.mock.calls.length;
    task.preview(prefix);
    await tick();
    task.preview(text);
    await tick();
    task.final(text);
    await tick();
    expect(task.interrupt).toHaveBeenCalledTimes(interruptions);
    expect(task.command).toHaveBeenCalledOnce();
    expect(task.field().value).toBe("");
  });

  it.each(["accepted", "pending", "unknown", "rejected"])(
    "keeps one %s receipt across a Mandarin scroll recognition dropout",
    async (state) => {
      const task = await mount();
      task.update({ status: { ...task.loop, standardPreview: true } });
      const receipt = deferred<Receipt>();
      if (state !== "accepted") task.command.mockReturnValueOnce(receipt.promise);
      task.start();
      for (const text of ["请往", "请网上", "请往上滚", "请网上滚动音", "请往上滚动一下"]) {
        task.preview(text);
        await tick(250);
      }
      task.final("请往上滚动一下");
      if (state !== "accepted") {
        const response = accepted(task.id());
        if (state === "unknown") response.commandId = "unrelated";
        if (state === "rejected") {
          response.status = "rejected";
          response.error = { code: "cancelled", message: "Cancelled" };
          response.result = null;
        }
        await act(async () => receipt.resolve(response));
      }
      await tick();
      expect(task.texts()).toEqual(["请往上滚"]);
      expect(task.interrupt).toHaveBeenCalledOnce();
      expect(task.field().value).toBe(["unknown", "rejected"].includes(state) ? "请往上滚" : "");
      expect(task.field().readOnly).toBe(state === "unknown");
      if (state === "accepted") {
        task.start();
        task.final("请往上滚动一下");
        await tick();
        expect(task.texts()).toEqual(["请往上滚", "请往上滚动一下"]);
      }
    },
  );

  it("resets the short scroll on each new utterance and never infers it on an older Host", async () => {
    const task = await mount();
    for (const standardPreview of [false, true]) {
      task.update({ status: { ...task.loop, standardPreview } });
      task.start();
      task.preview("往下滚");
      await tick();
      const before = task.command.mock.calls.length;
      if (standardPreview) task.start();
      task.preview("往下滚，不对，往上");
      await tick();
      expect(task.command).toHaveBeenCalledTimes(before);
    }
  });

  it("revises immediately when an incomplete distance resolves to an explicit page", async () => {
    const task = await mount();
    task.preview("请往下滚");
    await tick();
    task.preview("请往下滚动一");
    expect(task.interrupt).not.toHaveBeenCalled();
    task.preview("请往下滚动一页");
    expect(task.interrupt).toHaveBeenCalledOnce();
    await tick(0);
    expect(task.texts()).toEqual(["请往下滚", "请往下滚动一页"]);
    task.final("请往下滚动一页。");
    await tick();
    expect(task.command).toHaveBeenCalledTimes(2);
  });

  it("waits for the final before treating a tentative 一点 as a new distance", async () => {
    const task = await mount();
    task.preview("请往下滚");
    await tick();
    task.preview("请往下滚动一点");
    await tick();
    expect(task.interrupt).not.toHaveBeenCalled();
    expect(task.texts()).toEqual(["请往下滚"]);
    task.final("请往下滚动一点");
    await tick();
    expect(task.interrupt).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(["请往下滚", "请往下滚动一点"]);
  });

  it("keeps the first scroll deadline through equivalent interims and immediately revises a changed direction", async () => {
    const task = await mount();
    task.preview("往下滚动");
    await tick(25);
    task.preview("往下滚动一下");
    await tick(22);
    task.preview("请往下滚动一下吧");
    expect(task.command).not.toHaveBeenCalled();
    await tick(1);
    expect(task.texts()).toEqual(["往下滚动"]);
    task.preview("请往上滚动一下吧");
    await tick(0);
    expect(task.interrupt).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(["往下滚动", "请往上滚动一下吧"]);
    task.final("往上滚动");
    await tick();
    expect(task.command).toHaveBeenCalledTimes(2);
  });

  it("retires only the pending preview's own final before coalescing follow-ups", async () => {
    const task = await mount();
    const receipt = deferred<Receipt>();
    task.command.mockReturnValueOnce(receipt.promise);
    task.preview("scroll down");
    await tick();
    task.final("Scroll down.");
    expect(task.field().value).toBe("scroll down");
    task.start();
    task.final("scroll down");
    task.final("show the menu");
    expect(task.interrupt).toHaveBeenCalledWith(sessionId, "vad_speech_onset", undefined, {
      liveRunId: task.loop.liveRunId,
      pendingCommandId: task.id(),
    });
    await act(async () => receipt.resolve(accepted(task.id())));
    expect(task.texts()).toEqual(["scroll down", "scroll down\nshow the menu"]);
    expect(task.field().value).toBe("");
  });

  it("freezes a busy command immediately and wakes only the latest revision after both gates, even on a slow link", async () => {
    const task = await mount();
    const receipt = deferred<Receipt>();
    const interrupt = deferred<typeof frozen>();
    task.command.mockReturnValueOnce(receipt.promise);
    task.interrupt.mockReturnValueOnce(interrupt.promise);
    task.preview("向下滚");
    await tick();
    task.preview("向上滚");
    expect(task.interrupt).toHaveBeenCalledWith(sessionId, "vad_speech_onset", undefined, {
      liveRunId: task.loop.liveRunId,
      pendingCommandId: task.id(),
    });
    task.preview("不对");
    task.preview("改成返回");
    await tick(3000);
    await act(async () => receipt.resolve(accepted(task.id())));
    expect(task.command).toHaveBeenCalledOnce();
    await act(async () => interrupt.resolve(frozen));
    expect(task.texts()).toEqual(["向下滚", "返回"]);
    task.final("改成返回。");
    await tick();
    expect(task.interrupt).toHaveBeenCalledOnce();
    expect(task.command).toHaveBeenCalledTimes(2);
  });

  it.each(["preview", "final"])(
    "waits for the current %s before acting on an identical delayed transcript",
    async (source) => {
      const task = await mount();
      task.update({ status: { ...task.loop, standardPreview: true } });
      task.start();
      task.preview("请往下滚动");
      await tick(20);
      task.preview("请往下滚动", true);
      await tick(1000);
      expect(task.command).not.toHaveBeenCalled();
      if (source === "preview") {
        task.preview("请往下滚动");
        await tick(48);
        expect(task.command).toHaveBeenCalledOnce();
      }
      task.final("请往下滚动。");
      await tick();
      expect(task.texts()).toEqual([source === "preview" ? "请往下滚动" : "请往下滚动。"]);
      expect(task.interrupt).toHaveBeenCalledTimes(1);
      expect(task.interrupt).toHaveBeenCalledWith(sessionId, "vad_speech_onset", undefined, {
        liveRunId: task.loop.liveRunId,
      });
      expect(task.field().value).toBe("");
    },
  );

  it("immediately freezes a pending scroll on late corrections and sends only the newest direction", async () => {
    const task = await mount();
    task.update({ status: { ...task.loop, standardPreview: true } });
    const first = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise);
    task.start();
    task.preview("请往下滚动");
    await tick(48);
    expect(task.interrupt).toHaveBeenCalledOnce(); // Speech onset.
    task.preview("请往下滚动一下不对往上滚", true);
    expect(task.interrupt).toHaveBeenCalledTimes(2);
    expect(task.interrupt).toHaveBeenLastCalledWith(sessionId, "vad_speech_onset", undefined, {
      liveRunId: task.loop.liveRunId,
      pendingCommandId: task.id(),
    });
    await act(async () => first.resolve(accepted(task.id())));
    task.preview("请往下滚动一下不对往上滚动", true);
    await tick(1000);
    expect(task.texts()).toEqual(["请往下滚动"]);
    task.preview("请往下滚动一下不对往上滚动");
    await tick();
    expect(task.texts()).toEqual(["请往下滚动", "往上滚动"]);
    task.final("请往下滚动一下，不对，往上滚动。");
    await tick();
    expect(task.command).toHaveBeenCalledTimes(2);
    expect(task.interrupt).toHaveBeenCalledTimes(2);
  });

  it("delivers the corrected wheel once when the Host cancels the pending speech capture", async () => {
    const task = await mount();
    task.update({ status: { ...task.loop, standardPreview: true } });
    const first = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise);
    task.start();
    task.preview("请往下滚动");
    await tick(48);
    task.preview("请往下滚动一下不对");
    expect(task.interrupt).toHaveBeenLastCalledWith(sessionId, "vad_speech_onset", undefined, {
      liveRunId: task.loop.liveRunId,
      pendingCommandId: task.id(),
    });
    task.preview("请往下滚动一下不对往上");
    await act(async () =>
      first.resolve({
        ...accepted(task.id()),
        status: "rejected",
        error: { code: "live_input_cancelled", message: "Cancelled" },
        result: null,
      }),
    );
    await tick(0);
    expect(task.texts()).toEqual(["请往下滚动", "往上滚"]);
    task.final("请往下滚动一下，不对，往上滚动。");
    await tick();
    expect(task.command).toHaveBeenCalledTimes(2);
    expect(task.field().value).toBe("");
  });

  it("does not let a superseded acceptance suppress a return to the original target", async () => {
    const task = await mount();
    task.preview("open settings");
    await tick();
    task.preview("no");
    task.preview("open settings");
    await tick();
    task.final("Open settings.");
    expect(task.texts()).toEqual(["open settings", "open settings"]);
    expect(task.interrupt).toHaveBeenCalledOnce();
  });

  it("cancels obsolete queued Act instructions on a correction and never replays a late rejected preview", async () => {
    const task = await mount();
    const first = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise);
    task.preview("scroll up");
    await tick();
    task.final("scroll down");
    task.final("open settings");
    task.preview("No, go back");
    task.final("No, go back");
    await act(async () =>
      first.resolve({
        ...accepted(task.id()),
        status: "rejected",
        error: { code: "cancelled", message: "Cancelled" },
        result: null,
      }),
    );
    expect(task.texts()).toEqual(["scroll up", "go back"]);
    expect(task.field().value).toBe("");
  });

  it("stops without a further instruction, even during an in-flight coalesced command", async () => {
    const task = await mount();
    const first = deferred<Receipt>();
    const combined = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise).mockReturnValueOnce(combined.promise);
    task.final("show the menu");
    task.final("scroll up");
    task.final("go back");
    await act(async () => first.resolve(accepted(task.id())));
    task.final("open settings");
    task.preview("别点");
    task.final("别点了");
    expect(task.interrupt).toHaveBeenLastCalledWith(sessionId, "vad_speech_onset", undefined, {
      liveRunId: task.loop.liveRunId,
      pendingCommandId: task.id(1),
    });
    await act(async () => combined.resolve(accepted(task.id(1))));
    expect(task.texts()).toEqual(["show the menu", "scroll up\ngo back"]);
    expect(task.field().value).toBe("");
  });

  it("uses the original receipt to settle an uncertain preview without resending or losing a subsequent correction", async () => {
    const task = await mount();
    const originalScope = task.host.scopeForResource?.(task.session.agentId!);
    expect(originalScope).toBeTruthy();
    task.command.mockRejectedValueOnce(new Error("lost response"));
    task.preview("打开设置");
    await tick();
    task.final("打开设置。");
    task.start();
    task.final("返回");
    await tick();
    expect(task.field().readOnly).toBe(true);
    expect(task.interrupt).toHaveBeenLastCalledWith(sessionId, "vad_speech_onset", undefined, {
      liveRunId: task.loop.liveRunId,
      pendingCommandId: task.id(),
    });
    const check = () => fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
    task.recover
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(accepted("wrong"))
      .mockResolvedValueOnce(accepted(task.id()));
    for (let i = 0; i < 3; i++) {
      expect(task.field().value).toBe("打开设置");
      await act(async () => {
        check();
      });
      expect(task.recover).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "agent.send",
          text: "打开设置",
          commandId: task.id(),
          computerLiveRunId: task.loop.liveRunId,
        }),
        undefined,
        originalScope,
      );
    }
    expect(task.field().value).toBe("返回");
    expect(task.field().readOnly).toBe(false);
    expect(task.command).toHaveBeenCalledOnce();
  });

  it("retains an unaccepted final for review and refuses automatic retransmission", async () => {
    const task = await mount();
    const first = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise);
    task.preview("scroll up");
    await tick();
    task.final("scroll up");
    await act(async () =>
      first.resolve({
        ...accepted(task.id()),
        status: "rejected",
        error: { code: "forbidden", message: "Denied" },
        result: null,
      }),
    );
    expect(task.field().value).toBe("scroll up");
    expect(task.field().readOnly).toBe(false);
    expect(screen.queryByTestId("live-held-drafts")).toBeNull();
    expect(task.command).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("preserves manual edits with identical text across a delayed acceptance and ignores new previews", async () => {
    const task = await mount();
    const first = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise);
    task.preview("go back");
    await tick();
    task.final("go back");
    fireEvent.change(task.field(), { target: { value: "Go back" } });
    fireEvent.change(task.field(), { target: { value: "go back" } });
    task.preview("open settings");
    await act(async () => first.resolve(accepted(task.id())));
    await tick();
    expect(task.field().value).toBe("go back");
    expect(task.command).toHaveBeenCalledOnce();
  });

  it("retires timers on clear, onset, mute, run replacement, visibility loss and unmount", async () => {
    const task = await mount();
    task.preview("go back");
    task.preview("");
    await tick();
    task.preview("go back");
    task.start();
    await tick();
    task.preview("go back");
    task.update({ listening: false });
    await tick();
    task.update({ listening: true });
    task.preview("go back");
    task.update({ status: { ...task.loop, liveRunId: "new-run" } });
    await tick();
    task.preview("go back");
    task.update({ enabled: false });
    await tick();
    task.update({ enabled: true });
    task.preview("go back");
    task.view.unmount();
    await tick();
    expect(task.command).not.toHaveBeenCalled();
  });

  it("never promotes a positional Guide preview to Act or sends a preview to a changed target", async () => {
    const task = await mount("guide");
    task.preview("点左边那个");
    task.session.liveSubMode = "act";
    task.update({});
    await tick();
    task.preview("scroll down");
    task.session.targetId = "other-target";
    task.update({});
    await tick();
    expect(task.command).not.toHaveBeenCalled();
  });

  it("preserves an accepted receipt until the final after a clear and allows a fresh interim after another clear", async () => {
    const task = await mount();
    task.preview("scroll down");
    await tick();
    task.preview("");
    task.final("Scroll down.");
    expect(task.command).toHaveBeenCalledOnce();
    task.preview("scroll down");
    await tick();
    task.preview("");
    task.preview("scroll down");
    await tick();
    task.final("scroll down");
    expect(task.texts()).toEqual(["scroll down", "scroll down", "scroll down"]);
  });

  it("keeps a correction manual after an access denial and removes the obsolete request", async () => {
    const task = await mount();
    const first = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise);
    task.preview("scroll down");
    await tick();
    task.final("scroll up");
    await act(async () =>
      first.resolve({
        ...accepted(task.id()),
        status: "rejected",
        error: { code: "forbidden", message: "Denied" },
        result: null,
      }),
    );
    expect(task.field().value).toBe("scroll up");
    expect(task.command).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("refuses to acknowledge a lost stop or run a preview after a failed onset", async () => {
    const task = await mount();
    task.interrupt.mockRejectedValueOnce(new Error("offline"));
    task.start();
    task.preview("open settings");
    await tick();
    task.final("stop");
    await tick();
    expect(task.command).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("keeps uncertain coalesced work recoverable on stop, then retires it after confirmed cancellation", async () => {
    const task = await mount();
    const first = deferred<Receipt>();
    const combined = deferred<Receipt>();
    task.command.mockReturnValueOnce(first.promise).mockReturnValueOnce(combined.promise);
    task.final("open settings");
    task.final("go back");
    task.final("scroll up");
    await act(async () => first.resolve(accepted(task.id())));
    task.preview("stop");
    task.final("stop");
    await act(async () =>
      combined.resolve({
        ...accepted(task.id(1)),
        status: "rejected",
        error: { code: "outcome_unknown", message: "Unknown" },
        result: null,
      }),
    );
    expect(task.field().readOnly).toBe(true);
    task.recover.mockResolvedValueOnce({
      ...accepted(task.id(1)),
      status: "rejected",
      error: { code: "cancelled", message: "Cancelled" },
      result: null,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
    });
    expect(task.field().value).toBe("");
    expect(task.command).toHaveBeenCalledTimes(2);
  });

  it("deduplicates a matching final while the microphone is flushing", async () => {
    const task = await mount();
    task.preview("下一页");
    await tick();
    task.update({ listening: false, finalizing: true });
    task.final("下一页。");
    task.update({ finalizing: false });
    expect(task.texts()).toEqual(["下一页"]);
  });

  it("holds a Guide preview behind the onset and drops it if the final arrives first", async () => {
    const task = await mount("guide");
    const onset = deferred<typeof frozen>();
    task.interrupt.mockReturnValueOnce(onset.promise);
    task.start();
    task.preview("点左边那个");
    await tick(2500);
    expect(task.command).not.toHaveBeenCalled();
    task.final("点右边那个");
    await act(async () => onset.resolve(frozen));
    expect(task.texts()).toEqual(["点右边那个"]);
  });

  it.each(["agent.create", "agent.send"])(
    "distinguishes preview and final %s commands on a capable Host",
    async (type) => {
      const task = await mount("act", type === "agent.create");
      const status = { ...task.loop, standardPreview: true };
      task.update({ status });
      task.preview("向下滚");
      await tick();
      expect(task.command).toHaveBeenCalledWith(
        type,
        expect.objectContaining({
          text: "向下滚",
          computerLiveSpeechPhase: "preview",
          computerLiveRunId: task.loop.liveRunId,
        }),
        expect.any(String),
      );
      task.final("向下滚。");
      task.final("向上滚");
      await tick();
      expect(task.texts()).toEqual(["向下滚", "向上滚"]);
      expect(task.command.mock.calls[1]?.[1]).toHaveProperty("computerLiveSpeechPhase", "final");
    },
  );

  it("omits the preview flag without changing admission when the Host lacks the capability", async () => {
    const task = await mount();
    task.preview("scroll down");
    await tick();
    task.final("scroll down");
    const status = { ...task.loop, standardPreview: false };
    task.update({ status });
    task.preview("scroll up");
    await tick();
    expect(task.texts()).toEqual(["scroll down", "scroll up"]);
    for (const [, payload] of task.command.mock.calls) expect(payload).not.toHaveProperty("computerLiveSpeechPhase");
  });

  it("keeps older Standard Hosts on the still path and never converts realtime audio into a text command", async () => {
    const task = await mount();
    task.update({ status: { ...task.loop, standardFollow: false } });
    task.preview("点左边那个");
    await tick();
    expect(task.command).not.toHaveBeenCalled();
    task.final("点左边那个");
    await tick();
    expect(task.command.mock.calls[0]?.[1]).not.toHaveProperty("computerLiveFollow");
    task.update({ status: { ...task.loop, effectiveProvider: "openai_realtime" } });
    task.start();
    task.preview("open settings");
    task.final("open settings");
    await tick();
    expect(task.interrupt).not.toHaveBeenCalled();
    expect(task.command).toHaveBeenCalledOnce();
  });
});
