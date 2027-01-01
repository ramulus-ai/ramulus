import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Glyph } from "../icons.tsx";
import { TabVisibilityContext } from "../shell/context.ts";
import { OrchestrationDot, RunningSegment } from "../workbench/OrchestrationStatus.tsx";
import { setWindowInactive } from "../workbench/use-now.ts";
import { useSettledActivity } from "../workbench/use-settled-activity.ts";
import {
  advancePastActiveVisualFence,
  computeSmoothStreamCps,
  streamBufferMs,
  updateArrivalRateEwma,
  useSmoothStream,
  useSmoothStreamFrame,
} from "../workbench/use-smooth-stream.ts";
import { Collapsible } from "./Collapsible.tsx";

afterEach(() => {
  cleanup();
  setWindowInactive(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("cancels queued reveals on native hide and resumes at the latest text without replay", () => {
  vi.useFakeTimers();
  const frames = vi.spyOn(globalThis, "requestAnimationFrame");
  const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");
  let text = "";
  const { result, rerender } = renderHook(() => useSmoothStream(text, true));
  text = "开始".repeat(200);
  rerender();
  expect(result.current.length).toBeLessThan(text.length);
  const queued = frames.mock.results.at(-1)?.value;
  expect(queued).toBeDefined();
  act(() => setWindowInactive(true));
  expect(cancel).toHaveBeenCalledWith(queued);
  frames.mockClear();
  text += "下一段".repeat(200);
  rerender();
  act(() => vi.advanceTimersByTime(2000));
  act(() => setWindowInactive(false));
  expect(result.current).toBe(text);
  expect(frames).not.toHaveBeenCalled();
  text += "恢复".repeat(200);
  rerender();
  expect(result.current.length).toBeLessThan(text.length);
  expect(frames).toHaveBeenCalledTimes(1);
});

it("stops observing tab, window and reduced motion once a streamed message finishes", () => {
  const seen = vi.fn();
  const remove = vi.fn();
  const match = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: remove }));
  vi.stubGlobal("matchMedia", match);
  function Message({ streaming }: { streaming: boolean }) {
    seen(useSmoothStreamFrame("done", streaming).text);
    return null;
  }
  const done = <Message streaming={false} />;
  const view = (hidden: boolean, child: ReactNode) => (
    <TabVisibilityContext.Provider value={hidden}>{child}</TabVisibilityContext.Provider>
  );
  const { rerender } = render(view(false, <Message streaming />));
  match.mockClear();
  rerender(view(false, <Message streaming />));
  expect(match).not.toHaveBeenCalled();
  rerender(view(false, done));
  expect(remove).toHaveBeenCalledTimes(1);
  seen.mockClear();
  rerender(view(true, done));
  act(() => setWindowInactive(true));
  rerender(view(false, done));
  act(() => setWindowInactive(false));
  expect(seen).not.toHaveBeenCalled();
});

it("reveals the first grapheme of a new packet immediately without replaying existing text", () => {
  vi.useFakeTimers();
  const text = "👩🏽‍💻开始核对文档里的中英文引用。";
  const fresh = renderHook(() => useSmoothStreamFrame(text, true, true));
  const restored = renderHook(() => useSmoothStreamFrame(text, true));
  expect(fresh.result.current.text).toBe("👩🏽‍💻");
  expect(restored.result.current.text).toBe(text);
  act(() => vi.advanceTimersByTime(80));
  expect(fresh.result.current.text.length).toBeGreaterThan("👩🏽‍💻".length);
  expect(fresh.result.current.text.length).toBeLessThan(text.length);
  act(() => vi.advanceTimersByTime(650));
  expect(fresh.result.current.text).toBe(text);
});

it("keeps a fresh visual fence on the fast path without skipping its trailing prose", () => {
  const visual = "```genui\n<div>Preview</div>\n```\n";
  const { result } = renderHook(() => useSmoothStreamFrame(`${visual}后面的正文`, true, true));
  expect(result.current.text).toBe(visual);
});

it("keeps the same arrival rate across packet splits and eases the last few glyphs", () => {
  const whole = updateArrivalRateEwma(40, 12, 100);
  const split = updateArrivalRateEwma(updateArrivalRateEwma(40, 6, 50), 6, 50);
  expect(split).toBeCloseTo(whole, 5);
  const cps = (backlog: number) => computeSmoothStreamCps({ arrivalCps: 60, backlog, draining: false });
  expect(cps(1)).toBeLessThan(cps(5));
  expect(cps(5)).toBeLessThan(cps(12));
  expect(cps(12)).toBe(60);
});

