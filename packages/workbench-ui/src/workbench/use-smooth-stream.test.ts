import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { STREAM_MAX_CPS, StreamReconnectContext, useSmoothStream } from "./use-smooth-stream.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function liveStream(prefix = "") {
  let now = 0;
  let text = prefix;
  let pending: FrameRequestCallback | undefined;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
    if (pending) throw new Error("More than one stream frame queued");
    pending = callback;
    return 1;
  });
  vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {
    pending = undefined;
  });
  let reconnecting = false;
  const { result, rerender, unmount } = renderHook(() => useSmoothStream(text, true), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(StreamReconnectContext.Provider, { value: reconnecting }, children),
  });
  return {
    reconnect(value: boolean) {
      reconnecting = value;
      rerender();
    },
    append(at: number, count: number | string) {
      now = at;
      text += typeof count === "string" ? count : "字".repeat(count);
      rerender();
    },
    frame(at: number) {
      now = at;
      const callback = pending;
      pending = undefined;
      if (callback) act(() => callback(at));
      return result.current.length;
    },
    close() {
      unmount();
      expect(pending).toBeUndefined();
    },
  };
}

it.each([60, 90, 120])("keeps sustained fast streams moving through the last packet at %i Hz", (hz) => {
  const stream = liveStream();
  let delivered = 0;
  let shown = 0;
  const width = 67;
  const completedAt: number[] = [];
  const steps: number[] = [];
  for (let frame = 1; frame <= hz * 2; frame++) {
    const at = (frame * 1000) / hz;
    const due = Math.min(96, Math.floor((frame * 60) / hz));
    if (delivered < due) {
      stream.append(at, width);
      delivered++;
    }
    const next = stream.frame(at);
    if (shown > 0 && shown < width * 96) steps.push(next - shown);
    while ((completedAt.length + 1) * width <= next) completedAt.push(at);
    shown = next;
  }
  expect(completedAt).toHaveLength(96);
  expect(Math.min(...steps)).toBeGreaterThan(0);
  expect(Math.max(...steps)).toBeLessThanOrEqual(Math.ceil((width * 60 * 1.5) / hz));
  const intervals = completedAt.slice(1).map((at, i) => at - (completedAt[i] ?? 0));
  expect(Math.max(...intervals)).toBeLessThanOrEqual(1000 / 30 + 0.01);
  expect(completedAt[95]! - 1600).toBeLessThanOrEqual(180);
  stream.close();
});

it.each([60, 90, 120])("paces a sustained GFM table without building up a second catch-up window at %i Hz", (hz) => {
  const header = "Name | Value | Hint\n--- | --- | ---\n";
  const stream = liveStream(header);
  const packet = (i: number) =>
    `Entry ${String(i).padStart(4, "0")} | **update** | text for an ordinary live table row\n`;
  const width = packet(0).length;
  let delivered = 0;
  let shown = 0;
  const seen: number[] = [];
  const maximums: number[] = [];
  for (let frame = 0; frame < hz * 3; frame++) {
    const now = (frame * 1000) / hz;
    const due = Math.min(120, 1 + Math.floor((frame * 60) / hz));
    while (delivered < due) stream.append(now, packet(delivered++));
    const latest = stream.frame(now) - header.length;
    if (shown < delivered * width) maximums.push(latest - shown);
    while (latest >= (seen.length + 1) * width) seen.push(now);
    shown = latest;
  }
  stream.close();
  expect(seen).toHaveLength(120);
  const waits = seen.map((end, i) => end - (1000 * i) / 60).sort((a, b) => a - b);
  // Allow a short jitter buffer, but not a second buffer of velocity damping.
  expect(waits[113]).toBeLessThanOrEqual(100 + 0.01);
  expect(Math.min(...maximums)).toBeGreaterThan(0);
  expect(Math.max(...maximums)).toBeLessThanOrEqual(Math.ceil((width * 60 * 1.5) / hz));
});

