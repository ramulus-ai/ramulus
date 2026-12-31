import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostIngress } from "./host-ingress.ts";

function fixture(bytesPerMs = 0) {
  let buffered = 0;
  const sent: number[] = [];
  const write = vi.fn((wire: Uint8Array, _failed: () => void) => {
    sent.push(wire[0] ?? 0);
  });
  const input = new HostIngress({
    high: 128 * 1024,
    bytesPerMs,
    low: 32 * 1024,
    hard: 1024 * 1024,
    timeout: 100,
    buffered: () => buffered,
    write,
  });
  const source = () => ({ pause: vi.fn(), resume: vi.fn(), fail: vi.fn() });
  const frame = (id: number, size = 32768) => new Uint8Array(size).fill(id);
  return {
    input,
    source,
    frame,
    write,
    sent,
    set: (n: number) => {
      buffered = n;
    },
  };
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setImmediate", "clearImmediate", "setTimeout", "clearTimeout"] });
});
afterEach(() => vi.useRealTimers());
describe("opaque ingress scheduling", () => {
  it("rotates by bytes without reordering or splitting a session's frames", () => {
    const { input, source, frame, sent } = fixture();
    const a = source(),
      b = source();
    for (let i = 1; i <= 4; i++) input.enqueue(a, frame(i, 16384));
    input.enqueue(b, frame(5));
    input.enqueue(b, frame(6));
    vi.runAllTimers();
    expect(sent).toEqual([1, 2, 5, 3, 4, 6]);
    expect(input.stats).toMatchObject({ queuedBytes: 0, queuedFrames: 0, activeSources: 0, scheduled: false });
  });
  it("holds the first frame at equality and drains with no further input", () => {
    const { input, source, frame, sent, set } = fixture();
    const a = source();
    set(131072);
    for (let i = 1; i <= 5; i++) input.enqueue(a, frame(i));
    expect(a.pause).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(16);
    set(32769);
    vi.advanceTimersByTime(16);
    expect(sent).toEqual([]);
    set(32768);
    vi.advanceTimersByTime(16);
    expect(sent).toEqual([1, 2, 3, 4, 5]);
    expect(a.resume).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("withdraws a scheduled limit without bypassing queued frames or a high watermark", () => {
    const { input, source, frame, sent, set } = fixture(32);
    const a = source();
    input.enqueue(a, frame(1));
    input.enqueue(a, frame(2));
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([1]);
    set(131072);
    const drained = vi.fn();
    input.withdraw(drained);
    input.enqueue(a, frame(3));
    vi.advanceTimersByTime(17);
    expect(sent).toEqual([1]);
    expect(drained).not.toHaveBeenCalled();
    set(0);
    vi.advanceTimersByTime(16);
    expect(sent).toEqual([1, 2, 3]);
    expect(drained).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("releases a withdrawing writer on cancellation, including reentrant calls", () => {
    const { input, source, frame, write } = fixture(64);
    const a = source();
    const drained = vi.fn();
    write.mockImplementationOnce(() => {
      input.withdraw(drained);
      input.remove(a);
      expect(drained).not.toHaveBeenCalled();
    });
    input.enqueue(a, frame(1));
    input.enqueue(a, frame(2));
    vi.runAllTimers();
    expect(drained).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(input.stats.queuedBytes).toBe(0);
  });
  it("does not charge idle time to a fresh source when the prior write crossed high water", () => {
    const { input, source, frame, set, write } = fixture();
    const a = source(),
      b = source();
    write.mockImplementationOnce(() => set(131072));
    input.enqueue(a, frame(1));
    vi.advanceTimersByTime(500);
    input.enqueue(b, frame(2));
    vi.advanceTimersByTime(20);
    expect(b.fail).not.toHaveBeenCalled();
    set(0);
    vi.runAllTimers();
    expect(write).toHaveBeenCalledTimes(2);
  });
  it("releases a failed source, ignores cancelled work and preserves other devices", () => {
    const { input, source, frame, sent, set, write } = fixture();
    const a = source(),
      b = source(),
      c = source();
    write.mockImplementationOnce((_frame, fail) => fail());
    input.enqueue(a, frame(1));
    input.enqueue(a, frame(2));
    input.enqueue(b, frame(3));
    input.enqueue(c, frame(4));
    input.remove(c);
    vi.runAllTimers();
    expect(sent).toEqual([3]);
    expect(a.fail).toHaveBeenCalledOnce();
    set(1024 * 1024);
    input.enqueue(c, frame(5));
    expect(c.fail).toHaveBeenCalledOnce();
    set(131072);
    input.enqueue(b, frame(6));
    vi.advanceTimersByTime(130);
    expect(b.fail).toHaveBeenCalledOnce();
    expect(input.stats).toMatchObject({ failures: 3, queuedBytes: 0, activeSources: 0 });
    input.enqueue(source(), frame(7));
    input.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