function mockStreamFrames(hz: number) {
  let now = 1000;
  let next: FrameRequestCallback | null = null;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
    next = cb;
    return 1;
  });
  vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {
    next = null;
  });

  return () => {
    now += 1000 / hz;
    const tick: FrameRequestCallback | null = next;
    next = null;
    if (tick) act(() => tick(now));
  };
}

it.each([60, 120])("paces small and clustered Chinese deltas without stalls at %i Hz", (hz) => {
  const step = mockStreamFrames(hz);
  for (const packets of [
    [[5, 250]],
    [
      [6, 50],
      [6, 50],
      [6, 450],
    ],
  ] as const) {
    let text = "";
    const { result, rerender, unmount } = renderHook(() => useSmoothStream(text, true));
    let gap = 0;
    let longest = 0;
    for (let cycle = 0; cycle < 10; cycle++) {
      for (const [size, interval] of packets) {
        text += "字".repeat(size);
        rerender();
        for (let frame = 0; frame < (hz * interval) / 1000; frame++) {
          const before = result.current.length;
          step();
          gap++;
          if (result.current.length > before) gap = 0;
          if (cycle >= 3) longest = Math.max(longest, gap);
        }
      }
      expect(text.length - result.current.length).toBeLessThanOrEqual(5);
    }
    expect((longest * 1000) / hz).toBeLessThan(80);
    unmount();
  }
});

it.each([30, 60, 120])("keeps continuous fast output close to the newest packet at %i Hz", (hz) => {
  const step = mockStreamFrames(hz);
  let text = "";
  const { result, rerender } = renderHook(() => useSmoothStream(text, true));
  // 200 characters/s. At each delivery boundary the queue should have
  // less than one 200 ms window left, even on a lower refresh display.
  for (let packet = 0; packet < 30; packet++) {
    text += "字".repeat(20);
    rerender();
    for (let frame = 0; frame < hz / 10; frame++) step();
    if (packet >= 10) {
      expect(text.length - result.current.length).toBeLessThan(40);
      expect(result.current.length).toBeLessThan(text.length);
    }
  }
});

it.each([60, 120])("skips space-only renders and drains a short suffix on successive frames at %i Hz", (hz) => {
  const step = mockStreamFrames(hz);
  let live = true;
  let text = "检查";
  const { result, rerender } = renderHook(() => useSmoothStream(text, live));
  text += " Markdown 完成";
  rerender();
  for (let frame = 0; frame < hz / 4 && result.current !== "检查 Markdown"; frame++) {
    step();
    expect(result.current).not.toBe("检查 ");
  }
  expect(result.current).toBe("检查 Markdown");
  live = false;
  rerender();
  step();
  expect(result.current).toBe("检查 Markdown 完");
  step();
  expect(result.current).toBe(text);
  text += " ";
  live = true;
  rerender();
  for (let i = 0; i < hz / 4; i++) step();
  expect(result.current).toBe(text);
});

it("times the second delivery from the mounted first packet and forgets the rate after a pause", () => {
  const step = mockStreamFrames(60);
  let text = "字".repeat(32);
  const { result, rerender } = renderHook(() => useSmoothStreamFrame(text, true, true));
  expect(result.current.text).toBe("字");
  for (let i = 0; i < 42; i++) step();
  text += "字".repeat(32);
  rerender();
  for (let i = 0; i < 30; i++) step();
  expect(result.current.text.length).toBeLessThan(text.length);
  for (let i = 0; i < 60; i++) step();
  expect(result.current.text).toBe(text);
  text += "新的段落";
  rerender();
  for (let i = 0; i < 4; i++) step();
  expect(result.current.text).toBe(text.slice(0, -3));
});

