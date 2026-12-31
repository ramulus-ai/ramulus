import type { ComputerFrameAnchor } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { controlFingerprint, type LiveControl, LiveControlReadTimeout, visibleLiveControls } from "./live-context.ts";
import type { LivePlanStep } from "./live-plan.ts";
import { executeLivePlan, LivePlanStream } from "./live-plan-execution.ts";

type Context = Parameters<typeof executeLivePlan>[1];

const source: ComputerFrameAnchor = { frameSeq: 10, captureTsUs: 100_000, geometryEpoch: 4, displayId: 1 };
const next = { ...source, frameSeq: 11, captureTsUs: 125_000 };
const move = { kind: "pointer_move", nx: 0.2, ny: 0.3 } as const;
const click = { kind: "click", nx: 0.5, ny: 0.7 } as const;
const wheel = { kind: "wheel", nx: 0.4, ny: 0.6, dx: -30, dy: 90 } as const;
const key = { kind: "key_press", key: "Tab" } as const;
const text = { kind: "text", text: "private field contents" } as const;
const target = { role: "tab", name: "文件" };
const choose = { kind: "click_control", ...target } as const;
const wait = { kind: "wait_control", ...target, selected: false } as const;
const tab: LiveControl = { ...target, center: [0.65, 0.25], selected: false };
const focused: LiveControl = { role: "input", focused: true, center: [0.7, 0.4] };

function harness(early?: "observe", activation?: LivePlanStream["activation"]) {
  const controller = new AbortController();
  const stream = new LivePlanStream(early, activation);
  const current = vi.fn<Context["current"]>(() => source);
  const controls = vi.fn<Context["controls"]>().mockResolvedValue([tab]);
  const input = vi.fn<Context["input"]>().mockResolvedValue("confirmed");
  function run(...steps: LivePlanStep[]) {
    if (steps.length) stream.finish({ steps });
    return executeLivePlan(stream, { source, current, controls, input, signal: controller.signal });
  }
  return { controller, stream, current, controls, input, run };
}

