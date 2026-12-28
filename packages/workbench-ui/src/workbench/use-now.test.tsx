import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TabVisibilityContext } from "../shell/context.ts";
import {
  setWindowInactive,
  useNow,
  useRemainingMs,
  useStreamHidden,
  WINDOW_INACTIVE_TICK_FLOOR_MS,
} from "./use-now.ts";

afterEach(() => {
  setWindowInactive(false);
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Reading() {
  return <output>{useNow(true)}</output>;
}

it("shares countdown ticks, stops at expiry and recomputes after a hidden tab resumes", () => {
  vi.useFakeTimers();
  const start = Date.now();
  function Countdown({ expires }: { expires: number }) {
    return <output>{useRemainingMs(expires)}</output>;
  }
  const view = (hidden: boolean, expires = start + 3000) => (
    <TabVisibilityContext.Provider value={hidden}>
      <Countdown expires={start + 1000} />
      <Countdown expires={expires} />
    </TabVisibilityContext.Provider>
  );
  const { rerender, getAllByRole } = render(view(false));
  const values = () => getAllByRole("status").map((el) => el.textContent);
  expect(vi.getTimerCount()).toBe(1);
  act(() => vi.advanceTimersByTime(1000));
  expect(values()).toEqual(["0", "2000"]);
  rerender(view(true));
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(4000));
  rerender(view(false));
  expect(values()).toEqual(["0", "0"]);
  expect(vi.getTimerCount()).toBe(0);
  rerender(view(false, Date.now() + 1000));
  expect(values()).toEqual(["0", "1000"]);
  act(() => vi.advanceTimersByTime(1000));
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves finished timers asleep through tab and native visibility changes", () => {
  const seen = vi.fn();
  function Finished() {
    seen(useNow(false));
    return null;
  }
  const row = <Finished />;
  const view = (hidden: boolean) => <TabVisibilityContext.Provider value={hidden}>{row}</TabVisibilityContext.Provider>;
  const { rerender } = render(view(false));
  rerender(view(true));
  act(() => setWindowInactive(true));
  rerender(view(false));
  act(() => setWindowInactive(false));
  expect(seen).toHaveBeenCalledOnce();
});

it("only wakes streaming rows on tab switches", () => {
  const seen = vi.fn();
  function Row({ active }: { active: boolean }) {
    seen(active, useStreamHidden(active));
    return null;
  }
  const rows = (
    <>
      <Row active={false} />
      <Row active />
    </>
  );
  const view = (hidden: boolean) => (
    <TabVisibilityContext.Provider value={hidden}>{rows}</TabVisibilityContext.Provider>
  );
  const { rerender } = render(view(false));
  seen.mockClear();
  rerender(view(true));
  rerender(view(false));
  expect(seen.mock.calls).toEqual([
    [true, true],
    [true, false],
  ]);
});

function Readings({ hidden }: { hidden: boolean }) {
  return (
    <TabVisibilityContext.Provider value={hidden}>
      <Reading />
      <Reading />
    </TabVisibilityContext.Provider>
  );
}

it("leaves inactive rows asleep across tab, window and page visibility changes", () => {
  vi.useFakeTimers();
  const renders = vi.fn();
  function Row() {
    renders(useNow(false));
    return null;
  }
  const row = <Row />;
  const view = (hidden: boolean) => <TabVisibilityContext.Provider value={hidden}>{row}</TabVisibilityContext.Provider>;
  const { rerender } = render(view(false));
  renders.mockClear();
  rerender(view(true));
  rerender(view(false));
  act(() => setWindowInactive(true));
  act(() => setWindowInactive(false));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(renders).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("shares one clock and stops ticking when all its views are hidden", () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const start = vi.spyOn(globalThis, "setInterval");
  const stop = vi.spyOn(globalThis, "clearInterval");
  const { container, rerender } = render(<Readings hidden={false} />);
  const read = () => Array.from(container.querySelectorAll("output"), (value) => Number(value.textContent));

  expect(start).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(1000));
  expect(read()).toEqual([11_000, 11_000]);

  rerender(<Readings hidden />);
  expect(stop).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(3000));
  expect(read()).toEqual([11_000, 11_000]);

  rerender(<Readings hidden={false} />);
  expect(start).toHaveBeenCalledTimes(2);
  expect(read()).toEqual([14_000, 14_000]);
});

it("syncs data-window-inactive and throttles sub-15s clocks while window is inactive", () => {
  vi.useFakeTimers();
  vi.setSystemTime(20_000);
  const { container } = render(<Readings hidden={false} />);
  const read = () => Array.from(container.querySelectorAll("output"), (value) => Number(value.textContent));

  expect(document.documentElement.dataset.windowInactive).toBeUndefined();
  act(() => vi.advanceTimersByTime(1000));
  expect(read()).toEqual([21_000, 21_000]);

  act(() => setWindowInactive(true));
  expect(document.documentElement.dataset.windowInactive).toBe("true");
  act(() => vi.advanceTimersByTime(5_000));
  // Should not have ticked after 5s because inactive clocks throttle to 15s floor.
  expect(read()).toEqual([21_000, 21_000]);

  act(() => vi.advanceTimersByTime(WINDOW_INACTIVE_TICK_FLOOR_MS - 5_000));
  expect(read()).toEqual([36_000, 36_000]);

  act(() => setWindowInactive(false));
  expect(document.documentElement.dataset.windowInactive).toBeUndefined();
  act(() => vi.advanceTimersByTime(1000));
  expect(read()).toEqual([37_000, 37_000]);
});
