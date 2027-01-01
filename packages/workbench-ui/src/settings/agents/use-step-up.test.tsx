import type { StepUpStatus } from "@ramulus/core";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { broadcastStepUpStatus, useWebStepUpStatus } from "./use-step-up.ts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const locked: StepUpStatus = { elevated: false, expiresAt: null, loopback: false };
const unlocked: StepUpStatus = { elevated: true, expiresAt: null, loopback: true };

describe("Web admin status in the account center", () => {
  it("shares one in-flight read across strict mounts and clears the result on last close", async () => {
    const client = { getStepUpStatus: vi.fn(async () => unlocked) };
    const first = renderHook(() => useWebStepUpStatus(client, "web", true), { wrapper: StrictMode });
    const second = renderHook(() => useWebStepUpStatus(client, "web", true));
    await waitFor(() => expect(first.result.current.elevated).toBe(true));
    expect(second.result.current.elevated).toBe(true);
    expect(client.getStepUpStatus).toHaveBeenCalledTimes(1);
    first.unmount();
    second.unmount();
    client.getStepUpStatus.mockResolvedValue(locked);
    const reopened = renderHook(() => useWebStepUpStatus(client, "web", true));
    expect(reopened.result.current.elevated).toBe(false);
    await waitFor(() => expect(reopened.result.current.status).toEqual(locked));
    expect(client.getStepUpStatus).toHaveBeenCalledTimes(2);
  });

  it("settles a failed first read without exposing admin controls", async () => {
    const client = { getStepUpStatus: vi.fn().mockRejectedValue(new Error("offline")) };
    const view = renderHook(() => useWebStepUpStatus(client, "web", true));
    expect(view.result.current.loading).toBe(true);
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    expect(view.result.current.elevated).toBe(false);
  });

  it("keeps an unlock local to its client and ignores an older result", async () => {
    let resolveRead!: (value: StepUpStatus) => void;
    const pending = new Promise<StepUpStatus>((resolve) => {
      resolveRead = resolve;
    });
    const first = { getStepUpStatus: vi.fn(() => pending) };
    const other = { getStepUpStatus: vi.fn(async () => locked) };
    const original = renderHook(() => useWebStepUpStatus(first, "web", true));
    const peer = renderHook(() => useWebStepUpStatus(other, "web", true));
    await waitFor(() => expect(peer.result.current.status).toEqual(locked));
    act(() => broadcastStepUpStatus(first, unlocked));
    expect(original.result.current.status).toEqual(unlocked);
    expect(peer.result.current.status).toEqual(locked);
    await act(async () => resolveRead(locked));
    expect(original.result.current.status).toEqual(unlocked);
  });

  it("does not carry elevation over a Host switch or a disconnect", async () => {
    const first = { getStepUpStatus: vi.fn(async () => unlocked) };
    const other = { getStepUpStatus: vi.fn(async () => locked) };
    const view = renderHook(({ client, live }) => useWebStepUpStatus(client, "web", live), {
      initialProps: { client: first, live: true },
    });
    await waitFor(() => expect(view.result.current.elevated).toBe(true));
    view.rerender({ client: other, live: true });
    expect(view.result.current.elevated).toBe(false);
    await waitFor(() => expect(view.result.current.status).toEqual(locked));
    view.rerender({ client: other, live: false });
    act(() => broadcastStepUpStatus(other, unlocked));
    expect(view.result.current.status).toBeNull();
    view.rerender({ client: other, live: true });
    await waitFor(() => expect(view.result.current.status).toEqual(locked));
    expect(other.getStepUpStatus).toHaveBeenCalledTimes(2);
  });

  it("allows another surface to retry a failed read without closing the first", async () => {
    const client = { getStepUpStatus: vi.fn(async () => unlocked).mockRejectedValueOnce(new Error("offline")) };
    const account = renderHook(() => useWebStepUpStatus(client, "web", true));
    await waitFor(() => expect(client.getStepUpStatus).toHaveBeenCalledTimes(1));
    expect(account.result.current.status).toBeNull();
    const wizard = renderHook(() => useWebStepUpStatus(client, "web", true));
    await waitFor(() => expect(wizard.result.current.elevated).toBe(true));
    expect(account.result.current.elevated).toBe(true);
    expect(client.getStepUpStatus).toHaveBeenCalledTimes(2);
  });

  it("expires a shared unlock even while the account page stays mounted", async () => {
    vi.useFakeTimers();
    const client = { getStepUpStatus: vi.fn(async () => locked) };
    const view = renderHook(() => useWebStepUpStatus(client, "web", true));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    act(() => broadcastStepUpStatus(client, { ...locked, elevated: true, expiresAt: Date.now() + 500 }));
    expect(view.result.current.elevated).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(501));
    expect(view.result.current.status).toEqual(locked);
  });
});
