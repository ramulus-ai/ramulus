import { afterEach, describe, expect, it, vi } from "vitest";
import { watchComputerFrames } from "./frame-recovery.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Computer frame recovery", () => {
  it("checks silent playback once, pauses only on a missed keyframe and retires the preview on paint", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const requestKeyframe = vi.fn();
    const onStalled = vi.fn();
    const showPreview = vi.fn((_signal: AbortSignal) => new Promise<void>(() => {}));
    const recovery = watchComputerFrames({
      canProbePlayback: () => true,
      requestKeyframe,
      onStalled,
      showPreview,
      onError: vi.fn(),
    });
    try {
      recovery.wait();
      recovery.painted();
      vi.advanceTimersByTime(7000);
      recovery.painted();
      vi.advanceTimersByTime(7999);
      expect(requestKeyframe).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(requestKeyframe).toHaveBeenCalledOnce();
      expect(recovery.painted()).toBe(false);
      vi.advanceTimersByTime(60_000);
      expect(requestKeyframe).toHaveBeenCalledOnce();
      expect(showPreview).not.toHaveBeenCalled();
      recovery.painted();
      vi.advanceTimersByTime(11_999);
      expect(onStalled).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onStalled).toHaveBeenCalledOnce();
      expect(showPreview).toHaveBeenCalledOnce();
      expect(recovery.painted()).toBe(true);
      expect(showPreview.mock.calls[0]?.[0].aborted).toBe(true);
    } finally {
      recovery.dispose();
    }
    vi.advanceTimersByTime(60_000);
    expect(requestKeyframe).toHaveBeenCalledTimes(2);
  });

  it("suspends playback checks while idle or hidden and rearms them on return", () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const requestKeyframe = vi.fn();
    const onStalled = vi.fn();
    const recovery = watchComputerFrames({
      canProbePlayback: () => true,
      requestKeyframe,
      onStalled,
      showPreview: vi.fn(),
      onError: vi.fn(),
    });
    try {
      recovery.painted();
      vi.advanceTimersByTime(8_000);
      expect(requestKeyframe).toHaveBeenCalledOnce();
      recovery.setIdlePaused(true);
      vi.advanceTimersByTime(30_000);
      expect(onStalled).not.toHaveBeenCalled();
      recovery.setIdlePaused(false);
      vi.advanceTimersByTime(8_000);
      expect(requestKeyframe).toHaveBeenCalledTimes(2);
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(30_000);
      expect(onStalled).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(8_000);
      expect(requestKeyframe).toHaveBeenCalledTimes(3);
      expect(onStalled).not.toHaveBeenCalled();
    } finally {
      recovery.dispose();
    }
  });

  it("requests a single refresh after quiet input, never during normal playback or first-frame recovery", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const refreshAfterInput = vi.fn();
    const recovery = watchComputerFrames({
      refreshAfterInput,
      requestKeyframe: vi.fn(),
      showPreview: vi.fn(),
      onError: vi.fn(),
    });
    try {
      recovery.wait();
      recovery.afterInput();
      vi.advanceTimersByTime(500);
      expect(refreshAfterInput).not.toHaveBeenCalled();
      expect(recovery.painted()).toBe(true);
      recovery.afterInput();
      vi.advanceTimersByTime(240);
      expect(recovery.painted()).toBe(false);
      vi.advanceTimersByTime(500);
      expect(refreshAfterInput).not.toHaveBeenCalled();
      recovery.afterInput();
      vi.advanceTimersByTime(300);
      recovery.afterInput();
      vi.advanceTimersByTime(50);
      expect(refreshAfterInput).toHaveBeenCalledOnce();
      recovery.afterInput();
      vi.advanceTimersByTime(999);
      expect(refreshAfterInput).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(10_000);
      expect(refreshAfterInput).toHaveBeenCalledTimes(2);
    } finally {
      recovery.dispose();
    }
  });

  it("cancels pending input refreshes on disconnect, hide and teardown", () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const refreshAfterInput = vi.fn();
    const recovery = watchComputerFrames({
      refreshAfterInput,
      requestKeyframe: vi.fn(),
      showPreview: vi.fn(),
      onError: vi.fn(),
    });
    recovery.afterInput();
    recovery.wait();
    vi.advanceTimersByTime(500);
    recovery.painted();
    recovery.afterInput();
    recovery.setIdlePaused(true);
    recovery.afterInput();
    vi.advanceTimersByTime(1500);
    expect(refreshAfterInput).not.toHaveBeenCalled();
    recovery.setIdlePaused(false);
    recovery.afterInput();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockReturnValue(false);
    vi.advanceTimersByTime(500);
    recovery.afterInput();
    recovery.dispose();
    vi.advanceTimersByTime(5000);
    expect(refreshAfterInput).not.toHaveBeenCalled();
  });

  it("requests an early Live preview once and never paints a late one after recovery", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const showPreview = vi.fn((_signal: AbortSignal) => Promise.resolve());
    const requestKeyframe = vi.fn();
    const recovery = watchComputerFrames({ firstPreviewMs: 650, showPreview, requestKeyframe, onError: vi.fn() });
    try {
      recovery.wait();
      await vi.advanceTimersByTimeAsync(649);
      expect(showPreview).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(showPreview).toHaveBeenCalledOnce();
      expect(requestKeyframe).toHaveBeenCalledOnce();
      recovery.painted();
      await vi.advanceTimersByTimeAsync(5000);
      expect(showPreview).toHaveBeenCalledOnce();
    } finally {
      recovery.dispose();
    }
  });

  it("starts one preview at a time and cancels it when the stream paints", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const requestKeyframe = vi.fn();
    const onError = vi.fn();
    let finish = () => {};
    const showPreview = vi.fn(
      (_signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = watchComputerFrames({ requestKeyframe, showPreview, onError });
    try {
      recovery.wait();
      recovery.wait();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(showPreview).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_001);
      expect(requestKeyframe).toHaveBeenCalledOnce();
      expect(showPreview).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(showPreview).toHaveBeenCalledTimes(2);
      recovery.painted();
      expect(showPreview.mock.calls[1]?.[0].aborted).toBe(true);
      finish();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(showPreview).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      recovery.dispose();
    }
  });

  it("retries a temporary capture failure and stops retrying when a live frame arrives", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const onError = vi.fn(() => true);
    const showPreview = vi.fn().mockRejectedValueOnce(new Error("Host busy")).mockResolvedValue(undefined);
    const recovery = watchComputerFrames({ requestKeyframe: vi.fn(), showPreview, onError });
    try {
      recovery.wait();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(onError).toHaveBeenCalledOnce();
      expect(showPreview).toHaveBeenCalledTimes(2);
      recovery.painted();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(showPreview).toHaveBeenCalledTimes(2);
    } finally {
      recovery.dispose();
    }
  });

  it("leaves healthy and hidden views idle, and surfaces a timed-out preview on return", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const onError = vi.fn();
    const showPreview = vi.fn((_signal: AbortSignal) => new Promise<void>(() => {}));
    const recovery = watchComputerFrames({ requestKeyframe: vi.fn(), showPreview, onError });
    try {
      recovery.wait();
      recovery.painted();
      await vi.advanceTimersByTimeAsync(10_000);
      hidden.mockReturnValue(true);
      recovery.wait();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(showPreview).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(showPreview.mock.calls[0]?.[0].aborted).toBe(true);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(showPreview).toHaveBeenCalledOnce();
    } finally {
      recovery.dispose();
    }
  });
});