it.each([60, 120])("keeps a 700ms delivery cadence flowing at %i Hz without accumulating lag", (hz) => {
  const step = mockStreamFrames(hz);
  let text = "";
  let live = true;
  const { result, rerender } = renderHook(() => useSmoothStream(text, live));
  for (let i = 0; i < 7; i++) {
    text += "字".repeat(32);
    rerender();
    if (i === 0) expect(result.current).toBe("字");
    for (let frame = 0; frame < hz * 0.7; frame++) {
      step();
      if (i >= 3 && frame === hz * 0.6 - 1) {
        expect(result.current.length).toBeLessThan(text.length);
      }
    }
    expect(text.length - result.current.length).toBeLessThanOrEqual(2);
  }
  text += "最后一批".repeat(6);
  rerender();
  live = false;
  rerender();
  for (let frame = 0; frame < hz * 0.18; frame++) step();
  expect(result.current).toBe(text);
});

it("does not stretch first packets, fast deliveries, large catch-ups or outages", () => {
  const speed = (deliveryGapMs: number, backlog = 32) =>
    computeSmoothStreamCps({
      bufferMs: streamBufferMs(deliveryGapMs, false),
      backlog,
      arrivalCps: 45,
      draining: false,
    });
  expect(speed(160)).toBe(speed(0));
  expect(speed(700)).toBeLessThan(speed(0));
  expect(speed(2500)).toBe(speed(0));
  expect(speed(700, 900)).toBe(speed(0, 900));
});

it("spreads regular packets across their arrival interval and drains on completion", () => {
  vi.useFakeTimers();
  let text = "";
  let streaming = true;
  const { result, rerender } = renderHook(() => useSmoothStream(text, streaming));
  const packet = "字".repeat(16);
  for (let i = 0; i < 12; i++) {
    text += packet;
    rerender();
    act(() => vi.advanceTimersByTime(260));
    if (i >= 8) {
      // Do not sprint to the end of each packet then wait for the next.
      expect(result.current.length).toBeLessThan(text.length);
      expect(text.length - result.current.length).toBeLessThan(8);
    }
    act(() => vi.advanceTimersByTime(110));
  }
  text += packet;
  rerender();
  streaming = false;
  rerender();
  act(() => vi.advanceTimersByTime(180));
  expect(result.current).toBe(text);
});

it("checkpoints ordinary code without interpreting embedded shorter fences as previews", () => {
  const cursor = { source: "", offset: 0 };
  const prefix = `\`\`\`\`ts\n${"```html\n<div />\n```\n".repeat(500)}`;
  const text = `${prefix}foo\n\`\`\`\`\n~~~svg\n<svg/>\n~~~\nend`;
  expect(advancePastActiveVisualFence(text, prefix.length + 1, cursor)).toBe(prefix.length + 1);
  expect(cursor.offset).toBe(prefix.length);
  expect(advancePastActiveVisualFence(text, text.indexOf("<svg"), cursor)).toBe(text.indexOf("end"));
  expect(advancePastActiveVisualFence(text, 12, cursor)).toBe(12);
  expect(advancePastActiveVisualFence("~~~html\n<div>", 9, cursor)).toBe(13);
});

it("checkpoints visual preview lines and handles split markers, rewrites and following prose", () => {
  const cursor = { source: "", offset: 0 };
  const body = `Intro\n~~~html\n${"<p>Preview</p>\n".repeat(500)}`;
  const partial = `${body}~~`;
  expect(advancePastActiveVisualFence(partial, body.length, cursor)).toBe(partial.length);
  expect(cursor.offset).toBe(body.length);
  const complete = `${partial}~\nDone`;
  expect(advancePastActiveVisualFence(complete, partial.length, cursor)).toBe(complete.indexOf("Done"));
  for (const source of ["Intro\n~", "Intro\n~~", "Intro\n~~~svg\n<svg/>", complete.replace("html", "ts")]) {
    const index = source.length - 1;
    expect(advancePastActiveVisualFence(source, index, cursor)).toBe(advancePastActiveVisualFence(source, index));
  }
});

it("resumes the visual fence scan only after complete lines outside fences", () => {
  const cursor = { source: "", offset: 0 };
  const prefix = "```ts\nconst value = 1\n```\n".repeat(20);
  const text = `${prefix}prose\n\`\`\`html\n<body>demo\n\`\`\`\nafter`;
  expect(advancePastActiveVisualFence(text, prefix.length + 1, cursor)).toBe(prefix.length + 1);
  expect(cursor.offset).toBe(prefix.length);
  for (const sample of [text, `${text}\n~~~genui\nwidget`, text.replace("ts", "svg"), text.slice(0, 45)]) {
    for (let index = 1; index < sample.length; index += 7) {
      expect(advancePastActiveVisualFence(sample, index, cursor)).toBe(advancePastActiveVisualFence(sample, index));
    }
  }
});

