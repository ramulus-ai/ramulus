import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { egressMode, RelayEgress } from "./egress.ts";
import { EgressRate } from "./egress-rate.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Relay registration egress", () => {
  it("uses one private bucket for all sessions of an authenticated key", async () => {
    const e = new RelayEgress("fair");
    const sessions = Array.from({ length: 32 }, (_, i) => e.join(i < 8 ? "private-key" : `device-${i}`));
    const flows = sessions.map((s) => s.open(80));
    const order: number[] = [];
    await Promise.all(
      flows.map(async (f, i) => {
        const ticket = await f.request(32768, new AbortController().signal);
        expect(ticket.commit()).toBe(true);
        expect(ticket.commit()).toBe(false);
        ticket.release();
        order.push(i);
      }),
    );
    expect(order.slice(0, 25)).toEqual([0, ...Array.from({ length: 24 }, (_, i) => i + 8)]);
    expect(e.snapshot()).toMatchObject({ activeDevices: 25, activeSessions: 32, grants: 32, pending: 0 });
    expect(JSON.stringify(e.snapshot())).not.toContain("private-key");
    e.close();
    expect(e.snapshot()).toMatchObject({
      activeDevices: 0,
      activeSessions: 0,
      activeStreams: 0,
      queuedBytes: 0,
      timer: false,
    });
  });
  it("spends deficits in bytes across unequal slices and rotates a device's streams", async () => {
    const e = new RelayEgress("fair");
    const a = e.join("A"),
      b = e.join("B");
    const stop = new AbortController();
    const order: string[] = [];
    const work = [
      ...Array.from({ length: 8 }, () => ({ flow: a.open(80), bytes: 8192, id: "a" })),
      ...Array.from({ length: 2 }, () => ({ flow: b.open(80), bytes: 32768, id: "b" })),
    ];
    await Promise.all(
      work.map(async ({ flow, bytes, id }) => {
        const grant = await flow.request(bytes, stop.signal);
        expect(grant.commit()).toBe(true);
        order.push(id);
      }),
    );
    expect(order.join("")).toBe("aaaabaaaab");
    e.close();
  });
  it.each(["release", "abort"] as const)("does not bank unspent visits after %s", async (action) => {
    const scheduler = new RelayEgress("fair");
    const a = scheduler.join("A");
    const flows = Array.from({ length: 4 }, () => a.open(80));
    const b = scheduler.join("B").open(80);
    const first = flows[0];
    if (!first) throw new Error("Missing file producer");
    for (const size of [65536, 32768, 32768, 32768]) {
      const stop = new AbortController();
      const grant = await first.request(size, stop.signal);
      if (action === "abort") stop.abort();
      else grant.release();
      expect(grant.commit()).toBe(false);
    }
    const order: string[] = [];
    await Promise.all(
      [...flows, b].map(async (flow) => {
        const ticket = await flow.request(32768, new AbortController().signal);
        expect(ticket.commit()).toBe(true);
        order.push(flow === b ? "b" : "a");
      }),
    );
    expect(order.join("")).toBe("abaaa");
    expect(scheduler.snapshot()).toMatchObject({ queuedDevices: 0, pending: 0, grants: 5 });
    scheduler.close();
  });

  it("does not award a provisional quantum when a sibling stays ready", async () => {
    const scheduler = new RelayEgress("fair");
    const signal = new AbortController().signal;
    const a = scheduler.join("A");
    const other = scheduler.join("B");
    const cancelled = await a.open(80).request(32768, signal);
    const order: string[] = [];
    const sent = [a, a, other].map(async (session) => {
      const ticket = await session.open(80).request(32768, signal);
      expect(ticket.commit()).toBe(true);
      order.push(session === a ? "a" : "b");
    });
    cancelled.release();
    await Promise.all(sent);
    expect(order.join("")).toBe("aba");
    scheduler.close();
  });

  it("rejoins at the tail after leaving the pending set, even with open streams", async () => {
    const scheduler = new RelayEgress("fair");
    const a = scheduler.join("A").open(80);
    const b = scheduler.join("B").open(80);
    const signal = new AbortController().signal;
    expect((await a.request(32768, signal)).commit()).toBe(true);
    expect(scheduler.snapshot()).toMatchObject({ activeStreams: 2, queuedDevices: 0, pending: 0 });
    const order: string[] = [];
    await Promise.all(
      [b, a].map(async (flow) => {
        const ticket = await flow.request(32768, signal);
        expect(ticket.commit()).toBe(true);
        order.push(flow === b ? "b" : "a");
      }),
    );
    expect(order.join("")).toBe("ba");
    scheduler.close();
  });

  it("inspects a deferred round once and drops cancelled devices with idle streams", async () => {
    const scheduler = new RelayEgress("fair");
    const cancel = new AbortController();
    const due = performance.now() + 500;
    const earliest = vi.fn(() => due);
    const waits = Array.from({ length: 32 }, (_, index) => {
      const session = scheduler.join(String(index));
      for (let i = 0; i < 127; i++) session.open(80);
      return session.open(80).request(32768, cancel.signal, earliest);
    });
    const results = Promise.allSettled(waits);
    await vi.advanceTimersByTimeAsync(1);
    expect(earliest).toHaveBeenCalledTimes(32);
    expect(scheduler.snapshot()).toMatchObject({ activeStreams: 4096, queuedDevices: 32, pending: 32 });
    expect(vi.getTimerCount()).toBe(1);
    cancel.abort();
    expect((await results).every((result) => result.status === "rejected")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(scheduler.snapshot()).toMatchObject({ activeStreams: 4096, queuedDevices: 0, pending: 0, timer: false });
    scheduler.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a burst of unrelated tiny files until both waiting devices get a turn", async () => {
    const scheduler = new RelayEgress("fair");
    const signal = new AbortController().signal;
    const order: number[] = [];
    const workers = Array.from({ length: 18 }, (_, index) => scheduler.join(String(index)).open(80));
    await Promise.all(
      workers.map(async (flow, index) => {
        const ticket = await flow.request(index < 2 ? 32768 : 1024, signal);
        expect(ticket.commit()).toBe(true);
        order.push(index);
      }),
    );
    expect(order.slice(0, 8)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(order.slice(8, 10)).toEqual([0, 1]);
    expect(scheduler.snapshot().sparseGrants).toBe(16);
    scheduler.close();
  });

  it("does not retain a cancelled read or let an old grant settle a replacement", async () => {
    const scheduler = new RelayEgress("fair");
    const old = scheduler.join("shared");
    const flow = old.open(80);
    const waiter = new AbortController();
    const permit = await flow.acquire(waiter.signal);
    const ticket = await flow.request(32768, waiter.signal);
    waiter.abort();
    expect(scheduler.snapshot()).toMatchObject({ readers: 0, pending: 0, heldBytes: 0 });
    old.close();
    const session = scheduler.join("shared");
    const successor = session.open(80);
    const signal = new AbortController().signal;
    const next = await successor.request(1024, signal);
    expect(ticket.commit()).toBe(false);
    permit.account(1_000_000);
    permit.release();
    expect(next.commit()).toBe(true);
    scheduler.close();
    expect(scheduler.snapshot()).toMatchObject({ grants: 1, cancelled: 1, readers: 0, pending: 0, heldBytes: 0 });
  });

  it("cancels before and after granting, returns unspent slots and rejects stale sessions", async () => {
    const e = new RelayEgress("adaptive");
    const s = e.join("a"),
      f = s.open(100),
      other = s.open(100);
    const cancel = new AbortController();
    const ticket = await f.request(58 * 1024, cancel.signal);
    const waiting = other.request(4096, cancel.signal, () => 5000);
    cancel.abort();
    await expect(waiting).rejects.toThrow();
    expect(ticket.commit()).toBe(false);
    expect(e.snapshot()).toMatchObject({ grants: 0, cancelled: 2, queuedBytes: 0 });
    const next = other.request(4096, new AbortController().signal, () => 5000);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    e.close();
    await expect(next).rejects.toThrow("closed");
    expect(vi.getTimerCount()).toBe(0);
    expect(() => s.open(100)).toThrow("closed");
  });
  it("withdraws in two stages without waiting for a pacing deadline or leaking queued readers", async () => {
    const scheduler = new RelayEgress("adaptive");
    const session = scheduler.join("a");
    const signal = new AbortController().signal;
    const flows = Array.from({ length: 9 }, () => session.open(80));
    await Promise.all(flows.slice(0, 8).map((flow) => flow.acquire(signal)));
    const blocked = flows[8]!.acquire(signal);
    const ticket = flows[0]!.request(32768, signal, () => 5000);
    await Promise.resolve();
    expect(scheduler.snapshot()).toMatchObject({ waitingReaders: 1, pending: 1, timer: true });
    scheduler.withdraw("pacing");
    expect(scheduler.snapshot().mode).toBe("fair");
    scheduler.withdraw("all");
    (await blocked).release();
    expect((await ticket).commit()).toBe(false);
    expect(session.collecting).toBe(false);
    session.wire(64);
    session.wait("drainWaitMs", 34);
    session.resetStream();
    flows[0]?.sent(4096);
    flows[0]?.credit(1024);
    expect(scheduler.snapshot()).toMatchObject({
      wireBytes: 0,
      deliveredBytes: 0,
      payloadBytes: 0,
      drainWaitMs: 0,
      resets: 0,
    });
    expect(scheduler.snapshot()).toMatchObject({ mode: "off", pending: 0, waitingReaders: 0, timer: false });
    scheduler.close();
    expect(scheduler.snapshot()).toMatchObject({ readers: 0, heldBytes: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["adaptive", "pace"] as const)(
    "keeps an ordinary first grant together across source reads in %s",
    async (mode) => {
      const e = new RelayEgress(mode);
      const a = e.join("first").open(80);
      const b = e.join("second").open(80);
      const signal = new AbortController().signal;
      const send = async (flow: typeof a) => {
        const grant = await flow.request(32768, signal);
        expect(grant.commit()).toBe(true);
        flow.sent(32768);
      };
      await send(a);
      await send(a);
      const other = send(b);
      await vi.advanceTimersByTimeAsync(1);
      expect(b.inFlight).toBe(0);
      await send(a);
      await send(a);
      expect(a.inFlight).toBe(a.threshold);
      expect(e.snapshot()).toMatchObject({ grants: 4, pending: 1, deliveredBytes: 0, inFlight: 131072 });
      await vi.advanceTimersByTimeAsync(100);
      a.credit(131072);
      await other;
      expect(e.rate.rate).toBeGreaterThan(0);
      expect(e.snapshot()).toMatchObject({
        grants: 5,
        pending: 0,
        deliveredBytes: 131072,
        inFlight: 32768,
        timerFires: 0,
      });
      e.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("gives the next device a bounded turn if the first read never returns", async () => {
    const e = new RelayEgress("adaptive");
    const a = e.join("first").open(80),
      b = e.join("second").open(80);
    const signal = new AbortController().signal;
    const send = async (flow: typeof a) => {
      const grant = await flow.request(65536, signal);
      expect(grant.commit()).toBe(true);
      flow.sent(65536);
    };
    await send(a);
    const pending = send(b);
    await vi.advanceTimersByTimeAsync(4);
    await pending;
    expect(e.snapshot()).toMatchObject({ grants: 2, timerFires: 1, inFlight: 131072, rate: 0 });
    const next = send(b);
    await vi.advanceTimersByTimeAsync(110);
    expect(b.inFlight).toBe(65536);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(b.inFlight).toBe(131072);
    expect(a.inFlight).toBe(65536);
    e.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["retire", "withdraw", "small", "sparse"] as const)(
    "ends or bypasses startup preference for %s",
    async (action) => {
      const e = new RelayEgress("adaptive");
      const s = e.join("first"),
        a = s.open(80),
        b = e.join("second").open(80);
      const signal = new AbortController().signal;
      const initial = await a.request(32768, signal);
      expect(initial.commit()).toBe(true);
      a.sent(32768);
      if (action === "small") b.threshold = 32768;
      const pending = b.request(action === "sparse" ? 1024 : 32768, signal);
      await vi.advanceTimersByTimeAsync(0);
      if (action === "retire" || action === "withdraw") {
        expect(e.snapshot()).toMatchObject({ pending: 1, timer: true });
        if (action === "retire") s.finish(a);
        else e.withdraw("pacing");
      }
      const next = await pending;
      expect(next.commit()).toBe(true);
      expect(e.snapshot()).toMatchObject({ grants: 2, timerFires: 0, pending: 0 });
      e.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("keeps the first deadline fixed across fragments and respects later stream deadlines", async () => {
    const e = new RelayEgress("adaptive");
    const a = e.join("one").open(80),
      b = e.join("two").open(80);
    const start = performance.now(),
      signal = new AbortController().signal;
    const send = async () => {
      const grant = await a.request(32768, signal);
      expect(grant.commit()).toBe(true);
      a.sent(32768);
    };
    await send();
    const later = b.request(32768, signal, () => start + 5);
    await vi.advanceTimersByTimeAsync(3);
    await send();
    await vi.advanceTimersByTimeAsync(1);
    expect(e.snapshot()).toMatchObject({ pending: 1, timerFires: 0, grants: 2 });
    await vi.advanceTimersByTimeAsync(1);
    const grant = await later;
    expect(grant.commit()).toBe(true);
    expect(e.snapshot()).toMatchObject({ timerFires: 1, grants: 3 });
    e.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not strand ordinary grants when three flows start below the threshold", async () => {
    const e = new RelayEgress("adaptive");
    const stop = new AbortController();
    const streams = [e.join("a"), e.join("b"), e.join("c")].map((s) => s.open(80));
    const compete = Promise.all(
      streams.map(async (f, i) => {
        if (i === 2) f.threshold = 32768;
        for (let n = 0; n < 5; n++) {
          const grant = await f.request(32768, stop.signal);
          expect(grant.commit()).toBe(true);
          f.sent(32768);
          if (i !== 0 && f.inFlight >= f.threshold) f.credit(f.threshold);
        }
      }),
    );
    await vi.runAllTimersAsync();
    await compete;
    expect(e.snapshot().grants).toBe(15);
    expect(e.snapshot().deliveredBytes).toBe(9 * 32768);
    e.close();
    expect(e.snapshot().inFlight).toBe(0);
  });
  it("counts producing keys once across idle, concurrent, retired and reopened sessions", () => {
    const e = new RelayEgress("adaptive");
    const a = e.join("a");
    const b = e.join("a");
    const c = e.join("c");
    expect(e.snapshot()).toMatchObject({ activeDevices: 2, producingDevices: 0 });
    const first = a.open(80);
    const second = b.open(80);
    c.open(80);
    expect(e.snapshot()).toMatchObject({ activeStreams: 3, producingDevices: 2 });
    a.finish(first);
    a.finish(first);
    expect(e.snapshot().producingDevices).toBe(2);
    b.finish(second);
    expect(e.snapshot().producingDevices).toBe(1);
    b.open(80);
    expect(e.snapshot().producingDevices).toBe(2);
    c.close();
    expect(e.snapshot().producingDevices).toBe(1);
    e.close();
    expect(e.snapshot()).toMatchObject({ activeStreams: 0, producingDevices: 0 });
  });
  it("grants an available read directly and admits older waiters before a new read", async () => {
    const scheduler = new RelayEgress("fair");
    const session = scheduler.join("a");
    const flow = session.open(80);
    const cancel = new AbortController();
    const added = vi.spyOn(cancel.signal, "addEventListener");
    const first = await flow.acquire(cancel.signal);
    expect(added).toHaveBeenCalledTimes(1);
    expect(flow.reader).toBeUndefined();
    const occupied = await Promise.all(Array.from({ length: 7 }, () => session.open(80).acquire(cancel.signal)));
    const older = session.open(80);
    const queued = older.acquire(cancel.signal);
    expect(scheduler.snapshot().waitingReaders).toBe(1);
    first.release();
    const reentry = flow.acquire(cancel.signal);
    expect(older.permit).toBeDefined();
    expect(flow.permit).toBeUndefined();
    expect(scheduler.snapshot()).toMatchObject({ readers: 8, waitingReaders: 1 });
    expect(older.permit).toBe(await queued);
    for (const slot of occupied) slot.release();
    const next = await reentry;
    first.account(1024 * 1024);
    first.release();
    expect(flow.permit).toBe(next);
    expect(scheduler.snapshot()).toMatchObject({ readers: 2, waitingReaders: 0, heldBytes: 131072 });
    cancel.abort();
    expect(scheduler.snapshot()).toMatchObject({ readers: 0, waitingReaders: 0, heldBytes: 0 });
    scheduler.close();
    added.mockRestore();
  });
  it.each(["fair", "adaptive"] as const)(
    "retains a single reader's share against eight sessions in %s",
    async (mode) => {
      const scheduler = new RelayEgress(mode);
      const signal = new AbortController().signal;
      const many = Array.from({ length: 8 }, () => scheduler.join("same").open(80));
      const solo = scheduler.join("solo").open(80);
      let permit = await solo.acquire(signal);
      const occupied = await Promise.all(many.slice(0, 7).map((flow) => flow.acquire(signal)));
      const extra = many[7]!.acquire(signal);
      for (let i = 0; i < 4; i++) {
        permit.release();
        const renewed = solo.acquire(signal);
        await Promise.resolve();
        expect(solo.permit).toBeDefined();
        expect(many[7]?.permit).toBeUndefined();
        permit = await renewed;
        expect(scheduler.snapshot()).toMatchObject({ readers: 8, waitingReaders: 1, heldBytes: 524288 });
      }
      // A key not renewing its permit leaves the slot available immediately
      // after the same-turn requests have been considered.
      permit.release();
      const last = await extra;
      expect(many[7]?.permit).toBe(last);
      last.release();
      for (const item of occupied) item.release();
      scheduler.close();
      expect(scheduler.snapshot()).toMatchObject({ readers: 0, waitingReaders: 0, heldBytes: 0 });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("rotates equally represented keys without reordering a key's own readers", async () => {
    const scheduler = new RelayEgress("fair");
    const signal = new AbortController().signal;
    const occupied = await Promise.all(
      Array.from({ length: 8 }, () => scheduler.join("active").open(80).acquire(signal)),
    );
    const key = scheduler.join("a");
    const a1 = key.open(80);
    const a2 = key.open(80);
    const b = scheduler.join("b").open(80);
    const queue = [a1, a2, b].map((f) => f.acquire(signal));
    occupied[0]?.release();
    expect(a1.permit).toBeDefined();
    occupied[1]?.release();
    expect(b.permit).toBeDefined();
    expect(a2.permit).toBeUndefined();
    occupied[2]?.release();
    await Promise.all(queue);
    scheduler.close();
    expect(scheduler.snapshot()).toMatchObject({ readers: 0, waitingReaders: 0, heldBytes: 0 });
  });

  it("cancels the returning reader before deferred admission without stranding its peer", async () => {
    const scheduler = new RelayEgress("adaptive");
    const signal = new AbortController().signal;
    const many = scheduler.join("a");
    const solo = scheduler.join("b").open(80);
    const permit = await solo.acquire(signal);
    await Promise.all(Array.from({ length: 7 }, () => many.open(80).acquire(signal)));
    const waiting = many.open(80).acquire(signal);
    permit.release();
    const stop = new AbortController();
    const renewal = solo.acquire(stop.signal);
    stop.abort();
    await expect(renewal).rejects.toThrow();
    (await waiting).release();
    expect(scheduler.snapshot()).toMatchObject({ readers: 7, waitingReaders: 0 });
    scheduler.close();
    expect(scheduler.snapshot()).toMatchObject({ readers: 0, waitingReaders: 0, heldBytes: 0 });
  });

  it("keeps the single FIFO for the pacing-only control", async () => {
    const scheduler = new RelayEgress("pace");
    const signal = new AbortController().signal;
    const many = scheduler.join("a");
    const solo = scheduler.join("b").open(80);
    const permit = await solo.acquire(signal);
    await Promise.all(Array.from({ length: 7 }, () => many.open(80).acquire(signal)));
    const older = many.open(80);
    const waiting = older.acquire(signal);
    permit.release();
    const renewal = solo.acquire(signal);
    expect(older.permit).toBeDefined();
    expect(solo.permit).toBeUndefined();
    (await waiting).release();
    (await renewal).release();
    scheduler.close();
  });

  it("bounds reads, charges backing buffers and releases permits on cancellation", async () => {
    const e = new RelayEgress("fair");
    const s = e.join("a");
    const stop = new AbortController();
    const readers = Array.from({ length: 10 }, () => s.open(100));
    const permits = await Promise.all(readers.slice(0, 8).map((f) => f.acquire(stop.signal)));
    const extra = readers.at(-1)?.acquire(stop.signal);
    permits[0]?.account(2 * 1024 * 1024);
    for (const p of permits.slice(1)) p.release();
    expect(e.snapshot()).toMatchObject({ readers: 1, waitingReaders: 1, oversizeReads: 1, heldBytes: 2 * 1024 * 1024 });
    stop.abort();
    await expect(extra).rejects.toThrow();
    e.close();
    expect(e.snapshot()).toMatchObject({ readers: 0, waitingReaders: 0, heldBytes: 0 });
  });
  it("separates scheduled delay from readiness through the successful commit only", async () => {
    const scheduler = new RelayEgress("fair");
    const flow = scheduler.join("key").open(80);
    const signal = new AbortController().signal;
    const due = performance.now() + 50;
    const waiting = flow.request(32768, signal, () => due);
    await vi.advanceTimersByTimeAsync(50);
    const grant = await waiting;
    vi.advanceTimersByTime(9);
    expect(grant.commit()).toBe(true);
    const stale = await flow.request(32768, signal);
    vi.advanceTimersByTime(100);
    scheduler.withdraw("all");
    expect(stale.commit()).toBe(false);
    expect(scheduler.snapshot()).toMatchObject({
      timerFires: 1,
      paceWaitMs: 50,
      readyWaitMs: 9,
      peakReadyAgeMs: 9,
      grants: 1,
      pending: 0,
    });
    scheduler.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("rechecks a duplex reservation when a grant advances its private deadline", async () => {
    const scheduler = new RelayEgress("adaptive");
    const flow = scheduler.join("key").open(120);
    const signal = new AbortController().signal;
    flow.sent(32768);
    let due = performance.now() + 120;
    const result = flow.request(32768, signal, () => due);
    await vi.advanceTimersByTimeAsync(20);
    expect(scheduler.snapshot().timer).toBe(true);
    due = performance.now();
    flow.credit(32768, 4096);
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.snapshot().timer).toBe(false);
    expect((await result).commit()).toBe(true);
    scheduler.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([
    ["trailing", 1024, 6144, 0, 36],
    ["full", 1024, 32768, 0, 30],
    ["sparse", 1024, 4096, 0, 30],
    ["slow", 512, 6144, 0, 30],
    ["separate", 1024, 6144, 0, 30],
    ["drain", 1024, 6144, 0, 30],
    ["private", 1024, 6144, 32, 32],
    ["later", 1024, 6144, 50, 50],
  ] as const)("bounds tail coalescing for a %s slice", async (kind, rate, bytes, privateMs, expected) => {
    const e = new RelayEgress("adaptive");
    const f = e.join("one").open(80);
    const start = performance.now();
    e.rate.rate = rate;
    e.rate.last = start;
    e.rate.next = start + 30;
    e.rate.phase = kind === "drain" ? "drain" : "steady";
    const pending = f.request(bytes, new AbortController().signal, () => start + privateMs, kind !== "separate");
    await vi.advanceTimersByTimeAsync(expected - 1);
    try {
      expect(e.snapshot()).toMatchObject({ timerFires: 0, pending: 1, timer: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(e.snapshot().timerFires).toBe(1);
      expect((await pending).commit()).toBe(true);
      expect(e.snapshot()).toMatchObject({ paceWaitMs: expected, readyWaitMs: 0, pending: 0 });
      if (kind === "trailing") expect(e.rate.next).toBe(start + 36);
    } finally {
      await vi.advanceTimersByTimeAsync(100);
      (await pending).release();
      e.close();
    }
  });

  it("drops a tail delay when another key becomes ready without spending its turn", async () => {
    const e = new RelayEgress("adaptive");
    const f = e.join("one").open(80);
    const start = performance.now();
    e.rate.rate = 1024;
    e.rate.last = start;
    e.rate.next = start + 30;
    const c = new AbortController();
    const tail = f.request(6144, c.signal, () => 0, true);
    await vi.advanceTimersByTimeAsync(10);
    const sibling = e.join("two").open(80).request(32768, c.signal);
    const all = Promise.allSettled([tail, sibling]);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(e.snapshot().timerFires).toBe(1);
      expect((await tail).commit()).toBe(true);
      await vi.advanceTimersByTimeAsync(5);
      expect(e.snapshot().timerFires).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await sibling).commit()).toBe(true);
    } finally {
      c.abort();
      await all;
      e.close();
    }
  });

  it("uses an upload that preceded the first file and drops it when that session's last file finishes", async () => {
    const e = new RelayEgress("adaptive");
    const a = e.join("one");
    const b = e.join("one");
    const signal = new AbortController().signal;
    a.upload();
    const first = a.open(80);
    const sibling = b.open(80);
    const start = performance.now();
    e.rate.rate = 1024;
    e.rate.last = start;
    e.rate.next = start + 40;
    try {
      const initial = first.request(32768, signal);
      await vi.advanceTimersByTimeAsync(1);
      expect(e.snapshot()).toMatchObject({ timer: false, producingDevices: 1, activeStreams: 2 });
      expect((await initial).commit()).toBe(true);
      a.finish(first);
      const remaining = sibling.request(32768, signal);
      await vi.advanceTimersByTimeAsync(38);
      expect(e.snapshot()).toMatchObject({ timer: true, timerFires: 0, activeSessions: 2, activeStreams: 1 });
      await vi.advanceTimersByTimeAsync(1);
      expect((await remaining).commit()).toBe(true);
      expect(e.snapshot().timerFires).toBe(1);
    } finally {
      e.close();
    }
  });

  it("keeps the shared clock through an upload until the last competing device leaves", async () => {
    const e = new RelayEgress("adaptive");
    const a = e.join("one");
    const b = e.join("two");
    const flow = a.open(80);
    const other = b.open(80);
    const start = performance.now();
    e.rate.rate = 1024;
    e.rate.last = start;
    e.rate.next = start + 60;
    try {
      const pending = flow.request(32768, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(10);
      a.upload();
      await vi.advanceTimersByTimeAsync(10);
      expect(e.snapshot()).toMatchObject({ producingDevices: 2, pending: 1, timer: true });
      b.finish(other);
      await vi.advanceTimersByTimeAsync(0);
      expect(e.snapshot()).toMatchObject({ producingDevices: 1, timer: false, timerFires: 0 });
      expect((await pending).commit()).toBe(true);
    } finally {
      e.close();
    }
  });

  it("advances a shared timer when ordinary credit closes a delivery gap", async () => {
    const e = new RelayEgress("adaptive");
    const f = e.join("one").open(80);
    e.join("two").open(80);
    f.threshold = 32768;
    const start = performance.now();
    f.sent(131072);
    e.rate.sent(start, 131072);
    await vi.advanceTimersByTimeAsync(43);
    f.sent(65536);
    await vi.advanceTimersByTimeAsync(70);
    f.credit(131072, undefined, start, 32768);
    await vi.advanceTimersByTimeAsync(27);
    f.credit(65536, undefined, start + 43, 32768);
    for (let i = 0; i < 3; i++) {
      f.sent(32768);
      e.rate.sent(performance.now(), 32768);
      await vi.advanceTimersByTimeAsync(12);
    }
    expect(e.rate.due(performance.now(), 0)).toBe(start + 315);
    const pending = f.request(32768, new AbortController().signal);
    try {
      await vi.advanceTimersByTimeAsync(45);
      expect(e.snapshot()).toMatchObject({ pending: 1, timer: true });
      f.credit(32768, undefined, start + 140, 32768);
      await vi.advanceTimersByTimeAsync(0);
      expect(e.snapshot()).toMatchObject({ timer: false, timerFires: 0, inFlight: 65536 });
      expect((await pending).commit()).toBe(true);
    } finally {
      await vi.advanceTimersByTimeAsync(150);
      (await pending).release();
      e.close();
    }
  });

  it("leaves idle sessions out of pacing decisions and forgets an expired upload", async () => {
    const e = new RelayEgress("adaptive");
    const parked = Array.from({ length: 31 }, (_, i) => e.join(String(i)));
    const reads = parked.map((s) => vi.spyOn(s, "duplex", "get"));
    const active = e.join("active");
    const flow = active.open(80);
    const signal = new AbortController().signal;
    const submit = async () => {
      const grant = await flow.request(32768, signal);
      expect(grant.commit()).toBe(true);
      flow.sent(32768);
      active.charge(32768);
      active.wire(32800);
    };
    try {
      await submit();
      active.upload();
      await submit();
      await vi.advanceTimersByTimeAsync(1200);
      const read = vi.spyOn(active, "duplex", "get");
      await submit();
      await submit();
      for (const spy of reads) expect(spy).not.toHaveBeenCalled();
      expect(read.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      e.close();
      vi.restoreAllMocks();
    }
  });

  it.each(["upload", "feedback"] as const)("rechecks a sibling's pending file on first reverse %s", async (source) => {
    const e = new RelayEgress("adaptive");
    const session = e.join("same");
    const pending = session.open(80);
    const returning = session.open(80);
    const now = performance.now();
    e.rate.rate = 1024;
    e.rate.last = now;
    e.rate.next = now + 90;
    const due = now + 35;
    const wait = pending.request(32768, new AbortController().signal, () => due);
    await vi.advanceTimersByTimeAsync(10);
    expect(e.snapshot().timer).toBe(true);
    if (source === "upload") session.upload();
    else {
      returning.sent(32768);
      returning.credit(32768, 2048);
    }
    await vi.advanceTimersByTimeAsync(24);
    expect(e.snapshot()).toMatchObject({ timer: true, timerFires: 0 });
    await vi.advanceTimersByTimeAsync(1);
    try {
      expect(e.snapshot()).toMatchObject({ timer: false, timerFires: 1 });
      expect((await wait).commit()).toBe(true);
    } finally {
      await vi.advanceTimersByTimeAsync(100);
      (await wait).release();
      e.close();
    }
  });

  it("does not revisit a shared deadline on ordinary credit or another waiting flow", async () => {
    const e = new RelayEgress("adaptive");
    const session = e.join("same");
    const a = session.open(80);
    const b = session.open(80);
    const c = new AbortController();
    a.sent(131072);
    e.rate.sent(performance.now(), 131072);
    await vi.advanceTimersByTimeAsync(160);
    a.credit(131072);
    a.sent(65536);
    e.rate.sent(performance.now(), 65536);
    const due = Math.ceil(e.rate.next - performance.now());
    expect(due).toBeGreaterThan(10);
    const deadline = vi.fn(() => 0);
    const first = a.request(32768, c.signal, deadline);
    await vi.advanceTimersByTimeAsync(2);
    expect(deadline).toHaveBeenCalledOnce();
    const second = b.request(32768, c.signal, deadline);
    const results = Promise.allSettled([first, second]);
    try {
      await vi.advanceTimersByTimeAsync(1);
      a.credit(32768);
      await vi.advanceTimersByTimeAsync(1);
      a.credit(32768);
      await vi.advanceTimersByTimeAsync(due - 5);
      expect(deadline).toHaveBeenCalledOnce();
      expect(e.snapshot()).toMatchObject({ pending: 2, deliveredBytes: 196608, timerFires: 0 });
      await vi.advanceTimersByTimeAsync(1);
      expect((await first).commit()).toBe(true);
      expect(e.snapshot().timerFires).toBe(1);
    } finally {
      c.abort();
      await results;
      e.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses one deadline for all blocked devices and revisits it when the earliest flow leaves", async () => {
    const e = new RelayEgress("adaptive");
    const flows = Array.from({ length: 32 }, (_, i) => e.join(String(i)).open(80));
    const cancel = new AbortController();
    const rest = new AbortController();
    e.rate.rate = 1000;
    e.rate.last = performance.now();
    e.rate.next = performance.now() + 80;
    const start = performance.now();
    const earliest = vi.fn(() => start + 120);
    const waits = flows.map((f, i) =>
      f.request(32768, i === 0 ? cancel.signal : rest.signal, i === 0 ? () => start + 20 : earliest),
    );
    const all = Promise.allSettled(waits);
    await vi.advanceTimersByTimeAsync(10);
    expect(vi.getTimerCount()).toBe(1);
    expect(earliest).not.toHaveBeenCalled();
    cancel.abort();
    await vi.advanceTimersByTimeAsync(90);
    expect(earliest).toHaveBeenCalledTimes(31);
    expect(e.snapshot()).toMatchObject({ timerFires: 0, pending: 31, timer: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(e.snapshot().timerFires).toBe(1);
    expect((await waits[1])?.commit()).toBe(true);
    rest.abort();
    await all;
    e.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("records a delayed file timer once for the registration, independently of the next registration", async () => {
    const scheduler = new RelayEgress("fair");
    const session = scheduler.join("one");
    const sibling = scheduler.join("two");
    const fresh = new RelayEgress("fair");
    const flow = session.open(80);
    const due = performance.now() + 50;
    const actual = performance.now.bind(performance);
    let late = 0;
    const read = vi.spyOn(performance, "now").mockImplementation(() => actual() + late);
    try {
      const pending = flow.request(32768, new AbortController().signal, () => due);
      await vi.advanceTimersByTimeAsync(5);
      expect(vi.getTimerCount()).toBe(1);
      late = 35;
      await vi.advanceTimersByTimeAsync(45);
      expect((await pending).commit()).toBe(true);
      expect(session.wakes.recent(80)).toBe(true);
      expect(sibling.wakes.recent(80)).toBe(true);
      expect(fresh.wakes.recent(80)).toBe(false);
      await vi.advanceTimersByTimeAsync(80);
      expect(session.wakes.recent(80)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      read.mockRestore();
      scheduler.close();
      fresh.close();
    }
  });
  it("keeps late timers private when observing independent duplex sessions", () => {
    const e = new RelayEgress("observe");
    const a = e.join("one");
    const b = e.join("two");
    try {
      vi.advanceTimersByTime(35);
      a.wakes.fired(performance.now() - 30);
      expect(a.wakes.recent(80)).toBe(true);
      expect(b.wakes.recent(80)).toBe(false);
      expect(e.wakes.recent(80)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      e.close();
    }
  });

  it("keeps observation passive and clears old generation feedback", () => {
    expect(egressMode("invalid")).toBe("off");
    const e = new RelayEgress("observe");
    const s = e.join("test");
    const f = s.open(60);
    expect(f.enabled).toBe(false);
    expect(f.competing).toBe(false);
    f.sent(100);
    s.charge(100);
    s.wire(140);
    s.wait("creditWaitMs", 20);
    s.wait("handlerMs", 50);
    s.wait("drainWaitMs", 70);
    f.credit(60);
    s.close();
    f.credit(40);
    expect(e.snapshot()).toMatchObject({
      wireBytes: 140,
      payloadBytes: 100,
      deliveredBytes: 60,
      creditWaitMs: 20,
      handlerMs: 50,
      drainWaitMs: 70,
      timerFires: 0,
      paceWaitMs: 0,
      readyWaitMs: 0,
      pending: 0,
      timer: false,
      readers: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["adaptive", "pace"] as const)(
    "starts %s from complete small grants while both 16 KiB tails still owe credit",
    async (mode) => {
      const e = new RelayEgress(mode);
      const stop = new AbortController();
      const a = e.join("a").open(80);
      const b = e.join("b").open(80);
      const c = e.join("c").open(80);
      const unit = 16384;
      const at = performance.now();
      for (const f of [a, b, c]) f.threshold = 2 * unit;
      for (const f of [a, b]) {
        for (const n of [3, 1]) {
          const grant = await f.request(n * unit, stop.signal);
          expect(grant.commit()).toBe(true);
          f.sent(n * unit);
        }
      }
      const queued = c.request(3 * unit, stop.signal, () => (mode === "pace" ? at + 140 : 0));
      await vi.advanceTimersByTimeAsync(96);
      expect(e.snapshot()).toMatchObject({ pending: 1, timer: true, grants: 4 });
      a.credit(3 * unit, undefined, at, 3 * unit);
      expect(e.rate.rate).toBe(0);
      await vi.advanceTimersByTimeAsync(15);
      b.credit(3 * unit, undefined, at, 3 * unit);
      expect(e.rate.rate).toBeCloseTo((6 * unit * 0.97) / (111 - 80 * 0.92 + 4));
      expect(e.snapshot()).toMatchObject({ deliveredBytes: 6 * unit, inFlight: 2 * unit, timerFires: 0 });
      if (mode === "pace") {
        // The registration can advance, but the stream still owns its
        // later deadline.
        await vi.advanceTimersByTimeAsync(28);
        expect(e.snapshot()).toMatchObject({ pending: 1, grants: 4, timerFires: 0 });
        await vi.advanceTimersByTimeAsync(1);
      }
      const next = await queued;
      expect(next.commit()).toBe(true);
      c.sent(3 * unit);
      expect(a.inFlight).toBe(unit);
      expect(b.inFlight).toBe(unit);
      expect(e.snapshot().inFlight).toBe(5 * unit);
      e.close();
      expect(e.snapshot()).toMatchObject({ pending: 0, timer: false, inFlight: 0 });
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["adaptive", "pace"] as const)(
    "counts returned ordinary grants across a split startup without moving the committed deadline in %s",
    async (mode) => {
      const e = new RelayEgress(mode);
      const a = e.join("one").open(80);
      const b = e.join("two").open(80);
      const c = e.join("three").open(80);
      const signal = new AbortController().signal;
      const start = performance.now();
      const send = async (f: typeof a) => {
        const ticket = await f.request(65536, signal);
        expect(ticket.commit()).toBe(true);
        f.sent(65536);
      };
      await send(a);
      vi.advanceTimersByTime(4);
      await send(b);
      vi.advanceTimersByTime(111);
      await send(b);
      await send(a);
      vi.advanceTimersByTime(115);
      await send(c);
      await send(c);
      vi.advanceTimersByTime(120);
      a.credit(131072);
      const seed = e.rate.rate;
      expect(seed).toBeCloseTo((131072 * 0.97) / (350 - 80 * 0.92 + 4));
      await send(a);
      const due = e.rate.next;
      vi.advanceTimersByTime(65);
      b.credit(131072);
      expect(e.rate.rate).toBeCloseTo((262144 * 0.97) / (415 - 80 * 0.92 + 4));
      expect(e.rate.next).toBe(due);
      vi.advanceTimersByTime(40);
      c.credit(131072);
      expect(e.rate.rate).toBeCloseTo(seed * 2);
      expect(e.snapshot()).toMatchObject({ inFlight: 65536, deliveredBytes: 393216, grants: 7 });
      expect(performance.now() - start).toBe(455);
      e.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["together", "single", "small", "idle", "newer", "partial", "unsplit", "expired", "drain"] as const)(
    "keeps %s feedback out of the ordinary startup correction",
    (kind) => {
      const r = new EgressRate();
      const a = {},
        b = {};
      r.referenceRtt(80);
      const ordinary = 131072;
      r.sent(0, ordinary);
      r.sent(115, ordinary);
      r.sent(230, ordinary);
      r.credit(a, 2, 350, ordinary, kind === "unsplit" ? 350 : 235, 65536, undefined, true, 0);
      const seed = r.rate;
      if (kind === "expired") {
        r.due(1600, ordinary, true);
        r.credit(b, 2, 1610, ordinary, 1495, 65536, undefined, true, 0);
        expect(r.rate).toBe(0);
        return;
      }
      if (kind === "drain") r.drain(352, 50);
      const t = kind === "together" ? 351 : 415;
      const n = kind === "partial" || kind === "small" ? 32768 : ordinary;
      r.credit(
        b,
        kind === "single" ? 1 : 2,
        t,
        n,
        t - (kind === "newer" ? 351 : 115),
        65536,
        undefined,
        kind !== "idle",
        0,
        kind === "small" ? 32768 : ordinary,
      );
      expect(r.rate).toBe(seed);
    },
  );
  it.each([32768, 131072])("does not estimate from a partial flight with a %i-byte threshold", (threshold) => {
    const r = new EgressRate();
    const key = {};
    r.referenceRtt(80);
    r.sent(0, 65536);
    r.sent(0, 65536);
    const credit = (now: number, bytes: number) =>
      r.credit(key, 1, now, bytes, now, bytes, undefined, true, 0, threshold);
    credit(91, 32768);
    credit(96, 32768);
    expect(r.rate).toBe(0);
    credit(102, 32768);
    if (threshold === 131072) {
      expect(r.rate).toBe(0);
      credit(116, 32768);
      expect(r.rate).toBeCloseTo((131072 * 0.97) / (116 - 80 * 0.92 + 4));
    } else expect(r.rate).toBeCloseTo((98304 * 0.97) / (102 - 80 * 0.92 + 4));
  });
  it("counts phase durations once, excludes idle time and never exports session references", () => {
    const e = new RelayEgress("adaptive");
    const s = e.join("private-token");
    const flow = s.open(80);
    const rate = e.rate;
    const device = { secret: "private-token" };
    rate.sent(0, 131072);
    rate.credit(device, 1, 160, 131072, 160, 32768, undefined, true);
    rate.credit(device, 1, 370, 196608, 260, 32768, 350, true);
    expect(rate.phase).toBe("drain");
    vi.advanceTimersByTime(450);
    const copy = e.snapshot().phaseMs;
    expect(copy).toEqual({ startup: 370, steady: 0, drain: 80, probe: 0 });
    copy.drain = 9999;
    vi.advanceTimersByTime(80);
    s.finish(flow);
    vi.advanceTimersByTime(10000);
    expect(e.snapshot().phaseMs).toEqual({ startup: 370, steady: 0, drain: 160, probe: 0 });
    expect(JSON.stringify(e.snapshot())).not.toContain("private-token");
    expect(vi.getTimerCount()).toBe(0);
    e.close();
  });
  it.each(["before", "after", "on-credit"])("excludes pre-expiry samples from the next flight (%s)", (order) => {
    const rate = new EgressRate();
    const device = {};
    const credit = (now: number, sent: number) =>
      rate.credit(device, 1, now, 131072, now - sent, 32768, undefined, true);
    rate.sent(0, 131072);
    credit(170, 0);
    const fresh = rate.rate;
    expect(fresh).toBeGreaterThan(0);
    if (order !== "on-credit") rate.due(1500, 32768);
    if (order !== "after") credit(1501, 51);
    rate.sent(1510, 131072);
    if (order === "after") credit(1512, 62);
    expect(rate.rate).toBe(0);
    expect(rate.last).toBe(-Infinity);
    credit(1680, 1510);
    expect(rate.rate).toBeCloseTo(fresh);
  });
  it.each([0, 32768])(
    "starts a fresh measurement for a new reader after an unmeasured stall (%i credited)",
    async (returned) => {
      const e = new RelayEgress("adaptive");
      const signal = new AbortController().signal;
      const blocked = e.join("slow").open(80);
      const fresh = e.join("new").open(80);
      async function offer(flow: typeof fresh) {
        for (let i = 0; i < 2; i++) {
          const ticket = await flow.request(65536, signal);
          expect(ticket.commit()).toBe(true);
          flow.sent(65536);
        }
      }
      await offer(blocked);
      vi.advanceTimersByTime(100);
      if (returned) blocked.credit(returned);
      vi.advanceTimersByTime(1900);
      await offer(fresh);
      vi.advanceTimersByTime(160);
      fresh.credit(131072);
      const isolated = new EgressRate();
      isolated.referenceRtt(80);
      isolated.sent(2000, 131072);
      isolated.credit({}, 1, 2160, 131072, 160, 65536, undefined, true);
      expect(e.rate.rate).toBeCloseTo(isolated.rate);
      const before = e.rate.last;
      vi.advanceTimersByTime(20);
      blocked.credit(131072 - returned);
      expect(e.rate.last).toBe(before);
      expect(e.snapshot()).toMatchObject({ inFlight: 0, deliveredBytes: 262144 });
      e.close();
    },
  );
  it("times a new flow independently of unacknowledged continuations after rate expiry", async () => {
    const e = new RelayEgress("adaptive");
    const stalled = e.join("old").open(80);
    const signal = new AbortController().signal;
    const unit = 16 * 1024;
    const offer = async (flow: typeof stalled, units = 3) => {
      const grant = await flow.request(units * unit, signal);
      expect(grant.commit()).toBe(true);
      flow.sent(units * unit);
    };
    stalled.threshold = 2 * unit;
    await offer(stalled);
    vi.advanceTimersByTime(100);
    stalled.credit(3 * unit);
    expect(e.rate.rate).toBeGreaterThan(0);
    await offer(stalled);
    vi.advanceTimersByTime(1300);
    await offer(stalled);
    expect(e.rate.rate).toBe(0);
    // The reset started less than 1.2 s ago and all its bytes so far
    // continued the old flow. A different key joins midway through a refill.
    vi.advanceTimersByTime(460);
    await offer(stalled);
    const fresh = e.join("new").open(80);
    fresh.threshold = 2 * unit;
    const at = performance.now();
    await offer(fresh);
    await offer(fresh, 1);
    await offer(fresh);
    expect(e.rate.due(at, fresh.threshold, true)).toBe(at + 115);
    vi.advanceTimersByTime(104);
    fresh.credit(3 * unit, undefined, at, 3 * unit);
    expect(e.rate.rate).toBe(0);
    vi.advanceTimersByTime(19);
    fresh.credit(4 * unit, undefined, at, 3 * unit);
    expect(e.rate.rate).toBeCloseTo((7 * unit * 0.97) / (123 - 80 * 0.92 + 4));
    expect(e.snapshot()).toMatchObject({ inFlight: 9 * unit, deliveredBytes: 10 * unit });
    const measured = e.rate.rate;
    stalled.credit(9 * unit, undefined, at - 1, 3 * unit);
    expect(e.rate.rate).toBe(measured);
    expect(e.snapshot().inFlight).toBe(0);
    e.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps a continuing flight's start once any current credit has arrived", () => {
    const r = new EgressRate();
    const key = {};
    r.sent(100, 65536, true);
    r.sent(110, 65536, true);
    r.credit(key, 2, 235, 65536, 135, 32768, undefined, true);
    expect(r.rate).toBe(0);
    r.sent(240, 32768);
    r.credit(key, 2, 280, 65536, 170, 32768, undefined, true);
    expect(r.rate).toBeCloseTo((131072 * 0.97) / (180 - 80 * 0.92 + 4));
    expect(r.last).toBe(280);
  });
  it("moves the start once and ignores stale feedback even with another joining flow", () => {
    const r = new EgressRate();
    const key = {};
    r.sent(100, 65536, true);
    r.sent(300, 65536);
    r.credit(key, 3, 301, 65536, 201, 32768, undefined, true);
    expect(r.last).toBe(-Infinity);
    r.sent(325, 65536);
    r.credit(key, 3, 470, 131072, 170, 65536, undefined, true);
    expect(r.rate).toBeCloseTo((131072 * 0.97) / (170 - 80 * 0.92 + 4));
  });
  it("keeps the full transfer interval for a slow first grant on a continuous flow", async () => {
    const e = new RelayEgress("adaptive");
    const f = e.join("one").open(220);
    const signal = new AbortController().signal;
    const offer = async () => {
      const ticket = await f.request(65536, signal);
      expect(ticket.commit()).toBe(true);
      f.sent(65536);
    };
    await offer();
    vi.advanceTimersByTime(1500);
    await offer();
    vi.advanceTimersByTime(220);
    f.credit(131072);
    expect(e.rate.rate).toBeGreaterThan(80);
    expect(e.rate.rate).toBeLessThan(90);
    e.close();
  });
  it("releases outstanding bytes even when their feedback has expired", async () => {
    const e = new RelayEgress("adaptive");
    const f = e.join("one").open(80);
    const send = async () => {
      const grant = await f.request(65536, new AbortController().signal);
      expect(grant.commit()).toBe(true);
      f.sent(65536);
    };
    await send();
    await send();
    vi.advanceTimersByTime(160);
    f.credit(131072);
    expect(e.snapshot().rate).toBeGreaterThan(0);
    await send();
    vi.advanceTimersByTime(1300);
    f.credit(65536);
    expect(e.snapshot()).toMatchObject({ rate: 0, sampleAgeMs: null, deliveredBytes: 196608, inFlight: 0 });
    e.close();
  });
  it("bounds a high-rate credit gap without increasing credit or delaying a lone producer", () => {
    for (const [peers, threshold] of [
      [2, 32768],
      [1, 32768],
      [2, 131072],
    ] as const) {
      const r = new EgressRate();
      const a = {};
      const guarded = peers === 2 && threshold === 32768;
      r.referenceRtt(80);
      r.sent(0, 131072);
      r.credit(a, peers, 113, 131072, 113, 32768, undefined, true, 0, threshold);
      r.credit(a, peers, 140, 65536, 97, 32768, undefined, true, 0, threshold);
      for (const t of [140, 152, 164]) r.sent(t, 32768);
      const next = r.due(175, 0);
      if (!guarded) {
        expect(next).toBeLessThan(185);
        continue;
      }
      expect(next).toBe(315);
      expect(r.due(314, 0)).toBe(next);
      expect(r.due(315, 0)).toBeLessThanOrEqual(315);
      expect(r.due(320, 0)).toBeLessThanOrEqual(320);
      // A timely sample removes the soft pause even before its deadline.
      r.credit(a, peers, 355, 65536, 97, 32768, undefined, true, 0, threshold);
      r.sent(355, 98304);
      expect(r.due(365, 0)).toBeGreaterThan(500);
      r.credit(a, peers, 375, 65536, 97, 32768, undefined, true, 0, threshold);
      expect(r.due(375, 0)).toBeLessThan(400);
      r.reset(376);
      expect(r.due(376, threshold)).toBe(0);
    }
  });
  it("keeps the pacing deadline when a single delayed credit covers only part of the gap", () => {
    const r = new EgressRate();
    const a = {},
      b = {};
    const ack = (device: object, t: number, age: number) =>
      r.credit(device, 3, t, 32768, age, 32768, undefined, true, 0, 32768);
    r.sent(0, 131072);
    r.credit(a, 3, 113, 131072, 113, 32768, undefined, true, 0, 32768);
    ack(a, 140, 95);
    r.sent(140, 131072);
    ack(b, 250, 180);
    expect(r.due(251, 0)).toBe(425);
    ack(a, 271, 97);
    expect(r.due(272, 0)).toBeLessThanOrEqual(272);
  });
  it("remembers delivered capacity across a deep cut and bounds the recovery probe", () => {
    const r = new EgressRate();
    const a = {},
      b = {};
    r.referenceRtt(80);
    r.sent(0, 131072);
    let t = 113;
    r.credit(a, 2, t, 131072, t, 32768, undefined, true);
    const window = (bytes: number, age: number, busy = true) => {
      for (const key of [a, b]) {
        t += 100;
        r.credit(key, 2, t, bytes / 2, age, 32768, undefined, busy);
      }
      return r.rate;
    };
    window(600000, 90);
    window(600000, 90);
    // Two independent peers report a large queue and delivery has fallen.
    window(100000, 290);
    expect(r.phase).toBe("drain");
    expect(r.rate).toBeLessThan(600);
    for (let i = 0; i < 6; i++) window(100000, 500);
    const reduced = r.rate;
    window(100000, 90);
    expect(r.rate).toBeLessThan(reduced * 1.1);
    const first = r.rate;
    window(100000, 90);
    expect(r.rate).toBeGreaterThan(first * 1.5);
    expect(r.rate).toBeLessThanOrEqual(first * 2);
    // The preceding low samples must not become a permanent ceiling.
    for (let i = 0; i < 5 && r.rate < 2500; i++) window(Math.ceil(r.rate * 200), 90);
    expect(r.rate).toBeGreaterThan(2500);
    expect(r.rate).toBeLessThanOrEqual(3000);
    r.due(t + 1201, 32768);
    expect(r.phase).toBe("startup");
    expect(r.rate).toBe(0);
  });
  it.each(["fresh", "late", "compressed", "idle"])(
    "rechecks the old peak against sustained current feedback after eight seconds (%s)",
    (kind) => {
      const r = new EgressRate();
      const a = {},
        b = {};
      const signal = (key: object, bytes: number, age: number, step = 100, busy = true) => {
        t += step;
        r.credit(key, 2, t, bytes, age, 32768, undefined, busy);
      };
      let t = 113;
      r.referenceRtt(80);
      r.sent(0, 131072);
      r.credit(a, 2, t, 131072, t, 32768, undefined, true);
      for (let i = 0; i < 2; i++) {
        signal(a, 300000, 90);
        signal(b, 300000, 90);
      }
      signal(a, 50000, 290);
      signal(b, 50000, 290);
      expect(r.phase).toBe("drain");
      // Ordinary, delayed credits keep the estimate alive but have no
      // evidence of the old path speed. Never grant a large probe here.
      for (let i = 0; i < 43; i++) {
        const age = 80 + 32768 / r.rate + 22;
        const before = r.rate;
        signal(a, 50000, age);
        signal(b, 50000, age);
        expect(r.rate).toBeLessThanOrEqual(before * 1.1);
      }
      signal(a, 50000, 160);
      signal(b, 50000, 160);
      const before = r.rate;
      if (kind === "compressed") {
        signal(a, 50000, 90, 200);
        signal(b, 50000, 90, 0);
      } else {
        signal(a, 50000, kind === "late" ? 160 : 90, 100, kind !== "idle");
        signal(b, 50000, 90);
      }
      if (kind === "fresh") expect(r.rate).toBeCloseTo(before * 2);
      else expect(r.rate).toBeLessThanOrEqual(before * 1.1);
    },
  );
  it("uses a common sample interval, expires stale delivery and ignores one delayed receiver", () => {
    const rate = new EgressRate(),
      a = {},
      b = {};
    rate.referenceRtt(220);
    rate.sent(0, 65536);
    rate.sent(1, 65536);
    rate.credit(a, 2, 350, 65536, 350, 32768, 0, true);
    rate.credit(b, 2, 351, 65536, 350, 32768, 0, true);
    expect(rate.rate).toBeGreaterThan(750);
    expect(rate.rate).toBeLessThan(1100);
    for (let i = 1; i <= 5; i++) {
      rate.credit(a, 2, 351 + i * 100, 48000, 1400, 32768, 0, true);
      rate.credit(b, 2, 351 + i * 100, 48000, 254, 32768, 0, true);
    }
    expect(rate.phase).not.toBe("drain");
    rate.due(2500, 32768);
    expect(rate.phase).toBe("startup");
    expect(rate.rate).toBe(0);
  });
});
