import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useReloadFeedback } from "./ReloadButton.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each(["reset", "unmount", "replace"])(
  "settles the old reload when %s interrupts minimum feedback",
  async (action) => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const { result, rerender, unmount } = renderHook((key) => useReloadFeedback(key, { onDone }), {
      initialProps: "one",
    });
    const settled = vi.fn();
    await act(async () => {
      void result.current.run(() => true).then(settled);
    });
    expect(result.current.phase).toBe("spinning");
    if (action === "reset") rerender("two");
    else if (action === "unmount") unmount();
    else
      act(() => {
        result.current.begin();
      });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
    expect(onDone).not.toHaveBeenCalled();
  },
);

it("completes a successful refresh once and never shows success for a failed retry", async () => {
  vi.useFakeTimers();
  const onDone = vi.fn();
  const { result } = renderHook(() => useReloadFeedback("file", { minSpinMs: 70, doneMs: 100, onDone }));
  const settled = vi.fn();
  await act(async () => {
    void result.current.run(() => true).then(settled);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(70);
  });
  expect(result.current.phase).toBe("done");
  expect(settled).toHaveBeenCalledExactlyOnceWith(true);
  await act(async () => {
    expect(await result.current.run(() => false)).toBe(false);
  });
  expect(result.current.phase).toBe("idle");
  expect(onDone).toHaveBeenCalledTimes(1);
});
