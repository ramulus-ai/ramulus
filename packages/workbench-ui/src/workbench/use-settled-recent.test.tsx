import type { Agent } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RECENT_SORT_HOVER_RELEASE_MS,
  RECENT_SORT_REFRESH_MS,
  useSettledRecentTimestamps,
} from "./use-settled-recent.ts";

function makeAgent(id: string, updatedAt: number, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    workspaceId: "w-1",
    title: `Agent ${id}`,
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "ask",
    state: "idle",
    parentId: null,
    forkOf: null,
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 100,
    updatedAt,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useSettledRecentTimestamps", () => {
  it("stays inert when inactive and snapshots live timestamps immediately upon activation", () => {
    vi.useFakeTimers();
    const initial = [makeAgent("a1", 1_000), makeAgent("a2", 2_000)];
    const { result, rerender } = renderHook(({ agents, active }) => useSettledRecentTimestamps(agents, active), {
      initialProps: { agents: initial, active: false },
    });

    expect(result.current.timestamps).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    const updated = [makeAgent("a1", 5_000), makeAgent("a2", 2_000)];
    rerender({ agents: updated, active: true });
    expect(result.current.timestamps?.get("a1")).toBe(5_000);
    expect(result.current.timestamps?.get("a2")).toBe(2_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces rapid updatedAt changes onto the throttle window without starving continuous activity", () => {
    vi.useFakeTimers();
    const a1 = makeAgent("a1", 1_000);
    const a2 = makeAgent("a2", 2_000);
    const { result, rerender } = renderHook(({ agents }) => useSettledRecentTimestamps(agents, true), {
      initialProps: { agents: [a1, a2] },
    });

    expect(result.current.timestamps?.get("a1")).toBe(1_000);
    expect(result.current.timestamps?.get("a2")).toBe(2_000);

    // First drift at t=0: held until RECENT_SORT_REFRESH_MS
    rerender({ agents: [makeAgent("a1", 3_000), a2] });
    expect(result.current.timestamps?.get("a1")).toBe(1_000);

    // Halfway through the window, another update arrives; timer must NOT reset/starve
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_REFRESH_MS / 2);
    });
    rerender({ agents: [makeAgent("a1", 4_000), makeAgent("a2", 5_000)] });
    expect(result.current.timestamps?.get("a1")).toBe(1_000);
    expect(result.current.timestamps?.get("a2")).toBe(2_000);

    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_REFRESH_MS / 2 - 1);
    });
    expect(result.current.timestamps?.get("a1")).toBe(1_000);

    // Exact throttle boundary flushes all accumulated updates in one batch
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.timestamps?.get("a1")).toBe(4_000);
    expect(result.current.timestamps?.get("a2")).toBe(5_000);
  });

  it("pauses due re-ranks while hovered and flushes after the hover release grace period", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ agents, paused }) => useSettledRecentTimestamps(agents, true, { paused }),
      { initialProps: { agents: [makeAgent("a1", 1_000), makeAgent("a2", 2_000)], paused: false } },
    );

    rerender({ agents: [makeAgent("a1", 9_000), makeAgent("a2", 2_000)], paused: true });

    // Even well past RECENT_SORT_REFRESH_MS, paused hover holds the order steady
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_REFRESH_MS * 2);
    });
    expect(result.current.timestamps?.get("a1")).toBe(1_000);

    // Unpause starts the brief release grace period
    rerender({ agents: [makeAgent("a1", 9_000), makeAgent("a2", 2_000)], paused: false });
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_HOVER_RELEASE_MS - 1);
    });
    expect(result.current.timestamps?.get("a1")).toBe(1_000);

    // Re-entering hover before grace finishes cancels the flush
    rerender({ agents: [makeAgent("a1", 9_000), makeAgent("a2", 2_000)], paused: true });
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_HOVER_RELEASE_MS * 2);
    });
    expect(result.current.timestamps?.get("a1")).toBe(1_000);

    // Leaving hover cleanly lets the grace period finish and flushes once
    rerender({ agents: [makeAgent("a1", 9_000), makeAgent("a2", 2_000)], paused: false });
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_HOVER_RELEASE_MS);
    });
    expect(result.current.timestamps?.get("a1")).toBe(9_000);
  });

  it("seeds brand-new Agents immediately without disturbing existing settled timestamps and supports manual flush", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ agents }) => useSettledRecentTimestamps(agents, true), {
      initialProps: { agents: [makeAgent("a1", 1_000), makeAgent("a2", 2_000)] },
    });

    // Existing a1 updates AND brand-new a3 is created
    rerender({ agents: [makeAgent("a1", 8_000), makeAgent("a2", 2_000), makeAgent("a3", 9_000)] });
    expect(result.current.timestamps?.get("a3")).toBe(9_000);
    expect(result.current.timestamps?.get("a1")).toBe(1_000);

    // Explicit flush commits pending updates immediately
    act(() => {
      result.current.flush();
    });
    expect(result.current.timestamps?.get("a1")).toBe(8_000);
    expect(result.current.timestamps?.get("a3")).toBe(9_000);
  });
});
