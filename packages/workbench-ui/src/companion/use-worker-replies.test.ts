import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandOutcome } from "../host.tsx";
import { useWorkerReplies } from "./use-worker-replies.ts";

afterEach(cleanup);
const ok = { receipt: null, error: null, transportUnknown: false };

it("preserves a newer draft and prevents double sends", async () => {
  let resolve!: (outcome: CommandOutcome) => void;
  const late = new Promise<CommandOutcome>((done) => {
    resolve = done;
  });
  const send = vi.fn(() => late);
  const { result } = renderHook(() => useWorkerReplies(send));
  act(() => result.current.edit("a", "A"));
  act(() => {
    void result.current.send("a");
    void result.current.send("a");
    result.current.edit("a", "B");
    result.current.edit("b", "other");
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(result.current.get("a").sending).toBe(true);
  await act(async () => {
    resolve(ok);
    await late;
  });
  expect(result.current.get("a").draft).toBe("B");
  expect(result.current.get("b").draft).toBe("other");
});

it("retries a lost receipt with the original identity and keeps errors visible for a rejected draft", async () => {
  const send = vi
    .fn<(id: string, text: string, commandId: string) => Promise<CommandOutcome>>()
    .mockResolvedValueOnce({ ...ok, error: "unknown", transportUnknown: true })
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ ...ok, error: "rejected" });
  const { result } = renderHook(() => useWorkerReplies(send));
  act(() => result.current.edit("a", "A"));
  await act(async () => {
    await result.current.send("a");
  });
  expect(result.current.get("a").error).toBe("unknown");
  act(() => result.current.edit("a", "B"));
  await act(async () => {
    await result.current.send("a", true);
  });
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(result.current.get("a").draft).toBe("B");
  await act(async () => {
    await result.current.send("a");
  });
  expect(result.current.get("a")).toMatchObject({ draft: "B", error: "rejected", sending: false });
});
