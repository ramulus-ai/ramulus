import { afterEach, expect, it, vi } from "vitest";
import { BrowserFramePump } from "./viewer-timing.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("keeps up with 120 Hz and only encodes the freshest frame after a slow socket drains", () => {
  vi.useFakeTimers();
  const write = vi.fn((_frame: { seq: number }) => true);
  const pump = new BrowserFramePump(write);
  for (let seq = 0; seq < 120; seq++) {
    pump.push({ seq });
    vi.advanceTimersByTime(seq % 3 === 2 ? 9 : 8);
  }
  expect(write).toHaveBeenCalledTimes(120);
  write.mockReturnValueOnce(false);
  pump.push({ seq: 120 });
  for (let seq = 121; seq <= 150; seq++) pump.push({ seq });
  vi.advanceTimersByTime(250);
  expect(write).toHaveBeenCalledTimes(121);
  pump.drain();
  expect(write).toHaveBeenLastCalledWith({ seq: 150 });
  expect(write).toHaveBeenCalledTimes(122);
  pump.push({ seq: 151 });
  pump.push({ seq: 152 });
  vi.advanceTimersByTime(10);
  expect(write).toHaveBeenLastCalledWith({ seq: 152 });
  pump.push({ seq: 153 });
  pump.close();
  vi.runAllTimers();
  pump.drain();
  expect(write).toHaveBeenCalledTimes(123);
});

it("paces a 60 Hz viewer independently of a shared 120 Hz source", () => {
  vi.useFakeTimers();
  const write = vi.fn(() => true);
  const pump = new BrowserFramePump(write);
  pump.setRate(60);
  for (let seq = 0; seq < 240; seq++) {
    if (seq === 120) pump.setRate(120);
    pump.push({ seq });
    vi.advanceTimersByTime(seq % 3 === 2 ? 9 : 8);
  }
  expect(write.mock.calls.length).toBeGreaterThanOrEqual(179);
  expect(write.mock.calls.length).toBeLessThanOrEqual(181);
  pump.close();
});

it.each([60, 90, 120] as const)("follows %i Hz capture timestamps through alternating encode delays", (hz) => {
  vi.useFakeTimers();
  const write = vi.fn(() => true);
  const pump = new BrowserFramePump<{ ts: number }>(write, (frame) => frame.ts);
  pump.setRate(hz);
  let now = 0;
  for (let seq = 0; seq < hz * 10; seq++) {
    const ts = Math.round((seq * 1000) / hz);
    const arrival = ts + (seq % 2 ? 0 : Math.floor(500 / hz));
    vi.advanceTimersByTime(arrival - now);
    now = arrival;
    pump.push({ ts: 1_700_000_000_000 + ts });
    expect(write).toHaveBeenCalledTimes(seq + 1);
  }
  pump.close();
});

it("paces faster captures, collapses delivery bursts and releases the final image on the local clock", () => {
  vi.useFakeTimers();
  const sent: number[] = [];
  const pump = new BrowserFramePump<{ ts: number }>(
    ({ ts }) => Boolean(sent.push(ts)),
    ({ ts }) => ts,
  );
  pump.setRate(60);
  for (let seq = 0; seq < 120; seq++) {
    pump.push({ ts: Math.round((seq * 1000) / 120) });
    vi.advanceTimersByTime(seq % 3 === 2 ? 9 : 8);
  }
  expect(sent.length).toBeGreaterThanOrEqual(59);
  expect(sent.length).toBeLessThanOrEqual(61);
  vi.advanceTimersByTime(100);
  expect(sent.at(-1)).toBe(992);
  const count = sent.length;
  for (const ts of [1200, 1217, 1233, 1250]) pump.push({ ts });
  expect(sent.slice(count)).toEqual([1200]);
  vi.advanceTimersByTime(5);
  expect(sent.slice(count)).toEqual([1200, 1250]);
  pump.push({ ts: 1258 });
  vi.advanceTimersByTime(17);
  expect(sent.at(-1)).toBe(1258);
  pump.close();
});