it("observes only running marks, shares one observer, and clears stale clipping on reuse", () => {
  vi.useFakeTimers();
  const frames = vi.spyOn(globalThis, "requestAnimationFrame");
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  let emit: (target: Element, isIntersecting: boolean) => void;
  const created = vi.fn();
  class Observer {
    observe = observe;
    unobserve = unobserve;
    disconnect = disconnect;
    constructor(notify: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      created();
      emit = (target, isIntersecting) => notify([{ target, isIntersecting }]);
    }
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  const marks = (running: boolean) => (
    <>
      <Glyph label="A" state={running ? "running" : "done"} />
      <Glyph label="B" state="running" />
      <Glyph label="C" state="idle" />
    </>
  );
  const { getByLabelText, rerender, unmount } = render(marks(true));
  expect(created).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledTimes(2);
  const a = getByLabelText("A");
  const b = getByLabelText("B");
  emit!(a, true);
  expect(frames).not.toHaveBeenCalled();
  emit!(a, false);
  emit!(b, false);
  expect(frames).toHaveBeenCalledTimes(1);
  expect(a.dataset.motionHidden).toBeUndefined();
  emit!(b, true);
  vi.advanceTimersToNextFrame();
  expect(a.dataset.motionHidden).toBe("true");
  expect(b.dataset.motionHidden).toBeUndefined();
  emit!(a, true);
  vi.advanceTimersToNextFrame();
  expect(a.dataset.motionHidden).toBeUndefined();
  emit!(a, false);
  emit!(b, false);
  rerender(marks(false));
  expect(unobserve).toHaveBeenCalledWith(a);
  emit!(a, false);
  vi.advanceTimersToNextFrame();
  expect(a.dataset.motionHidden).toBeUndefined();
  expect(b.dataset.motionHidden).toBe("true");
  emit!(b, true);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  expect(b.dataset.motionHidden).toBeUndefined();
  expect(unobserve).toHaveBeenCalledWith(b);
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it("releases running indicators on completion and after an interrupted collapse finishes", () => {
  vi.useFakeTimers();
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    },
  );
  const card = (open: boolean, running: boolean) => (
    <Collapsible open={open}>
      <OrchestrationDot tone={running ? "run" : "ok"} running={running} />
      {running && <RunningSegment count={2} />}
    </Collapsible>
  );
  const { container, rerender } = render(card(true, true));
  expect(observe).toHaveBeenCalledTimes(2);
  const dot = container.querySelector(".orch-corner-dot");
  rerender(card(false, true));
  rerender(card(true, true));
  act(() => vi.advanceTimersByTime(350));
  expect(container.querySelector(".orch-corner-dot")).toBe(dot);
  expect(unobserve).not.toHaveBeenCalled();
  rerender(card(true, false));
  expect(unobserve).toHaveBeenCalledTimes(2);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(container.querySelector(".is-pulse")).toBeNull();
  rerender(card(true, true));
  rerender(card(false, true));
  act(() => vi.advanceTimersByTime(350));
  expect(container.querySelector(".orch-corner-dot")).toBeNull();
  expect(unobserve).toHaveBeenCalledTimes(4);
  expect(disconnect).toHaveBeenCalledTimes(2);
});

it("drops the live activity delay when hidden and shows the latest phase immediately on return", () => {
  vi.useFakeTimers();
  let hidden = false;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TabVisibilityContext.Provider value={hidden}>{children}</TabVisibilityContext.Provider>
  );
  let thinking = true;
  const { result, rerender } = renderHook(
    () => useSettledActivity(thinking ? { kind: "thinking", preview: null } : { kind: "working" }),
    { wrapper },
  );
  const timers = vi.getTimerCount();
  thinking = false;
  rerender();
  expect(result.current.kind).toBe("thinking");
  expect(vi.getTimerCount()).toBe(timers + 1);
  hidden = true;
  rerender();
  expect(vi.getTimerCount()).toBe(timers);
  hidden = false;
  rerender();
  expect(result.current.kind).toBe("working");
});
