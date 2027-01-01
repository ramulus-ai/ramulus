import { expect, it, vi } from "vitest";
import { CommandError } from "../command-error.ts";
import { reviewProgress } from "./review-progress.ts";

it("coalesces a burst while a tool is busy and sends just the cumulative final counts", async () => {
  let release!: (value: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const deliver = vi.fn(() => gate);
  const events = reviewProgress(Date.now, new AbortController().signal, deliver);
  for (const bytes of [0, -1, 0.5, 16385, NaN]) events.push(bytes);
  expect(deliver).not.toHaveBeenCalled();
  for (let i = 1; i <= 2048; i++) events.push(i);
  expect(deliver).toHaveBeenCalledTimes(1);
  const finished = events.finish();
  events.push(3000);
  release(true);
  expect(await finished).toBe("delivered");
  expect(deliver.mock.calls.map((args: unknown[]) => args[0])).toEqual([
    { receivedBytes: 1, updates: 1 },
    { receivedBytes: 2048, updates: 2048 },
  ]);
});

it("caps slow streams at eight calls and does nothing for a complete JSON response", async () => {
  let now = 0;
  const deliver = vi.fn(async () => true);
  const create = () => reviewProgress(() => now, new AbortController().signal, deliver);
  expect(await create().finish()).toBe("unavailable");
  expect(deliver).not.toHaveBeenCalled();
  const events = create();
  for (let i = 1; i <= 100; i++) {
    events.push(i);
    await new Promise<void>((resolve) => setImmediate(resolve));
    now += 125;
  }
  expect(await events.finish()).toBe("delivered");
  expect(deliver.mock.calls.map((args: unknown[]) => args[0])).toEqual(
    [1, 3, 5, 7, 9, 11, 13, 100].map((n) => ({ receivedBytes: n, updates: n })),
  );
});

it.each(["skipped", "unknown"])("does not retry a %s progress delivery", async (failure) => {
  const deliver = vi.fn(async () => {
    if (failure === "unknown") throw new CommandError("outcome_unknown", "lost");
    return false;
  });
  const events = reviewProgress(Date.now, new AbortController().signal, deliver);
  events.push(1);
  events.push(2);
  expect(await events.finish()).toBe(failure);
  expect(deliver).toHaveBeenCalledTimes(1);
});

it("cancels an in-flight callback on a failed response and drops subsequent reports", async () => {
  const deliver = vi.fn(
    (_counts: unknown, cancel: AbortSignal) =>
      new Promise<boolean>((resolve) => cancel.addEventListener("abort", () => resolve(false), { once: true })),
  );
  const events = reviewProgress(Date.now, new AbortController().signal, deliver);
  events.push(1);
  events.close();
  expect(deliver.mock.calls[0]?.[1].aborted).toBe(true);
  events.push(2);
  await expect(events.finish()).rejects.toThrow();
  expect(deliver).toHaveBeenCalledTimes(1);
});