describe("a named enablement registered before native arguments", () => {
  const activate = { kind: "click_control", role: "button", name: "Next" } as const;
  const until = { ...activate, kind: "wait_control" } as const;
  const button: LiveControl = { role: "button", name: "Next", enabled: true, center: [0.3, 0.4] };
  function setup() {
    const active = vi.fn(() => true);
    const h = harness("observe", { name: "Next", current: active, fingerprint: controlFingerprint([button]) });
    h.controls.mockResolvedValue([button]);
    return { ...h, active };
  }
  it.each([
    ["single", [activate], 1],
    ["pair", [until, activate], 2],
    ["wrong name", [{ ...activate, name: "Other" }], 0],
    ["wrong wait", [{ ...until, name: "Other" }, activate], 0],
    ["selection", [{ ...until, selected: true }, activate], 0],
    ["extra step", [until, activate, activate], 0],
    ["coordinate", [click], 0],
    ["move", [move], 0],
    ["key", [key], 0],
    ["wrong role", [{ ...activate, role: "tab" }], 0],
  ] as const)("checks the entire approved call (%s)", async (_label, steps, expected) => {
    const h = setup();
    h.stream.push(JSON.stringify({ steps }));
    const pending = h.run();
    await new Promise((r) => setImmediate(r));
    expect(h.controls).not.toHaveBeenCalled();
    expect(h.input).not.toHaveBeenCalled();
    h.stream.finish({ steps });
    const result = await pending;
    expect(result.completedSteps).toBe(expected);
    expect(h.input).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(h.controls).toHaveBeenCalledTimes(expected);
    if (!expected) expect(result.stopped).toBe("stale_frame_nack");
  });
  it.each(["moved", "duplicate", "renamed", "unavailable", "missing", "extra", "interrupted", "changed"])(
    "rejects changed evidence at dispatch (%s)",
    async (state) => {
      const h = setup();
      h.controls.mockResolvedValueOnce([button]).mockImplementation(async () => {
        if (state === "interrupted") h.active.mockReturnValue(false);
        if (state === "changed") h.current.mockReturnValue(next);
        if (state === "missing") return;
        if (state === "extra") return [button, tab];
        if (state === "duplicate") return [button, button];
        if (state === "renamed") return [{ ...button, name: "Other" }];
        if (state === "unavailable") return [{ ...button, enabled: false }];
        if (state === "moved") return [{ ...button, center: [0.31, 0.4] as [number, number] }];
        return [button];
      });
      expect((await h.run(until, activate)).stopped).toBe("stale_frame_nack");
      expect(h.input).not.toHaveBeenCalled();
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LivePlanStream", () => {
  it.each([move, wheel, click, wait])("allows only a leading wait before native approval ($kind)", async (first) => {
    const { stream, run, input, controls } = harness("observe");
    const receipt = run();
    const steps = [first, choose];
    stream.push(`{"steps":[${JSON.stringify(first)},`);
    await vi.waitFor(() => expect(controls).toHaveBeenCalledTimes(first === wait ? 1 : 0));
    stream.push(`${JSON.stringify(choose)}]}`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(input).not.toHaveBeenCalled();
    stream.finish({ steps });
    expect((await receipt).completedSteps).toBe(2);
    expect(input).toHaveBeenCalledTimes(first === wait ? 1 : 2);
  });

  it.each(["unique", "missing", "disabled", "renamed", "ambiguous", "stale"])(
    "rechecks the exact navigation button before a direct click (%s)",
    async (state) => {
      const { controller, stream, current, controls, input } = harness();
      const button = { role: "button", name: "设置", center: [0.2, 0.5] as [number, number] };
      const item = { ...button, enabled: state !== "disabled", role: state === "renamed" ? "tab" : "button" };
      if (state === "stale") current.mockReturnValue(next);
      controls.mockResolvedValue(
        state === "ambiguous" ? [item, { ...item, role: "tab" }] : [state === "missing" ? button : item],
      );
      stream.finish({ steps: [{ kind: "click_control", role: "button", name: "设置" }] });
      const result = await executeLivePlan(stream, {
        directOperator: true,
        source,
        current,
        controls,
        input,
        signal: controller.signal,
      });
      if (state === "unique") {
        expect(result.completedSteps).toBe(1);
        expect(input).toHaveBeenCalledExactlyOnceWith({ kind: "click", nx: 0.2, ny: 0.5 }, source);
      } else {
        expect(result.completedSteps).toBe(0);
        expect(input).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps the final receipt behind provider completion after an early input failure", async () => {
    vi.useFakeTimers();
    const { stream, run, input } = harness();
    input.mockRejectedValueOnce({ code: "lease_denied" });
    const ready = vi.fn();
    const steps = [move, click];
    stream.push(JSON.stringify({ steps }));
    const receipt = run().then(ready);
    await vi.advanceTimersByTimeAsync(1);
    expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
    expect(ready).not.toHaveBeenCalled();
    stream.finish({ steps });
    await receipt;
    expect(ready).toHaveBeenCalledExactlyOnceWith({
      completedSteps: 0,
      results: [],
      stopped: "lease_denied",
      verificationPending: false,
    });
    expect(input).toHaveBeenCalledTimes(1);
  });

  it.each(["confirmed", "input_unknown"])(
    "keeps the original 15s deadline across queueing and repeated deltas after %s",
    async (status) => {
      vi.useFakeTimers();
      const { stream, run, input } = harness();
      const unknown = status === "input_unknown";
      if (unknown) input.mockRejectedValueOnce({ code: status });
      const ready = vi.fn();
      // The stream can be queued behind another action before the reader starts.
      await vi.advanceTimersByTimeAsync(3_000);
      const receipt = run().then(ready);
      for (const part of [`{"steps":[${JSON.stringify(move)}`, ",", `${JSON.stringify(click)}]}`]) {
        await vi.advanceTimersByTimeAsync(3_000);
        stream.push(part);
      }
      await vi.advanceTimersByTimeAsync(2_999);
      expect(ready).not.toHaveBeenCalled();
      expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
      await vi.advanceTimersByTimeAsync(1);
      const results = unknown ? [] : [{ kind: "pointer_move", status: "confirmed" }];
      expect(ready).toHaveBeenCalledExactlyOnceWith({
        completedSteps: results.length,
        results,
        stopped: "live_plan_timeout",
        verificationPending: unknown,
      });
      await receipt;
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["empty", "buffered scroll"])(
    "does not dispatch or start another timer for an incomplete stream that expired in the queue (%s)",
    async (state) => {
      vi.useFakeTimers();
      const { run, stream, input } = harness();
      if (state === "buffered scroll") stream.push(`{"steps":[${JSON.stringify(wheel)},`);
      await vi.advanceTimersByTimeAsync(15_001);
      const receipt = run();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(input).not.toHaveBeenCalled();
      await expect(receipt).resolves.toMatchObject({ completedSteps: 0, stopped: "live_plan_timeout" });
    },
  );

  it.each(["waiting", "early success", "early failure"])(
    "reports a missing final as live_plan_timeout after %s",
    async (state) => {
      vi.useFakeTimers();
      const { stream, run, input } = harness();
      if (state === "early failure") input.mockRejectedValueOnce({ code: "lease_denied" });
      if (state !== "waiting") stream.push(`{"steps":[${JSON.stringify(move)},`);
      const receipt = run().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_001);
      const results = state === "early success" ? [{ kind: "pointer_move", status: "confirmed" }] : [];
      expect(await receipt).toEqual({
        completedSteps: results.length,
        results,
        stopped: "live_plan_timeout",
        verificationPending: false,
      });
      expect(input).toHaveBeenCalledTimes(state === "waiting" ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("streamed input boundaries", () => {
  it("releases each complete move before finish but holds the click and ignores duplicate provider events", async () => {
    vi.useFakeTimers();
    const { stream, run, input } = harness();
    const second = { ...move, nx: 0.9 };
    const raw = JSON.stringify({ steps: [move, second, click] });
    const cut = raw.indexOf("}");
    const receipt = run();
    stream.push(raw.slice(0, cut));
    await vi.advanceTimersByTimeAsync(0);
    expect(input).not.toHaveBeenCalled();
    stream.push("}");
    await vi.advanceTimersByTimeAsync(0);
    expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
    const end = raw.indexOf("}", cut + 1);
    stream.push(raw.slice(cut + 1, end));
    await vi.advanceTimersByTimeAsync(0);
    expect(input).toHaveBeenCalledTimes(1);
    stream.push(raw.slice(end));
    await vi.advanceTimersByTimeAsync(0);
    expect(input.mock.calls).toEqual([
      [move, source],
      [second, source],
    ]);
    stream.finish(raw);
    stream.finish(raw);
    stream.push(raw);
    expect(await receipt).toEqual({
      completedSteps: 3,
      results: [
        { kind: "pointer_move", status: "confirmed" },
        { kind: "pointer_move", status: "confirmed" },
        { kind: "click", status: "confirmed" },
      ],
      verificationPending: false,
    });
    expect(input.mock.calls).toEqual([
      [move, source],
      [second, source],
      [click, source],
    ]);
  });

  it.each(["valid", "stale", "invalid", "changed final", "unknown", "cancel"])(
    "drains queued moves one receipt at a time and stops a retired suffix (%s)",
    async (state) => {
      vi.useFakeTimers();
      const { stream, run, current, input, controller } = harness();
      const more = { ...move, nx: 0.8 };
      let release!: () => void;
      input.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (state === "unknown") throw { code: "input_unknown" };
        return "sent";
      });
      const receipt = run();
      const steps = [move, more, click];
      stream.push(`{"steps":[${JSON.stringify(move)},`);
      await vi.advanceTimersByTimeAsync(0);
      stream.push(`${JSON.stringify(more)},`);
      await vi.advanceTimersByTimeAsync(10);
      expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
      if (state === "invalid") stream.push("bad");
      if (state === "changed final") stream.finish({ steps: [move, move, click] });
      if (state === "stale") current.mockReturnValue(next);
      if (state === "cancel") {
        const failure = expect(receipt).rejects.toThrow();
        controller.abort();
        release();
        await failure;
        expect(input).toHaveBeenCalledOnce();
        return;
      }
      release();
      await vi.advanceTimersByTimeAsync(1);
      expect(input).toHaveBeenCalledTimes(state === "valid" ? 2 : 1);
      stream.finish({ steps });
      const result = await receipt;
      const stopped =
        state === "valid"
          ? undefined
          : state === "unknown"
            ? "input_unknown"
            : state === "stale"
              ? "stale_frame_nack"
              : "invalid_live_plan";
      expect(result.stopped).toBe(stopped);
      expect(result.completedSteps).toBe(state === "valid" ? 3 : state === "unknown" ? 0 : 1);
      expect(result.verificationPending).toBe(true);
      expect(input).toHaveBeenCalledTimes(state === "valid" ? 3 : 1);
    },
  );

  it.each([click, choose, key, text, { ...wheel, dy: 91 }])("never skips over a gated step (%j)", async (blocked) => {
    vi.useFakeTimers();
    const { stream, run, input, controls } = harness();
    const steps = [move, blocked, wait, move];
    const result = run();
    stream.push(JSON.stringify({ steps }));
    await vi.advanceTimersByTimeAsync(1);
    expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
    expect(controls).not.toHaveBeenCalled();
    stream.finish({ steps: [move] });
    expect(await result).toMatchObject({ completedSteps: 1, stopped: "invalid_live_plan" });
  });

  it("streams a move, a short scroll and read-only waits before a freshly resolved named click", async () => {
    vi.useFakeTimers();
    const { stream, run, input, controls, current } = harness();
    input
      .mockImplementationOnce(async () => "confirmed")
      .mockImplementationOnce(async () => {
        current.mockReturnValue(next);
        return "sent";
      });
    const steps = [wait, move, wheel, wait, choose];
    const raw = JSON.stringify({ steps });
    const receipt = run();
    for (const c of raw) stream.push(c);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.mock.calls).toEqual([
      [move, source],
      [wheel, source],
    ]);
    expect(controls).toHaveBeenCalledTimes(2);
    controls.mockResolvedValueOnce([{ ...tab, center: [0.8, 0.4] }]);
    stream.finish(raw);
    expect(await receipt).toMatchObject({ completedSteps: 5, verificationPending: true });
    expect(input).toHaveBeenLastCalledWith({ kind: "click", nx: 0.8, ny: 0.4 }, next);
  });

  it.each([wheel, move])("does not stream another coordinate after scrolling (%j)", async (tail) => {
    vi.useFakeTimers();
    const { stream, run, input } = harness();
    const steps = [move, wheel, tail];
    const result = run();
    stream.push(JSON.stringify({ steps }));
    await vi.advanceTimersByTimeAsync(1);
    expect(input.mock.calls).toEqual([
      [move, source],
      [wheel, source],
    ]);
    stream.finish({ steps });
    expect(await result).toMatchObject({ completedSteps: 2, stopped: "stale_frame_nack" });
    expect(input).toHaveBeenCalledTimes(2);
  });

  it("blocks the tail when a malformed delta arrives during the control read", async () => {
    vi.useFakeTimers();
    const { stream, run, input, controls } = harness();
    controls.mockImplementationOnce(async () => {
      stream.push("!");
      return [tab];
    });
    const result = run();
    const steps = [move, wait, move, click];
    stream.push(JSON.stringify({ steps }));
    await vi.advanceTimersByTimeAsync(1);
    stream.finish({ steps });
    expect(await result).toMatchObject({ completedSteps: 1, stopped: "invalid_live_plan" });
    expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
  });

  it("matches an admitted replacement frame while a wait is sleeping", async () => {
    vi.useFakeTimers();
    const { run, controls, input, current, stream } = harness("observe");
    controls.mockResolvedValueOnce([{ ...tab, enabled: false }]);
    const result = run(click, wait, choose);
    await vi.advanceTimersByTimeAsync(1);
    expect(controls).toHaveBeenCalledOnce();
    current.mockReturnValue(next);
    stream.prepared(source.frameSeq, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(controls).toHaveBeenCalledOnce();
    stream.prepared(next.frameSeq, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(input).toHaveBeenCalledTimes(2);
    expect((await result).completedSteps).toBe(3);
  });

  it("rechecks one matching wait early, without taking coordinates or authority from the prediction", async () => {
    vi.useFakeTimers();
    const { run, controls, input, stream } = harness("observe");
    controls.mockResolvedValue([{ ...tab, enabled: false }]);
    const result = run(click, wait, choose);
    await vi.advanceTimersByTimeAsync(4);
    expect(input).toHaveBeenCalledOnce();
    expect(controls).toHaveBeenCalledOnce();
    stream.prepared(source.frameSeq, 2);
    stream.prepared(next.frameSeq, 1);
    await vi.advanceTimersByTimeAsync(2);
    expect(controls).toHaveBeenCalledOnce();
    stream.prepared(source.frameSeq, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(controls).toHaveBeenCalledTimes(2);
    expect(input).toHaveBeenCalledOnce();
    stream.prepared(source.frameSeq, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(controls).toHaveBeenCalledTimes(2);
    controls.mockResolvedValue([{ ...tab, center: [0.7, 0.5] }]);
    await vi.advanceTimersByTimeAsync(40);
    expect((await result).completedSteps).toBe(3);
    expect(controls).toHaveBeenCalledTimes(4);
    expect(input).toHaveBeenLastCalledWith({ kind: "click", nx: 0.7, ny: 0.5 }, source);
  });

  it.each(["matching", "wrong frame", "other step", "before approval", "late abort"])(
    "checks an early prediction against the actual first wait (%s)",
    async (state) => {
      vi.useFakeTimers();
      const { run, controls, input, stream, controller } = harness("observe");
      const target = { ...tab, enabled: false };
      controls.mockResolvedValue([target]);
      let release!: () => void;
      input.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return "sent";
      });
      if (state === "before approval") stream.prepared(source.frameSeq, 1);
      const result = run(click, wait, choose);
      await vi.advanceTimersByTimeAsync(1);
      expect(input).toHaveBeenCalledOnce();
      if (state !== "before approval")
        stream.prepared(state === "wrong frame" ? next.frameSeq : source.frameSeq, state === "other step" ? 2 : 1);
      expect(controls).not.toHaveBeenCalled();
      if (state === "late abort") {
        const rejected = expect(result).rejects.toThrow();
        controller.abort();
        release();
        await rejected;
        expect(controls).not.toHaveBeenCalled();
        return;
      }
      release();
      await vi.advanceTimersByTimeAsync(1);
      expect(controls).toHaveBeenCalledTimes(state === "matching" ? 2 : 1);
      expect(input).toHaveBeenCalledOnce();
      controls.mockResolvedValue([{ ...tab, center: [0.2, 0.6] }]);
      await vi.advanceTimersByTimeAsync(40);
      expect((await result).completedSteps).toBe(3);
      expect(input).toHaveBeenLastCalledWith({ kind: "click", nx: 0.2, ny: 0.6 }, source);
    },
  );

  it("polls the leading condition before finish and rechecks it for a subsequent click", async () => {
    vi.useFakeTimers();
    const { stream, run, controls, input } = harness();
    const steps = [wait, choose];
    const receipt = run();
    stream.push(JSON.stringify({ steps }));
    await vi.advanceTimersByTimeAsync(0);
    expect(controls).toHaveBeenCalledTimes(1);
    expect(input).not.toHaveBeenCalled();
    controls.mockResolvedValueOnce([]);
    stream.finish({ steps });
    expect(await receipt).toEqual({
      completedSteps: 1,
      results: [{ kind: "wait_control", status: "matched" }],
      stopped: "live_control_missing",
      verificationPending: false,
    });
    expect(input).not.toHaveBeenCalled();
  });

  it.each([
    [wheel, 1],
    [{ ...wheel, dy: 91 }, 0],
    [click, 0],
    [choose, 0],
    [key, 0],
    [text, 0],
  ] as const)(
    "gates the first %j until the provider has finished unless it is a small scroll",
    async (step, earlyCalls) => {
      vi.useFakeTimers();
      const { stream, run, controls, input } = harness();
      controls.mockResolvedValue([tab, focused]);
      const raw = JSON.stringify({ steps: [step] });
      const receipt = run();
      stream.push(raw);
      await vi.advanceTimersByTimeAsync(0);
      expect(input).toHaveBeenCalledTimes(earlyCalls);
      expect(controls).not.toHaveBeenCalled();
      stream.finish(raw);
      expect(await receipt).toEqual({
        completedSteps: 1,
        results: [{ kind: step.kind, status: "confirmed" }],
        verificationPending: false,
      });
      expect(input).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["invalid delta", "changed final", "duplicate key", "replayed prefix"])(
    "retains only the dispatched prefix after %s",
    async (fault) => {
      vi.useFakeTimers();
      const { stream, run, input } = harness();
      const receipt = run();
      const prefix = `{"steps":[${JSON.stringify(move)},`;
      const raw = JSON.stringify({ steps: [move, click] });
      stream.push(prefix);
      await vi.advanceTimersByTimeAsync(0);
      expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
      if (fault === "invalid delta") stream.push("!");
      if (fault === "replayed prefix") stream.push(prefix);
      stream.finish(
        fault === "duplicate key"
          ? raw.replace('"click"', '"click","kind":"click"')
          : fault === "changed final"
            ? { steps: [wheel, click] }
            : raw,
      );
      stream.finish(raw);
      expect(await receipt).toEqual({
        completedSteps: 1,
        results: [{ kind: "pointer_move", status: "confirmed" }],
        stopped: "invalid_live_plan",
        verificationPending: false,
      });
      expect(input).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    '{"steps":[{"kind":"key_press","key":"Enter"}]}',
    '{"steps":[{"kind":"click","nx":0,"ny":0,"button":"right"}]}',
    '{"steps":[{"kind":"pointer_move","nx":0,"ny":0}],"steps":[]}',
    JSON.stringify({ steps: [move, { kind: "hotkey" }] }),
  ])("rejects invalid finish-only arguments before consulting the target %#", async (raw) => {
    const { stream, run, current, input } = harness();
    stream.finish(raw);
    await expect(run()).resolves.toEqual({
      completedSteps: 0,
      results: [],
      verificationPending: false,
      stopped: "invalid_live_plan",
    });
    expect(current).not.toHaveBeenCalled();
    expect(input).not.toHaveBeenCalled();
  });
});

describe("named control resolution", () => {
  it("re-locates an exact visible role and name across changed views and uses its latest center", async () => {
    const { run, current, controls, input } = harness();
    const project = (x: number) =>
      visibleLiveControls(
        [
          { role: "AXButton", title: target.name, nx: 0, ny: 0, nw: 0.1, nh: 0.1 },
          { role: "AXTab", title: "文件夹", nx: 0.1, ny: 0, nw: 0.1, nh: 0.1 },
          { role: "AXTab", title: target.name, nx: x, ny: 0.2, nw: 0.1, nh: 0.1, selected: false },
        ],
        { x: 0, y: 0, width: 1000, height: 800 },
      );
    controls
      .mockResolvedValueOnce(project(0.1))
      .mockResolvedValueOnce(project(0.3))
      .mockResolvedValueOnce(project(0.7));
    input.mockImplementationOnce(async () => {
      current.mockReturnValue(next);
      return "confirmed";
    });
    expect(await run(choose, wait, choose)).toEqual({
      completedSteps: 3,
      results: [
        { kind: "click_control", status: "confirmed" },
        { kind: "wait_control", status: "matched" },
        { kind: "click_control", status: "confirmed" },
      ],
      verificationPending: false,
    });
    expect(input.mock.calls).toEqual([
      [{ kind: "click", nx: 0.15, ny: 0.25 }, source],
      [{ kind: "click", nx: 0.75, ny: 0.25 }, next],
    ]);
    expect(input.mock.calls[1]?.[1]).toBe(next);
  });

  it.each([choose, wait])("fails closed on duplicate matches for $kind even if only one is enabled", async (step) => {
    const { run, controls, input } = harness();
    controls.mockResolvedValue([tab, { ...tab, enabled: false, selected: true, center: [0, 0] }]);
    expect(await run(step, click)).toEqual({
      completedSteps: 0,
      results: [],
      stopped: "live_control_ambiguous",
      verificationPending: false,
    });
    expect(controls).toHaveBeenCalledTimes(1);
    expect(input).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "live_controls_unavailable"],
    [[], "live_control_missing"],
    [[{ ...tab, enabled: false }], "live_control_missing"],
    [
      [
        { ...tab, name: "文件夹" },
        { ...tab, role: "button" },
      ],
      "live_control_missing",
    ],
  ] satisfies [LiveControl[] | undefined, string][])(
    "requires a current, enabled and exact match %#",
    async (sample, stopped) => {
      const { run, controls, input } = harness();
      controls.mockResolvedValue(sample);
      expect(await run(choose, click)).toEqual({ completedSteps: 0, results: [], stopped, verificationPending: false });
      expect(input).not.toHaveBeenCalled();
    },
  );

  it.each(["enabled", "missing", "disabled", "unknown", "ambiguous", "unstable", "cancelled"] as const)(
    "checks the new view once when a button repaints during the read after its wait (%s)",
    async (state) => {
      const { run, controls, current, input, controller } = harness();
      const button = { role: "button", name: "Continue" };
      const before: LiveControl = { ...button, enabled: true, center: [0.4, 0.3] };
      const after: LiveControl = { ...before, center: [0.55, 0.45] };
      controls
        .mockResolvedValueOnce([before])
        .mockImplementationOnce(async () => {
          current.mockReturnValue(next);
          return [before];
        })
        .mockImplementationOnce(async () => {
          if (state === "cancelled") controller.abort();
          if (state === "unstable") current.mockReturnValue({ ...next, frameSeq: 12 });
          if (state === "disabled") return [{ ...after, enabled: false }];
          if (state === "unknown") return [{ ...button, center: after.center }];
          if (state === "missing") return [];
          if (state === "ambiguous") return [before, after];
          return [after];
        });
      const result = run({ kind: "wait_control", ...button }, { kind: "click_control", ...button });
      if (state === "cancelled") await expect(result).rejects.toMatchObject({ name: "AbortError" });
      else if (state === "enabled") {
        expect(await result).toMatchObject({ completedSteps: 2 });
        expect(input).toHaveBeenCalledWith({ kind: "click", nx: 0.55, ny: 0.45 }, next);
      } else {
        const stopped =
          state === "unstable"
            ? "stale_frame_nack"
            : state === "ambiguous"
              ? "live_control_ambiguous"
              : "live_control_missing";
        expect(await result).toMatchObject({ completedSteps: 1, stopped });
      }
      expect(controls).toHaveBeenCalledTimes(3);
      expect(input).toHaveBeenCalledTimes(state === "enabled" ? 1 : 0);
    },
  );

  it.each(["no wait", "other name", "selection", "intervening move", "other role", "geometry", "display", "older"])(
    "keeps unrelated actions pinned when a control read straddles a repaint (%s)",
    async (state) => {
      const { run, controls, current, input } = harness();
      const role = state === "other role" ? "tab" : "button";
      const initial = { ...tab, role, enabled: true };
      const prefix: LivePlanStep[] = [];
      if (state !== "no wait") {
        const name = state === "other name" ? "Other" : target.name;
        prefix.push({ kind: "wait_control", role, name, ...(state === "selection" ? { selected: false } : {}) });
        controls.mockResolvedValueOnce([{ ...initial, name }]);
      }
      if (state === "intervening move") prefix.push(move);
      controls.mockImplementationOnce(async () => {
        current.mockReturnValue({
          ...next,
          ...(state === "geometry" && { geometryEpoch: next.geometryEpoch + 1 }),
          ...(state === "display" && { displayId: 2 }),
          ...(state === "older" && { frameSeq: 9 }),
        });
        return [initial];
      });
      expect((await run(...prefix, { ...choose, role })).stopped).toBe("stale_frame_nack");
      expect(input).toHaveBeenCalledTimes(state === "intervening move" ? 1 : 0);
      expect(controls).toHaveBeenCalledTimes(state === "no wait" ? 1 : 2);
    },
  );

  it("discards a stale match and polls until selection is explicitly false on an enabled control", async () => {
    const { run, current, controls, input } = harness();
    controls
      .mockImplementationOnce(async () => {
        current.mockReturnValue(next);
        return [tab];
      })
      .mockResolvedValueOnce([{ ...tab, enabled: false }])
      .mockResolvedValueOnce([{ ...tab, selected: true }])
      .mockResolvedValueOnce([{ ...target, center: [0.5, 0.2] }])
      .mockResolvedValueOnce([tab]);
    expect(await run({ ...wait, timeoutMs: 5000 })).toEqual({
      completedSteps: 1,
      results: [{ kind: "wait_control", status: "matched" }],
      verificationPending: false,
    });
    expect(controls).toHaveBeenCalledTimes(5);
    expect(input).not.toHaveBeenCalled();
  });

  it.each(["once", "twice", "expired", "cancelled", "denied", "untyped", "lost", "ambiguous", "unknown", "click-read"])(
    "recovers only one bounded window read inside a button wait (%s)",
    async (state) => {
      const { run, current, input, controls, controller } = harness();
      const left = { role: "button", name: "Left", enabled: true, center: [0.2, 0.3] } as const;
      const right: LiveControl = { role: "button", name: "Right", enabled: true, center: [0.8, 0.4] };
      const button = { role: "button", name: "Right" };
      const expired = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expired.signal);
      const missed = new LiveControlReadTimeout("read timed out");
      controls.mockResolvedValueOnce([{ ...left, center: [0.2, 0.3] }]);
      controls.mockImplementationOnce(async () => {
        if (state === "cancelled") controller.abort(new Error("cancelled by operator"));
        if (state === "expired") expired.abort(new DOMException("deadline", "TimeoutError"));
        if (state === "denied") throw Object.assign(new Error("permission"), { code: "forbidden" });
        if (state === "untyped") throw new Error("read timed out");
        if (state === "click-read") return [right];
        current.mockReturnValue(next);
        throw missed;
      });
      if (state === "twice" || state === "click-read") controls.mockRejectedValueOnce(missed);
      else if (state === "lost") controls.mockResolvedValueOnce(undefined);
      else if (state === "ambiguous") controls.mockResolvedValueOnce([right, right]);
      controls.mockResolvedValue([right]);
      input.mockResolvedValueOnce("sent");
      if (state === "unknown")
        input.mockImplementationOnce(async () => {
          throw Object.assign(new Error(), { code: "input_unknown" });
        });
      try {
        const result = run(
          { kind: "click_control", role: "button", name: "Left" },
          { kind: "wait_control", ...button, timeoutMs: 2000 },
          { kind: "click_control", ...button },
        );
        if (state === "cancelled") {
          await expect(result).rejects.toThrow("cancelled by operator");
        } else {
          const reply = await result;
          if (state === "once") {
            expect(reply.completedSteps).toBe(3);
            expect(reply.results.map((r) => r.status)).toEqual(["sent", "matched", "confirmed"]);
            expect(input).toHaveBeenLastCalledWith({ kind: "click", nx: 0.8, ny: 0.4 }, next);
          } else {
            const expected = {
              expired: "live_control_timeout",
              denied: "forbidden",
              lost: "live_controls_unavailable",
              ambiguous: "live_control_ambiguous",
              unknown: "input_unknown",
            };
            expect(reply.stopped).toBe(expected[state as keyof typeof expected] ?? "live_tool_error");
          }
        }
        expect(input).toHaveBeenCalledTimes(state === "once" || state === "unknown" ? 2 : 1);
        expect(controls).toHaveBeenCalledTimes(
          state === "once" || state === "unknown"
            ? 4
            : ["cancelled", "expired", "untyped", "denied"].includes(state)
              ? 2
              : 3,
        );
        expect(timeout).toHaveBeenCalledExactlyOnceWith(2000);
      } finally {
        timeout.mockRestore();
      }
    },
  );

  it("expires an unmet wait without attempting the following click", async () => {
    const { run, controls, input } = harness();
    controls.mockResolvedValue([]);
    expect(await run({ ...wait, timeoutMs: 10 }, click)).toEqual({
      completedSteps: 0,
      results: [],
      stopped: "live_control_timeout",
      verificationPending: false,
    });
    expect(input).not.toHaveBeenCalled();
  });

  it("rejects a late match when the default wait deadline expires during a read", async () => {
    const { run, controller, controls, input } = harness();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    controls.mockImplementationOnce(async () => {
      deadline.abort(new DOMException("expired", "TimeoutError"));
      return [tab];
    });
    expect(await run(wait, click)).toMatchObject({ completedSteps: 0, stopped: "live_control_timeout" });
    expect(timeout).toHaveBeenCalledWith(1000);
    expect(controls.mock.calls[0]?.[0].aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    expect(input).not.toHaveBeenCalled();
  });

  it("never clicks the center from an inspection superseded in flight", async () => {
    const { run, current, controls, input } = harness();
    controls.mockImplementationOnce(async () => {
      current.mockReturnValue(next);
      return [tab];
    });
    expect(await run(choose)).toMatchObject({ completedSteps: 0, stopped: "stale_frame_nack" });
    expect(controls).toHaveBeenCalledTimes(1);
    expect(input).not.toHaveBeenCalled();
  });
});

describe("focus and frame authority", () => {
  it.each(["input", "search", "combo"])(
    "types into one focused, enabled %s and omits the contents from the receipt",
    async (role) => {
      const { run, controls, input } = harness();
      controls.mockResolvedValue([tab, { ...focused, role, enabled: true }]);
      expect(await run(text)).toEqual({
        completedSteps: 1,
        results: [{ kind: "text", status: "confirmed" }],
        verificationPending: false,
      });
      expect(input).toHaveBeenCalledExactlyOnceWith(text, source);
    },
  );

  it.each([
    { sample: undefined },
    { sample: [] },
    { sample: [tab] },
    { sample: [{ ...tab, focused: true }] },
    { sample: [{ ...focused, enabled: false }] },
    { sample: [focused, { ...tab, focused: true }] },
  ] satisfies { sample: LiveControl[] | undefined }[])(
    "refuses unverifiable or ambiguous text focus %#",
    async ({ sample }) => {
      const { run, controls, input } = harness();
      controls.mockResolvedValue(sample);
      expect(await run(text, choose)).toEqual({
        completedSteps: 0,
        results: [],
        stopped: "live_focus_unverified",
        verificationPending: false,
      });
      expect(input).not.toHaveBeenCalled();
    },
  );

  it("rechecks the frame after reading text focus", async () => {
    const { run, current, controls, input } = harness();
    controls.mockImplementationOnce(async () => {
      current.mockReturnValue(next);
      return [focused];
    });
    expect(await run(text)).toMatchObject({ completedSteps: 0, stopped: "stale_frame_nack" });
    expect(input).not.toHaveBeenCalled();
  });

  it.each([move, click, wheel, text, key])(
    "does not rebind $kind to a new frame with old coordinates",
    async (step) => {
      const { run, controls, current, input } = harness();
      current.mockReturnValue({ ...next, geometryEpoch: source.geometryEpoch + 1 });
      expect(await run(step)).toMatchObject({ completedSteps: 0, stopped: "stale_frame_nack" });
      expect(input).not.toHaveBeenCalled();
      expect(controls).not.toHaveBeenCalled();
    },
  );

  it("honors a geometry rejection from the runner even with a matching named control", async () => {
    const { run, controls, current, input } = harness();
    controls.mockImplementationOnce(async () => {
      current.mockImplementation(() => {
        throw Object.assign(new Error("resized"), { code: "stale_frame_nack" });
      });
      return [tab];
    });
    expect(await run(choose)).toMatchObject({ completedSteps: 0, stopped: "stale_frame_nack" });
    expect(input).not.toHaveBeenCalled();
  });

  it.each([click, wheel, choose, text, key])(
    "retires raw actions after $kind even when the source frame is unchanged",
    async (step) => {
      const { run, controls, input } = harness();
      controls.mockResolvedValue([tab, focused]);
      expect(await run(step, click)).toEqual({
        completedSteps: 1,
        results: [{ kind: step.kind, status: "confirmed" }],
        stopped: "stale_frame_nack",
        verificationPending: false,
      });
      expect(input).toHaveBeenCalledTimes(1);
    },
  );
});

describe("input receipts and cancellation", () => {
  it("keeps a sent input pending across matched conditions and later confirmations", async () => {
    const { run, input } = harness();
    input.mockResolvedValueOnce("sent");
    expect(await run(wheel, wait, choose)).toEqual({
      completedSteps: 3,
      results: [
        { kind: "wheel", status: "sent" },
        { kind: "wait_control", status: "matched" },
        { kind: "click_control", status: "confirmed" },
      ],
      verificationPending: true,
    });
    expect(input.mock.calls).toEqual([
      [wheel, source],
      [{ kind: "click", nx: 0.65, ny: 0.25 }, source],
    ]);
  });

  it.each(["input_unknown", "unexpected status", "permission_denied", "uncoded"])(
    "stops on %s and never retries a failed action or leaks the exception",
    async (fault) => {
      const { run, stream, input, controls } = harness();
      input.mockResolvedValueOnce("confirmed");
      // A driver can violate its declared return type at runtime.
      if (fault === "unexpected status") input.mockResolvedValueOnce("unknown" as never);
      else
        input.mockRejectedValueOnce(
          Object.assign(new Error("private driver detail"), fault === "uncoded" ? {} : { code: fault }),
        );
      const steps = [move, click, choose];
      const result = await run(...steps);
      stream.finish({ steps });
      const unknown = fault === "input_unknown" || fault === "unexpected status";
      expect(result).toEqual({
        completedSteps: 1,
        results: [{ kind: "pointer_move", status: "confirmed" }],
        stopped: unknown ? "input_unknown" : fault === "uncoded" ? "live_tool_error" : fault,
        verificationPending: unknown,
      });
      expect(input.mock.calls).toEqual([
        [move, source],
        [click, source],
      ]);
      expect(controls).not.toHaveBeenCalled();
    },
  );

  it.each(["confirmed", "lease_denied"])(
    "propagates cancellation awaiting final arguments after %s and ignores a late completion",
    async (status) => {
      vi.useFakeTimers();
      const { run, controller, stream, input } = harness();
      if (status === "lease_denied") input.mockRejectedValueOnce({ code: status });
      const receipt = run();
      stream.push(`{"steps":[${JSON.stringify(move)},`);
      await vi.advanceTimersByTimeAsync(0);
      const reason = new Error("superseded");
      controller.abort(reason);
      stream.finish({ steps: [move, click] });
      await expect(receipt).rejects.toBe(reason);
      expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([wait, choose, text])("propagates user cancellation during the control read for $kind", async (step) => {
    const { run, controls, controller, input } = harness();
    const reason = new Error("user took control");
    controls.mockImplementationOnce(async () => {
      controller.abort(reason);
      return [tab, focused];
    });
    await expect(run(step, click)).rejects.toBe(reason);
    expect(controls.mock.calls[0]?.[0].aborted).toBe(true);
    expect(input).not.toHaveBeenCalled();
  });

  it("does not overlap inputs or start the remaining action after an interrupted dispatch settles", async () => {
    vi.useFakeTimers();
    const { run, controller, input } = harness();
    let release!: () => void;
    const ack = new Promise<void>((resolve) => {
      release = resolve;
    });
    input.mockImplementationOnce(async () => {
      await ack;
      return "confirmed";
    });
    const receipt = run(move, click);
    await vi.advanceTimersByTimeAsync(0);
    expect(input).toHaveBeenCalledExactlyOnceWith(move, source);
    const reason = new Error("barge-in");
    controller.abort(reason);
    release();
    await expect(receipt).rejects.toBe(reason);
    expect(input).toHaveBeenCalledTimes(1);
  });
});
