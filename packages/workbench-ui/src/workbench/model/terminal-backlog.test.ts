import { expect, it, vi } from "vitest";
import { terminalBacklog } from "./terminal-backlog.ts";

it("waits for acknowledged output below the threshold before reconnecting", async () => {
  const buffer = terminalBacklog();
  const acks: (() => void)[] = [];
  const resumed = vi.fn();
  const enqueue = (size: number, hidden: boolean) => buffer.enqueue(size, (ack) => acks.push(ack), hidden);
  expect(enqueue(32768, false)).toBeUndefined();
  const pending = buffer.drain();
  expect(pending).toBeInstanceOf(Promise);
  void pending?.then(resumed);
  expect(enqueue(1, true)).toBe(pending);
  acks[0]!();
  await Promise.resolve();
  expect(resumed).not.toHaveBeenCalled();
  acks[1]!();
  await pending;
  expect(resumed).toHaveBeenCalledTimes(1);
  expect(buffer.drain()).toBeUndefined();
});

it("wakes blocked readers on disposal and tolerates synchronous writes", async () => {
  const buffer = terminalBacklog();
  expect(buffer.enqueue(131072, (ack) => ack(), false)).toBeUndefined();
  const pending = buffer.enqueue(131072, () => {}, false);
  expect(pending).toBeInstanceOf(Promise);
  buffer.cancel();
  await pending;
});