it.each([30, 40])("keeps a fast producer in reach when several packets share a %i Hz frame", (hz) => {
  const stream = liveStream();
  const width = 72;
  let delivered = 0;
  let shown = 0;
  const steps: number[] = [];
  const delays: number[] = [];
  for (let frame = 1; frame <= 4 * hz; frame++) {
    const now = (frame * 1000) / hz;
    const due = Math.floor((frame * 60) / hz);
    stream.append(now, (due - delivered) * width);
    delivered = due;
    const next = stream.frame(now);
    if (frame > hz) {
      steps.push(next - shown);
      delays.push(((delivered * width - next) * 1000) / (width * 60));
    }
    shown = next;
  }
  expect(Math.min(...steps)).toBeGreaterThan(0);
  expect(Math.max(...steps)).toBeLessThanOrEqual(Math.ceil((width * 60 * 1.5) / hz));
  expect(Math.min(...delays)).toBeGreaterThan(0);
  expect(Math.max(...delays)).toBeLessThanOrEqual(100);
  // A blocked frame must not dump the rest of the buffer.
  const resumed = stream.frame(4500);
  expect(resumed - shown).toBeLessThan(width * 2);
  expect(resumed).toBeLessThan(delivered * width);
  stream.close();
});

it.each([60, 90, 120])("avoids a cold stall between the first short words at %i Hz", (hz) => {
  const stream = liveStream();
  const words: number[] = [];
  let delivered = 0;
  for (let frame = 1; frame <= hz; frame++) {
    const at = (frame * 1000) / hz;
    if (delivered < Math.floor((frame * 60) / hz)) {
      stream.append(at, " word");
      delivered++;
    }
    const shown = stream.frame(at);
    while (shown >= (words.length + 1) * 5) words.push(at);
  }
  expect(words.length).toBeGreaterThan(45);
  expect(words[0]).toBeLessThanOrEqual(70);
  const gaps = words.slice(1).map((at, i) => at - words[i]!);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(50.01);
  expect(Math.min(...gaps)).toBeGreaterThan(0);
  stream.close();
});

it.each([60, 90, 120])(
  "reveals the first buffered short word after an existing prefix on the first frame at %i Hz",
  (hz) => {
    const prefix = "Already visible";
    const stream = liveStream(prefix);
    stream.append(500, " word");
    expect(stream.frame(500 + 1000 / hz)).toBe(prefix.length + 5);
    stream.append(530, " continuation of the paragraph");
    expect(stream.frame(530 + 1000 / hz)).toBeLessThan(prefix.length + 5 + 30);
    stream.close();
  },
);

it.each([60, 90, 120])("does not spend a frame on a leading separator after visible prose at %i Hz", (hz) => {
  const prefix = "Already visible";
  const stream = liveStream(prefix);
  const visible: number[] = [];
  const commits: number[] = [];
  let delivered = 0;
  let prev = prefix.length;
  for (let frame = 0; frame < hz; frame++) {
    const at = (frame * 1000) / hz;
    while (delivered <= Math.floor((frame * 60) / hz)) {
      stream.append(at, " word");
      delivered++;
    }
    const length = stream.frame(at);
    if (length > prev) commits.push(length - prefix.length);
    prev = length;
    while (length >= prefix.length + (visible.length + 1) * 5) visible.push(at);
  }
  expect(commits[0]).toBe(5);
  expect(visible[0]).toBeLessThanOrEqual(1000 / 30 + 0.01);
  expect(visible.length).toBeGreaterThan(45);
  const gaps = visible.slice(1).map((at, i) => at - visible[i]!);
  expect(Math.min(...gaps)).toBeGreaterThan(0);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(50.01);
  stream.close();
});

