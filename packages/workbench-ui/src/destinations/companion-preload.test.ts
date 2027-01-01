import type { HostStore } from "@ramulus/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prefetchCompanionTab, scheduleAdjacentCompanionTabs } from "./companion-preload.ts";

const hostWithPrefetch = () =>
  ({
    prefetchCompanionMessages: vi.fn().mockResolvedValue(undefined),
  }) as unknown as HostStore;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Companion tab preloading", () => {
  it("warms the Talk surface and its bounded Companion tail on navigation intent", async () => {
    const host = hostWithPrefetch();
    const preload = vi.fn().mockResolvedValue(undefined);

    await prefetchCompanionTab(host, "companion-talk:companion-a", "commit", preload);

    expect(preload).toHaveBeenCalledWith("companion-talk:companion-a");
    expect(host.prefetchCompanionMessages).toHaveBeenCalledWith("companion-a", "commit");
  });

  it("preloads a Companion surface without reading data for an ambiguous touch", async () => {
    const host = hostWithPrefetch();
    const preload = vi.fn().mockResolvedValue(undefined);

    await prefetchCompanionTab(host, "companion-talk:companion-a", "surface", preload);

    expect(preload).toHaveBeenCalledWith("companion-talk:companion-a");
    expect(host.prefetchCompanionMessages).not.toHaveBeenCalled();
  });

  it("warms nearby Companion tabs serially and only reads Talk tabs", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);

    const host = hostWithPrefetch();
    const preload = vi.fn().mockResolvedValue(undefined);
    const cancel = scheduleAdjacentCompanionTabs(
      host,
      ["companion-talk:companion-a", "companion-matters:companion-a", "companion-talk:companion-b"],
      preload,
    );

    await vi.advanceTimersByTimeAsync(600);
    expect(preload).toHaveBeenCalledTimes(1);
    expect(host.prefetchCompanionMessages).toHaveBeenCalledWith("companion-a", "hover");

    await vi.advanceTimersByTimeAsync(600);
    expect(preload).toHaveBeenCalledTimes(2);
    expect(host.prefetchCompanionMessages).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(600);
    expect(preload).toHaveBeenCalledTimes(3);
    expect(host.prefetchCompanionMessages).toHaveBeenCalledWith("companion-b", "hover");
    cancel?.();
  });
});
