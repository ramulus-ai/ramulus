import type { PluginChanges } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type PluginTarget, usePluginProjection } from "./connection.ts";

afterEach(cleanup);

function feed() {
  const session = new AbortController().signal;
  const pending: PluginChanges[] = [];
  let wake: (() => void) | undefined;
  const release = vi.fn();
  const events = async function* (_workspace: string, _seq: number, signal: AbortSignal) {
    signal.addEventListener(
      "abort",
      () => {
        release();
        wake?.();
      },
      { once: true },
    );
    while (!signal.aborted) {
      if (!pending.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      if (signal.aborted) return;
      yield pending.shift()!;
    }
  };
  const target = {
    id: "h",
    workspaceId: "w",
    session,
    online: true,
    api: { session, events },
  } as unknown as PluginTarget;
  return {
    target,
    release,
    notify(batch: PluginChanges) {
      pending.push(batch);
      wake?.();
    },
  };
}

function change(seq: number, reset = false): PluginChanges {
  return {
    seq,
    reset,
    events: reset
      ? []
      : [{ seq, resourceId: "one", workspaceId: "w", revision: 1, type: "plugin.run.changed", status: "succeeded" }],
  };
}

it("removes retired controls immediately, even when a pending read ignores cancellation", async () => {
  const { target, notify, release } = feed();
  let deliver!: (snapshot: { seq: number }) => void;
  const load = vi
    .fn(async () => ({ seq: 1 }))
    .mockImplementationOnce(async () => ({ seq: 1 }))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
    );
  const { result } = renderHook(() =>
    usePluginProjection(target, "one", load, (batch) => (batch.seq === 3 ? "retire" : true)),
  );
  await act(async () => {});
  expect(result.current.data?.seq).toBe(1);
  await act(async () => notify(change(2)));
  await act(async () => notify(change(3)));
  expect(result.current.data).toBeNull();
  expect(release).toHaveBeenCalledOnce();
  await act(async () => deliver({ seq: 3 }));
  await act(async () => result.current.refresh());
  expect(result.current.data).toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
});

it.each(["covered", "newer", "manual", "reset", "revoked"] as const)(
  "coalesces in-flight reads without missing %s notifications",
  async (kind) => {
    const stream = feed();
    const { target } = stream;
    let deliver!: (value: { seq: number }) => void;
    const next = new Promise<{ seq: number }>((resolve) => {
      deliver = resolve;
    });
    const load = vi
      .fn()
      .mockResolvedValueOnce({ seq: 1 })
      .mockImplementationOnce(() => next)
      .mockResolvedValue({ seq: 4 });
    const { result, unmount } = renderHook(() => usePluginProjection(target, "one", load, () => true));
    await act(async () => {});
    expect(result.current.data?.seq).toBe(1);
    await act(async () => {
      result.current.refresh();
      stream.notify(change(2));
      if (kind === "newer") stream.notify(change(3));
      if (kind === "manual") result.current.refresh();
      if (kind === "reset") stream.notify(change(2, true));
      if (kind === "revoked")
        stream.notify({
          seq: 2,
          reset: false,
          events: [
            {
              workspaceId: "w",
              resourceId: "one",
              revision: 1,
              seq: 2,
              type: "plugin.access.changed",
              status: "revoked",
            },
          ],
        });
    });
    expect(load).toHaveBeenCalledTimes(2);
    if (kind === "reset" || kind === "revoked") expect(result.current.data).toBeNull();
    await act(async () => deliver({ seq: 2 }));
    expect(load).toHaveBeenCalledTimes(kind === "covered" ? 2 : 3);
    expect(result.current.data?.seq).toBe(kind === "covered" ? 2 : 4);
    unmount();
    expect(stream.release).toHaveBeenCalledOnce();
  },
);
