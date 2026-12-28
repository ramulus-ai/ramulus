import type { StepUpPendingChallenge } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TabVisibilityContext } from "../../shell/context.ts";
import { usePendingCodes } from "./RemoteAccessCard.tsx";

function deferredList() {
  let resolve!: (items: StepUpPendingChallenge[]) => void;
  const promise = new Promise<StepUpPendingChallenge[]>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("runs discovery without an empty countdown, stops while covered, and never overlaps slow polls", async () => {
  vi.useFakeTimers();
  let hidden = false;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TabVisibilityContext.Provider value={hidden}>{children}</TabVisibilityContext.Provider>
  );
  const read = vi.fn(async (_signal?: AbortSignal): Promise<StepUpPendingChallenge[]> => []);
  const client = { listPendingStepUpChallenges: read };
  const { result, rerender, unmount } = renderHook(() => usePendingCodes(client, true), { wrapper });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  await advance(0);
  expect(read).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(1);
  hidden = true;
  rerender();
  await advance(12_000);
  expect(read).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  const slow = deferredList();
  read.mockReturnValueOnce(slow.promise);
  hidden = false;
  rerender();
  await advance(12_000);
  expect(read).toHaveBeenCalledTimes(2);
  const challenge = { challengeId: "one", code: "123456", createdAt: Date.now(), expiresAt: Date.now() + 2000 };
  await act(async () => {
    slow.resolve([challenge]);
  });
  expect(result.current.active).toEqual([challenge]);
  expect(vi.getTimerCount()).toBe(2);
  await advance(2_000);
  expect(result.current.active).toEqual([]);
  expect(vi.getTimerCount()).toBe(1);
  read.mockResolvedValueOnce([{ ...challenge, expiresAt: Date.now() + 20_000 }]);
  await advance(2_000);
  expect(result.current.active).toHaveLength(1);
  await advance(4_000);
  expect(result.current.active).toEqual([]);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not offer a previously visible code until the same client confirms it on return", async () => {
  vi.useFakeTimers();
  let hidden = false;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TabVisibilityContext.Provider value={hidden}>{children}</TabVisibilityContext.Provider>
  );
  const code = { challengeId: "a", code: "123456", createdAt: Date.now(), expiresAt: Date.now() + 60_000 };
  const slow = deferredList();
  const read = vi
    .fn(async (): Promise<StepUpPendingChallenge[]> => [])
    .mockResolvedValueOnce([code])
    .mockRejectedValueOnce(new Error("temporary"))
    .mockRejectedValueOnce(new Error("offline on return"))
    .mockReturnValueOnce(slow.promise);
  const client = { listPendingStepUpChallenges: read };
  const { result, rerender } = renderHook(() => usePendingCodes(client, true), { wrapper });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  await advance(0);
  await advance(4_000);
  expect(result.current.active).toEqual([code]);
  hidden = true;
  rerender();
  expect(result.current.active).toEqual([]);
  hidden = false;
  rerender();
  expect(result.current.active).toEqual([]);
  await advance(0);
  await advance(4_000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(result.current.active).toEqual([]);
  await act(async () => slow.resolve([{ ...code, challengeId: "new", code: "654321" }]));
  expect(result.current.active.map((item) => item.code)).toEqual(["654321"]);
});

it("ignores superseded requests across panel and client changes", async () => {
  vi.useFakeTimers();
  const old = deferredList();
  const first = { listPendingStepUpChallenges: vi.fn((_signal?: AbortSignal) => old.promise) };
  const second = {
    listPendingStepUpChallenges: vi.fn(async (_signal?: AbortSignal): Promise<StepUpPendingChallenge[]> => []),
  };
  const { result, rerender } = renderHook(({ client }) => usePendingCodes(client, true), {
    initialProps: { client: first },
  });
  rerender({ client: second });
  expect(first.listPendingStepUpChallenges.mock.calls[0]?.[0]?.aborted).toBe(true);
  await act(async () => {
    old.resolve([{ challengeId: "stale", code: "654321", createdAt: 0, expiresAt: Date.now() + 10000 }]);
  });
  expect(result.current.active).toEqual([]);
});