it.each([60, 90, 120])("spreads buffered words over a short transport interruption at %i Hz", (hz) => {
  function replay(signal: boolean) {
    const prefix = "Already visible";
    const stream = liveStream(prefix);
    let delivered = 0;
    let shown = 0;
    let last = 0;
    let maximum = 0;
    let completed = 0;
    const before: number[] = [];
    for (let frame = 1; frame <= hz * 4; ++frame) {
      const at = (frame * 1000) / hz;
      const due = Math.min(180, Math.floor((frame * 60) / hz));
      if (due > delivered && (due <= 60 || due >= 72)) {
        stream.append(at, " word".repeat(due - delivered));
        delivered = due;
      }
      if (signal && (frame === hz || frame === Math.ceil(hz * 1.2))) stream.reconnect(frame === hz);
      const next = stream.frame(at) - prefix.length;
      expect(next).toBeGreaterThanOrEqual(shown);
      expect(next).toBeLessThanOrEqual(delivered * 5);
      if (frame < hz) before.push(next);
      if (next > shown) {
        if (at >= 1000 && at <= 1500) maximum = Math.max(maximum, at - last);
        last = at;
        if (next === 180 * 5) completed = at;
      }
      shown = next;
    }
    stream.close();
    expect(shown).toBe(180 * 5);
    return { before, maximum, completed };
  }
  const normal = replay(false);
  const retry = replay(true);
  expect(retry.before).toEqual(normal.before);
  expect(retry.maximum).toBeLessThan(normal.maximum);
  expect(retry.completed).toBeLessThanOrEqual(normal.completed + 1000 / hz);
});

it.each([60, 90, 120])("drains the extra word backlog after a reconnect at %i Hz", (hz) => {
  const prefix = "Already visible";
  const stream = liveStream(prefix);
  let delivered = 0;
  let shown = 0;
  const lag: number[] = [];
  const steps: number[] = [];
  for (let frame = 0; frame < hz * 3; frame++) {
    const at = (frame * 1000) / hz;
    // The SDK publishes twelve words together after a 200 ms connection gap.
    const due = Math.floor((frame * 60) / hz) + 1;
    if (due > delivered && (due <= 60 || due >= 72)) {
      stream.append(at, " word".repeat(due - delivered));
      delivered = due;
    }
    const next = stream.frame(at) - prefix.length;
    if (at >= 1200) steps.push(next - shown);
    if (at >= 2000) lag.push(delivered * 5 - next);
    shown = next;
  }
  stream.close();
  // Recover within one second at 300 chars/s, keeping a small jitter buffer.
  // Snap whole words without dumping a frame's worth of delayed packets.
  expect(Math.max(...steps)).toBeLessThanOrEqual(10);
  expect(Math.max(...lag)).toBeLessThanOrEqual(30);
});

it.each([60, 90, 120])("keeps the last short word together before the producer commits at %i Hz", (hz) => {
  const prefix = "Already visible";
  const stream = liveStream(prefix);
  let delivered = 0;
  const tail: number[] = [];
  for (let frame = 0; frame < hz * 2; frame++) {
    const at = (frame * 1000) / hz;
    while (delivered < 60 && delivered <= Math.floor((frame * 60) / hz)) {
      stream.append(at, " word");
      delivered++;
    }
    const visible = stream.frame(at) - prefix.length;
    if (visible > 59 * 5) tail.push(visible - 59 * 5);
    if (visible === 60 * 5) break;
  }
  expect(tail).toEqual([5]);
  stream.close();
});

it("starts pacing after two initial updates coalesced inside one frame", () => {
  const stream = liveStream();
  stream.append(60, " word");
  stream.append(64, " word word");
  const visible: number[] = [];
  for (let frame = 0; frame < 24; frame++) {
    const at = 83 + (frame * 1000) / 60;
    stream.append(at, " word");
    const shown = stream.frame(at);
    while (shown >= (visible.length + 1) * 5) visible.push(at);
  }
  expect(visible.length).toBeGreaterThan(15);
  expect(Math.max(...visible.slice(1).map((at, i) => at - visible[i]!))).toBeLessThanOrEqual(50.01);
  stream.close();
});

