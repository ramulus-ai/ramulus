import { HostRequestError } from "@ramulus/client";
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
    send: vi.fn(async (_action: unknown, _signal: AbortSignal) => {}),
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
  expect(queue.busy).toBe(true);
  grant.resolve({ id: "first", expiresAt: Date.now() + 10000 });
  await grant.promise;
  expect(options.send).toHaveBeenCalledTimes(1);
  expect(queue.busy).toBe(true);
  ack.resolve();
  await ack.promise;
  expect(options.send).toHaveBeenNthCalledWith(2, { kind: "text", text: "B" }, expect.any(AbortSignal));
  await Promise.resolve();
  expect(queue.busy).toBe(false);
  queue.dispose();
  expect(options.release).toHaveBeenCalledWith("first");
});

it("releases a late lease without forwarding any input after a target change", async () => {
  const { grant, options, queue } = setup();
  queue.dispose();
  expect(queue.busy).toBe(false);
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

function renewingQueue() {
  const renewal = deferred<{ id: string; expiresAt: number }>();
  const take = vi.fn(async () => ({ id: "first", expiresAt: Date.now() + 60_000 }));
  const renew = vi.fn((_id: string, _signal: AbortSignal) => renewal.promise);
  const release = vi.fn(async (_id: string) => {});
  const error = vi.fn();
  const send = vi.fn(async () => {});
  const queue = remoteInputQueue({ take, renew, release, send, waiting: vi.fn(), error });
  const move = () => queue.send({ kind: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 1 });
  move();
  return { queue, move, renewal, renew, take, release, send, error };
}

it("renews once on active input and keeps sending across the original expiry", async () => {
  vi.useFakeTimers();
  const { queue, move, renew, renewal, take, send, release } = renewingQueue();
  try {
    await vi.advanceTimersByTimeAsync(57_499);
    move();
    await vi.advanceTimersByTimeAsync(500);
    expect(renew).not.toHaveBeenCalled();
    move();
    await vi.advanceTimersByTimeAsync(17);
    move();
    await vi.advanceTimersByTimeAsync(17);
    expect(renew).toHaveBeenCalledExactlyOnceWith("first", expect.any(AbortSignal));
    expect(send).toHaveBeenCalledTimes(4);
    expect(queue.busy).toBe(false);
    renewal.resolve({ id: "first", expiresAt: Date.now() + 60_000 });
    await vi.advanceTimersByTimeAsync(2_500);
    move();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(5);
    expect(take).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledOnce();
    queue.dispose();
    expect(release).toHaveBeenCalledExactlyOnceWith("first");
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});

it.each(["lost", "late", "disposed", "revoked"])("handles a %s renewal without replaying input", async (mode) => {
  vi.useFakeTimers();
  const { queue, move, renew, renewal, take, send, release, error } = renewingQueue();
  try {
    await vi.advanceTimersByTimeAsync(59_700);
    move();
    await vi.advanceTimersByTimeAsync(17);
    expect(renew).toHaveBeenCalledOnce();
    if (mode === "disposed") {
      queue.dispose();
      expect(renew.mock.calls[0]?.[1].aborted).toBe(true);
    } else if (mode === "revoked") {
      renewal.reject(new HostRequestError(409, "lease_inactive", "Inactive"));
    } else if (mode === "lost") {
      renewal.reject(new TypeError("Network failure"));
    }
    await vi.advanceTimersByTimeAsync(17);
    move();
    await vi.advanceTimersByTimeAsync(300);
    take.mockResolvedValueOnce({ id: "second", expiresAt: Date.now() + 60_000 });
    move();
    await vi.advanceTimersByTimeAsync(0);
    renewal.resolve({ id: "first", expiresAt: Date.now() + 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(renew).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledTimes(mode === "revoked" ? 1 : 0);
    queue.dispose();
    const stopped = mode === "disposed" || mode === "revoked";
    expect(take).toHaveBeenCalledTimes(stopped ? 1 : 2);
    expect(send).toHaveBeenCalledTimes(stopped ? 2 : 4);
    expect(release).toHaveBeenCalledExactlyOnceWith(stopped ? "first" : "second");
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});

it.each([false, true])("limits wheel writes and drains them before a key (negotiated: %s)", async (enabled) => {
  const replies = Array.from({ length: 6 }, () => deferred<void>());
  let index = 0;
  const send = vi.fn((_action: unknown) => replies[index++]!.promise);
  const queue = remoteInputQueue({
    take: async () => ({ id: "lease", expiresAt: Date.now() + 10000 }),
    release: vi.fn(async () => {}),
    canPipelineWheel: () => enabled,
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  try {
    const wheel = { kind: "wheel", nx: 0.3, ny: 0.4, deltaX: 0, deltaY: 10 } as const;
    const key = { kind: "text", text: "once" } as const;
    queue.send(wheel);
    await Promise.resolve();
    for (let i = 0; i < 4; i++) queue.send(wheel);
    queue.send(key);
    queue.send(wheel);
    const limit = enabled ? 3 : 1;
    expect(send).toHaveBeenCalledTimes(limit);
    const resolve = async (i: number) => {
      replies[i]!.resolve();
      await replies[i]!.promise;
    };
    await resolve(limit - 1);
    expect(send.mock.calls[limit]?.[0]).toEqual({ ...wheel, deltaY: enabled ? 20 : 40 });
    await resolve(limit);
    if (enabled) {
      await resolve(1);
      expect(send).toHaveBeenCalledTimes(4);
      await resolve(0);
    }
    expect(send).toHaveBeenCalledTimes(limit + 2);
    expect(send.mock.calls.at(-1)?.[0]).toEqual(key);
    await resolve(limit + 1);
    expect(send.mock.calls.at(-1)?.[0]).toEqual(wheel);
    await resolve(limit + 2);
  } finally {
    queue.dispose();
  }
});

it("expands a saturated scroll only on timely confirmations and releases the extra slots after a stall", async () => {
  vi.useFakeTimers();
  const replies = Array.from({ length: 12 }, () => deferred<void>());
  let index = 0;
  const send = vi.fn((_action: unknown) => replies[index++]!.promise);
  const queue = remoteInputQueue({
    take: async () => ({ id: "lease", expiresAt: Date.now() + 10000 }),
    release: vi.fn(async () => {}),
    canPipelineWheel: () => true,
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  const move = () => queue.send({ kind: "wheel", nx: 0.2, ny: 0.5, deltaX: 0, deltaY: 1 });
  const confirm = async (i: number) => {
    replies[i]!.resolve();
    await replies[i]!.promise;
  };
  try {
    move();
    await Promise.resolve();
    for (let i = 0; i < 4; i++) move();
    expect(send).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(80);
    await confirm(0);
    move();
    move();
    expect(send).toHaveBeenCalledTimes(5);
    await confirm(1);
    move();
    move();
    expect(send).toHaveBeenCalledTimes(7);
    await confirm(2);
    move();
    expect(send).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(400);
    await confirm(3);
    await confirm(4);
    expect(send).toHaveBeenCalledTimes(8);
    await confirm(5);
    expect(send).toHaveBeenCalledTimes(9);
    const text = { kind: "text", text: "once" } as const;
    queue.send(text);
    await confirm(8);
    await confirm(7);
    expect(send).toHaveBeenCalledTimes(9);
    await confirm(6);
    expect(send).toHaveBeenLastCalledWith(text, expect.any(AbortSignal));
    expect(send.mock.calls.slice(0, 9).map(([a]) => (a as { deltaY: number }).deltaY)).toEqual([
      1, 1, 1, 2, 1, 1, 1, 1, 1,
    ]);
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});

it("keeps pace with 60 Hz movement across a confirmed 120 ms round trip", async () => {
  vi.useFakeTimers();
  let active = 0;
  let peak = 0;
  let distance = 0;
  const send = vi.fn(async (action: { kind: string; deltaY?: number }) => {
    peak = Math.max(peak, ++active);
    distance += action.deltaY ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 120));
    active--;
  });
  const queue = remoteInputQueue({
    take: async () => ({ id: "lease", expiresAt: Date.now() + 10000 }),
    release: vi.fn(async () => {}),
    canPipelineWheel: () => true,
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  try {
    for (let i = 0; i < 120; i++) {
      if (i === 60) send.mockClear();
      queue.send({ kind: "wheel", nx: 0.2, ny: 0.5, deltaX: 0, deltaY: 1 });
      await vi.advanceTimersByTimeAsync(i % 3 === 0 ? 16 : 17);
    }
    expect(send).toHaveBeenCalledTimes(60);
    expect(peak).toBe(8);
    queue.send({ kind: "text", text: "after" });
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(60);
    await vi.advanceTimersByTimeAsync(25);
    expect(send.mock.calls.at(-1)?.[0]).toEqual({ kind: "text", text: "after" });
    expect(distance).toBe(120);
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});

it("bounds outstanding batched samples and drains every receipt before the next contact", async () => {
  const packets = Array.from({ length: 5 }, () => deferred<void>());
  const prepareInput = vi.fn();
  let count = 0;
  const send = vi.fn((_action: unknown) => packets[Math.floor(count++ / 3)]?.promise ?? Promise.resolve());
  const queue = remoteInputQueue({
    take: async () => ({ id: "lease", expiresAt: Date.now() + 10000 }),
    release: vi.fn(async () => {}),
    canPipelineWheel: () => true,
    canBatchWheel: () => true,
    prepareInput,
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  const wheel = { kind: "wheel", nx: 0.4, ny: 0.5, deltaX: 0, deltaY: 3 } as const;
  try {
    queue.send(wheel);
    await Promise.resolve();
    for (let i = 1; i < 16; i++) queue.send(wheel);
    queue.prepareInput();
    queue.send({ kind: "text", text: "next" });
    expect(send).toHaveBeenCalledTimes(14);
    packets[2]!.resolve();
    await packets[2]!.promise;
    expect(send).toHaveBeenCalledTimes(15);
    expect(send.mock.calls.at(-1)?.[0]).toEqual({ ...wheel, deltaY: 6 });
    for (const index of [4, 3, 1, 0]) {
      expect(prepareInput).not.toHaveBeenCalled();
      packets[index]!.resolve();
      await packets[index]!.promise;
    }
    expect(prepareInput).toHaveBeenCalledOnce();
    expect(send.mock.calls.at(-1)?.[0]).toEqual({ kind: "text", text: "next" });
  } finally {
    queue.dispose();
  }
});

it("backs off when extra HTTP positions only wait for a free connection", async () => {
  vi.useFakeTimers();
  const available = [0, 0, 0, 0];
  const delays: number[] = [];
  const send = vi.fn(async () => {
    const now = performance.now();
    const next = available.shift()!;
    const end = Math.max(now, next) + 120;
    available.push(end);
    delays.push(end - now);
    await new Promise((resolve) => setTimeout(resolve, end - now));
  });
  const queue = remoteInputQueue({
    take: async () => ({ id: "lease", expiresAt: Date.now() + 10000 }),
    release: vi.fn(async () => {}),
    canPipelineWheel: () => true,
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  try {
    for (let i = 0; i < 180; i++) {
      queue.send({ kind: "wheel", nx: 0.2, ny: 0.5, deltaX: 0, deltaY: 1 });
      await vi.advanceTimersByTimeAsync(i % 3 === 0 ? 16 : 17);
    }
    expect(delays.some((ms) => ms > 120)).toBe(true);
    expect(Math.max(...delays.slice(-40))).toBe(120);
    expect(send.mock.calls.length).toBeGreaterThan(90);
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});

it("keeps a third contact behind a serial wheel still waiting on the previous touch", async () => {
  const receipt = deferred<void>();
  const prepareInput = vi.fn();
  const send = vi.fn(async (_action: unknown) => {});
  const queue = remoteInputQueue({
    take: async () => ({ id: "lease", expiresAt: Date.now() + 10000 }),
    release: vi.fn(async () => {}),
    prepareInput,
    canPipelineWheel: () => false,
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  try {
    const wheel = { kind: "wheel", nx: 0.2, ny: 0.5, deltaX: 0, deltaY: 15 } as const;
    queue.prepareInput();
    queue.send(wheel);
    await Promise.resolve();
    await Promise.resolve();
    queue.prepareInput();
    send.mockReturnValueOnce(receipt.promise);
    queue.send({ ...wheel, nx: 0.5 });
    queue.prepareInput();
    queue.send({ ...wheel, nx: 0.8 });
    expect(prepareInput).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
    receipt.resolve();
    await receipt.promise;
    expect(prepareInput).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith({ ...wheel, nx: 0.8 }, expect.any(AbortSignal));
  } finally {
    queue.dispose();
  }
});

it("keeps the previous swipe's tail on its own target until all outstanding positions settle", async () => {
  const replies = Array.from({ length: 5 }, () => deferred<void>());
  const prepareInput = vi.fn();
  const take = vi.fn(async () => ({ id: "lease", expiresAt: Date.now() + 10000 }));
  let index = 0;
  const send = vi.fn((_action: unknown) => replies[index++]!.promise);
  const queue = remoteInputQueue({
    take,
    release: vi.fn(async () => {}),
    prepareInput,
    canPipelineWheel: () => true,
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  try {
    const left = { kind: "wheel", nx: 0.25, ny: 0.5, deltaX: 0, deltaY: 28 } as const;
    const right = { ...left, nx: 0.75 };
    queue.prepareInput();
    expect(take).not.toHaveBeenCalled();
    queue.send(left);
    await Promise.resolve();
    for (let i = 0; i < 6; i++) queue.send(left);
    queue.prepareInput();
    for (let i = 0; i < 7; i++) queue.send(right);
    expect(send).toHaveBeenCalledTimes(3);
    for (const i of [2, 3, 1]) {
      replies[i]!.resolve();
      await replies[i]!.promise;
    }
    expect(send.mock.calls.map(([action]) => action)).toEqual([left, left, left, { ...left, deltaY: 112 }]);
    expect(prepareInput).toHaveBeenCalledTimes(1);
    replies[0]!.resolve();
    await replies[0]!.promise;
    expect(prepareInput).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[4]?.[0]).toEqual({ ...right, deltaY: 196 });
    expect(take).toHaveBeenCalledTimes(1);
    replies[4]!.resolve();
  } finally {
    queue.dispose();
  }
});

it("separates opposite swipes even when both finish before the first grant", async () => {
  const grant = deferred<{ id: string; expiresAt: number }>();
  const send = vi.fn(async (_action: unknown) => {});
  const queue = remoteInputQueue({
    take: () => grant.promise,
    release: vi.fn(async () => {}),
    send,
    waiting: vi.fn(),
    error: vi.fn(),
  });
  try {
    const left = { kind: "wheel", nx: 0.25, ny: 0.5, deltaX: 0, deltaY: 56 } as const;
    const right = { ...left, nx: 0.75, deltaY: -56 };
    queue.send(left);
    queue.prepareInput();
    queue.send(right);
    grant.resolve({ id: "lease", expiresAt: Date.now() + 10000 });
    await grant.promise;
    await Promise.resolve();
    expect(send.mock.calls.map(([action]) => action)).toEqual([left, right]);
  } finally {
    queue.dispose();
  }
});

it("retires an unanswered claim and releases the late grant without sending the old burst", async () => {
  vi.useFakeTimers();
  const { grant, options, queue } = setup();
  try {
    await vi.advanceTimersByTimeAsync(2500);
    expect(options.waiting).toHaveBeenLastCalledWith(false);
    expect(options.error).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }));
    queue.send({ kind: "text", text: "obsolete" });
    grant.resolve({ id: "late", expiresAt: Date.now() + 10000 });
    await grant.promise;
    expect(options.release).toHaveBeenCalledExactlyOnceWith("late");
    expect(options.send).not.toHaveBeenCalled();
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});

it.each(["timeout", "dispose"])("cancels a stuck write on %s without replay or a late error", async (reason) => {
  vi.useFakeTimers();
  const { grant, options, queue } = setup();
  try {
    const held = deferred<void>();
    options.send.mockReturnValueOnce(held.promise);
    await vi.advanceTimersByTimeAsync(1800);
    grant.resolve({ id: "active", expiresAt: Date.now() + 10000 });
    await grant.promise;
    const signal = options.send.mock.calls[0]![1];
    await vi.advanceTimersByTimeAsync(2499);
    expect(signal.aborted).toBe(false);
    if (reason === "dispose") queue.dispose();
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    held.reject(new Error("late"));
    await held.promise.catch(() => {});
    expect(options.send).toHaveBeenCalledOnce();
    expect(options.release).toHaveBeenCalledExactlyOnceWith("active");
    if (reason === "dispose") expect(options.error).not.toHaveBeenCalled();
    else expect(options.error).toHaveBeenCalledExactlyOnceWith({ code: "outcome_unknown" });
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});
