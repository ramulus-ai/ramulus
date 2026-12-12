import { expect, it, vi } from "vitest";
import { remoteInputQueue } from "./remote-input.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup() {
  const grant = deferred<{ id: string; expiresAt: number }>();
  const options = {
    take: vi.fn(() => grant.promise),
    release: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    waiting: vi.fn(),
    error: vi.fn(),
  };
  const queue = remoteInputQueue(options);
  queue.send({ kind: "text", text: "A" });
  queue.send({ kind: "text", text: "B" });
  expect(options.send).not.toHaveBeenCalled();
  expect(options.take).toHaveBeenCalledTimes(1);
  return { grant, options, queue };
}

it("orders the first inputs behind one lease, including HTTP acknowledgements", async () => {
  const { grant, options, queue } = setup();
  const ack = deferred<void>();
  options.send.mockReturnValueOnce(ack.promise);
  grant.resolve({ id: "first", expiresAt: Date.now() + 10000 });
  await grant.promise;
  expect(options.send).toHaveBeenCalledTimes(1);
  ack.resolve();
  await ack.promise;
  expect(options.send).toHaveBeenNthCalledWith(2, { kind: "text", text: "B" });
  queue.dispose();
  expect(options.release).toHaveBeenCalledWith("first");
});

it("releases a late lease without forwarding any input after a target change", async () => {
  const { grant, options, queue } = setup();
  queue.dispose();
  grant.resolve({ id: "stale", expiresAt: Date.now() + 10000 });
  await grant.promise;
  expect(options.release).toHaveBeenCalledWith("stale");
  expect(options.send).not.toHaveBeenCalled();
});

it("discards the denied burst and reports one error", async () => {
  const { grant, options } = setup();
  grant.reject(new Error("control_busy"));
  await grant.promise.catch(() => {});
  expect(options.send).not.toHaveBeenCalled();
  expect(options.error).toHaveBeenCalledTimes(1);
});