it("does not stall repeatedly after a coalesced first pair of short words", () => {
  const prefix = "Already visible";
  const stream = liveStream(prefix);
  // Rounded publication times from the phone replay. Animation frames and
  // deliveries do not share a deadline on the first three updates.
  const arrivals = [
    [53, 2],
    [68, 1],
    [84, 1],
    [101, 1],
    [118, 1],
    [136, 2],
    [159, 1],
    [185, 1],
  ] as const;
  let i = 0;
  let previous = 0;
  let stalls = 0;
  for (let frame = 0; frame < 10; frame++) {
    const at = 56 + (frame * 1000) / 60;
    while (i < arrivals.length && arrivals[i]![0] <= at) {
      const [time, count] = arrivals[i++]!;
      stream.append(time, " word".repeat(count));
    }
    const shown = stream.frame(at) - prefix.length;
    if (shown === previous) stalls++;
    expect(shown - previous).toBeLessThanOrEqual(5);
    previous = shown;
  }
  stream.close();
  expect(stalls).toBeLessThanOrEqual(1);
});

it("waits for the exact 8 ms frame deadline with fractional timestamps", () => {
  const stream = liveStream();
  stream.append(500, 120);
  const shown = stream.frame(508.3);
  expect(stream.frame(516.2)).toBe(shown);
  expect(stream.frame(516.3)).toBeGreaterThan(shown);
  stream.close();
});

it("keeps deliveries at the 50 ms boundary independent of the clock origin", () => {
  function trace(origin: number) {
    const stream = liveStream();
    const lengths: number[] = [];
    for (let i = 0; i < 12; i++) {
      const at = origin + i * 50;
      stream.append(at, 12);
      for (const offset of [0, 16, 32]) lengths.push(stream.frame(at + offset));
    }
    stream.close();
    return lengths;
  }
  // 2090.3 - 2040.3 rounds to slightly more than 50.
  expect(trace(1740.3)).toEqual(trace(1740));
});

it.each([60, 90, 120])("keeps steady text flowing through paired arrivals at %i Hz", (hz) => {
  const stream = liveStream();
  let delivered = 0;
  let shown = 0;
  const steps: number[] = [];
  const backlogs: number[] = [];
  for (let frame = 1; frame <= hz; frame++) {
    const at = 1000 + (frame * 1000) / hz;
    const due = Math.floor((frame * 60) / hz);
    // After 300 ms of regular traffic, every third delivery shares a clock reading with its predecessor.
    const ready = due > 18 && due % 3 === 2 ? due - 1 : due;
    while (delivered < ready) {
      stream.append(at, 5);
      delivered++;
    }
    const next = stream.frame(at);
    if (due > 18) {
      steps.push(next - shown);
      backlogs.push(delivered * 5 - next);
    }
    shown = next;
  }
  expect(Math.min(...steps)).toBeGreaterThan(0);
  expect(Math.max(...steps)).toBeLessThanOrEqual(Math.ceil(STREAM_MAX_CPS / hz));
  // Even a paired delivery must stay inside the 160 ms soft tail plus two packets.
  expect(Math.max(...backlogs)).toBeLessThanOrEqual(48 + 10);
  stream.close();
});

it.each([
  { pause: 0, packets: 10, peak: 6 },
  { pause: 700, packets: 5, peak: 7 },
])("keeps the previous peak step for a burst of $packets packets after $pause ms", ({ pause, packets, peak }) => {
  const stream = liveStream();
  let shown = 0;
  for (let i = 1; i <= 30; i++) {
    const at = 1000 + (i * 1000) / 60;
    stream.append(at, 5);
    shown = stream.frame(at);
  }
  // Either the combined backlog exceeds 80 characters or the clock stalled.
  // A batch of simultaneous appends must not keep or re-establish fast delivery.
  const resume = 1500 + pause;
  for (let i = 0; i < packets; i++) stream.append(resume, 5);
  const steps: number[] = [];
  for (let i = 1; i <= 30; i++) {
    const next = stream.frame(resume + (i * 1000) / 60);
    steps.push(next - shown);
    shown = next;
  }
  expect(Math.max(...steps)).toBeLessThanOrEqual(peak);
  expect(shown).toBe((30 + packets) * 5);
  stream.close();
});
