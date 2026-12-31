import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  alignedShare,
  DeliveryRate,
  DuplexPacer,
  decodeCredit,
  encodeCredit,
  SMALL_CREDIT_BYTES,
} from "./delivery-rate.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("delivery rate on simultaneous Relay transfers", () => {
  it("preserves the original four bytes and accepts a bounded rate only if negotiated", () => {
    const plain = encodeCredit(131072);
    const extended = encodeCredit(131072, 1234);
    expect([...plain]).toEqual([0, 2, 0, 0]);
    expect(extended.slice(0, 4)).toEqual(plain);
    expect(decodeCredit(plain, false)?.bytes).toBe(131072);
    expect(decodeCredit(plain, true)?.rate).toBeUndefined();
    expect(decodeCredit(extended, false)).toBeUndefined();
    expect(decodeCredit(extended, true)).toEqual({ bytes: 131072, rate: 1234 });
    expect(decodeCredit(encodeCredit(1, 0), true)).toEqual({ bytes: 1, rate: 0 });
    const offset = new Uint8Array(20);
    offset.set(extended, 5);
    expect(decodeCredit(offset.subarray(5, 13), true)?.rate).toBe(1234);
    for (const length of [0, 1, 3, 5, 6, 7, 9, 12]) expect(decodeCredit(new Uint8Array(length), true)).toBeUndefined();
    expect(decodeCredit(encodeCredit(128, 65537), true)).toBeUndefined();
  });
  it("samples received bytes across streams, filters one burst and expires after idle", () => {
    const rate = new DeliveryRate();
    const batch = 192 * 1024;
    rate.record(4096);
    vi.advanceTimersByTime(192);
    rate.record(batch / 4);
    expect(rate.rate).toBe(0);
    rate.record((batch * 3) / 4);
    expect(rate.rate).toBe(1024);
    rate.record(batch);
    expect(rate.rate).toBe(1024);
    for (let n = 0; n < 7; n++) {
      vi.advanceTimersByTime(384);
      rate.record(batch);
    }
    expect(rate.rate).toBe(512);
    vi.advanceTimersByTime(1001);
    expect(rate.rate).toBe(0);
    rate.record(4096);
    expect(rate.rate).toBe(0);
    rate.record(batch);
    expect(rate.rate).toBe(65536);
  });
  it("bounds compressed early hints using consumed bytes and loses their history on idle", () => {
    const pacing = new DuplexPacer(new DeliveryRate(true));
    const grant = 32 * 1024;
    // One RTT carrying a compressed 64 MiB/s estimate must not request a
    // full multi-megabyte flight before measuring a complete interval.
    expect(pacing.feedback(65536, undefined, 120, 0, grant)).toBeLessThan(1024 * 1024);
    vi.advanceTimersByTime(200);
    const bounded = pacing.feedback(65536, undefined, 120, 0, grant);
    expect(bounded).toBeLessThan(1024 * 1024);
    expect(pacing.feedback(65536, { at: 0, bytes: grant }, 120, 0, grant)).toBe(192 * 1024);
    vi.advanceTimersByTime(1200);
    expect(pacing.active).toBe(false);
    const fresh = new DuplexPacer(new DeliveryRate(true));
    expect(pacing.feedback(1024, undefined, 120, 0, grant)).toBe(fresh.feedback(1024, undefined, 120, 0, grant));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains a late full record as a local warning until the adjacent credit, without changing the advertised rate", () => {
    const size = SMALL_CREDIT_BYTES;
    for (const delayed of [false, true]) {
      const incoming = new DeliveryRate(true);
      const paced = new DuplexPacer(incoming);
      incoming.record(size);
      paced.feedback(4096, undefined, 120, 4096, size);
      vi.advanceTimersByTime(192);
      incoming.record(24 * size);
      paced.feedback(4096, undefined, 120, 4096, 24 * size);
      vi.advanceTimersByTime(36);
      incoming.record(size);
      expect(incoming.delayedArrival).toBe(true);
      expect(incoming.rate).toBe(4096);
      expect(incoming.recent).toBe(4096);
      const now = performance.now();
      paced.feedback(4096, { at: now - (delayed ? 156 : 128), bytes: size }, 120, 4096, size);
      expect(paced.earliest).toBe(delayed ? now + 120 : 0);
      vi.advanceTimersByTime(9);
      expect(incoming.delayedArrival).toBe(false);
      vi.advanceTimersByTime(111);
      expect(paced.earliest).toBeLessThanOrEqual(performance.now());
      incoming.withdraw();
      expect(incoming.delayedArrival).toBe(false);
    }
  });
  it("releases a confirmed pause only on a timely full grant and keeps the next file slot paced", async () => {
    const incoming = new DeliveryRate(true);
    const paced = new DuplexPacer(incoming);
    const size = SMALL_CREDIT_BYTES;
    incoming.record(size);
    paced.feedback(4096, undefined, 120, 4096, size);
    vi.advanceTimersByTime(192);
    incoming.record(24 * size);
    paced.feedback(4096, undefined, 120, 4096, 24 * size);
    vi.advanceTimersByTime(36);
    incoming.record(size);
    const now = performance.now();
    paced.feedback(4096, { at: now - 156, bytes: size }, 120, 4096, size);
    expect(paced.earliest).toBe(now + 120);
    const sent = vi.fn();
    const signal = new AbortController().signal;
    const first = paced.wait(size, signal)?.then(sent);
    const second = paced.wait(size, signal)?.then(sent);
    const mark = { at: now - 133, bytes: size };
    paced.feedback(4096, undefined, 120, 4096, size);
    paced.feedback(4096, mark, 120, 4096, size - 1);
    paced.feedback(4096, { ...mark, bytes: size - 1 }, 120, 4096, size);
    paced.feedback(4096, { ...mark, at: now - 143 }, 120, 4096, size);
    expect(paced.earliest).toBe(now + 120);
    expect(vi.getTimerCount()).toBe(1);
    paced.feedback(4096, mark, 120, 4096, size);
    await Promise.resolve();
    expect(sent).toHaveBeenCalledOnce();
    expect(paced.earliest).toBeGreaterThan(now);
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all([first, second]);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("disregards joint silence for at most one RTT after a late local wake without granting a burst", () => {
    const incoming = new DeliveryRate(true);
    const paced = new DuplexPacer(incoming);
    const size = SMALL_CREDIT_BYTES;
    incoming.record(size);
    paced.feedback(4096, undefined, 120, 4096, size);
    vi.advanceTimersByTime(192);
    incoming.record(24 * size);
    paced.feedback(4096, undefined, 120, 4096, 24 * size);
    vi.advanceTimersByTime(36);
    const resumed = performance.now();
    expect(paced.earliest).toBeGreaterThan(resumed);
    incoming.wakes?.fired(resumed - 11);
    expect(paced.earliest).toBeGreaterThan(resumed);
    incoming.wakes?.fired(resumed - 35);
    expect(paced.earliest).toBeLessThanOrEqual(resumed);
    incoming.record(size);
    paced.feedback(4096, { at: resumed - 156, bytes: size }, 120, 4096, size);
    expect(paced.earliest).toBeLessThanOrEqual(resumed);
    paced.commit(size);
    expect(paced.earliest).toBeGreaterThan(resumed);
    expect(paced.earliest).toBeLessThanOrEqual(resumed + 8);
    vi.advanceTimersByTime(120);
    expect(incoming.wakes?.recent(120)).toBe(false);
    paced.feedback(4096, { at: resumed - 140, bytes: size }, 120, 4096, size);
    expect(paced.earliest).toBeGreaterThan(performance.now());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("temporarily limits dispatch on joint silence without changing negotiated rate hints", () => {
    const incoming = new DeliveryRate(true);
    const ordinary = new DeliveryRate();
    const paced = new DuplexPacer(incoming);
    incoming.record(1);
    ordinary.record(1);
    vi.advanceTimersByTime(64);
    incoming.record(192 * 1024);
    ordinary.record(192 * 1024);
    expect(ordinary.recent).toBe(0);
    expect(incoming.recent).toBe(3072);
    paced.feedback(3072, undefined, 120, incoming.rate, 32768);
    vi.advanceTimersByTime(192);
    incoming.record(576 * 1024);
    ordinary.record(576 * 1024);
    paced.feedback(3072, undefined, 120, incoming.rate, 576 * 1024);
    vi.advanceTimersByTime(100);
    expect(incoming.rate).toBe(ordinary.rate);
    expect(incoming.recent).toBeLessThan(512);
    paced.commit(32768);
    expect(paced.earliest - performance.now()).toBeGreaterThan(75);
    vi.advanceTimersByTime(260);
    paced.commit(32768);
    expect(paced.earliest - performance.now()).toBeLessThan(12);
    vi.advanceTimersByTime(1001);
    expect(incoming.recent).toBe(0);
    expect(incoming.rate).toBe(0);
  });

  it.each([3, 8, 32])("rounds a flight only once across %i small-grant streams", (streams) => {
    const budget = (4 * streams + 2) * SMALL_CREDIT_BYTES - 5;
    const totals = Array<number>(streams).fill(0);
    for (let turn = 0; turn < streams; turn++) {
      const shares = totals.map((_, i) => alignedShare(budget, streams, (turn + i) % streams));
      const assigned = shares.reduce((a, b) => a + b, 0);
      expect(assigned).toBeGreaterThanOrEqual(budget);
      expect(assigned - budget).toBeLessThan(SMALL_CREDIT_BYTES);
      shares.forEach((bytes, i) => {
        expect(bytes % SMALL_CREDIT_BYTES).toBe(0);
        totals[i] = (totals[i] ?? 0) + bytes;
      });
    }
    expect(new Set(totals).size).toBe(1);
  });

  it.each([2, 3, 8, 32])("shares a duplex download window in whole reads across %i streams", (streams) => {
    const read = 64 * 1024;
    // The extra credit pair can fund one whole read. Dividing it between
    // two streams leaves both blocked before they can take a read permit.
    const budget = (2 * streams + 1) * read - 1;
    const totals = Array<number>(streams).fill(0);
    for (let turn = 0; turn < streams; turn++) {
      const shares = totals.map((_, i) => alignedShare(budget, streams, (turn + i) % streams, read));
      expect(shares.filter((size) => size === 3 * read)).toHaveLength(1);
      expect(shares.every((size) => size === 2 * read || size === 3 * read)).toBe(true);
      expect(shares.reduce((a, b) => a + b, 0)).toBe(budget + 1);
      shares.forEach((size, i) => {
        totals[i] = (totals[i] ?? 0) + size;
      });
    }
    expect(new Set(totals).size).toBe(1);
    // Preserve the per-stream floor when the group cannot fit two reads each.
    const short = 3 * SMALL_CREDIT_BYTES * streams;
    for (let i = 0; i < streams; i++) {
      expect(alignedShare(short, streams, i, read)).toBe(3 * SMALL_CREDIT_BYTES);
      expect(alignedShare(budget, streams, i)).toBe((4 + Number(i < 2)) * SMALL_CREDIT_BYTES);
    }
  });

  it("defers a pending bulk slot on joint silence and retains one cancellable wake", async () => {
    const incoming = new DeliveryRate(true);
    const pacing = new DuplexPacer(incoming);
    const sample = 32768;
    const controller = new AbortController();
    incoming.record(sample);
    pacing.feedback(4096, undefined, 120, 4096, sample);
    vi.advanceTimersByTime(192);
    incoming.record(24 * sample);
    pacing.feedback(4096, undefined, 120, 4096, 24 * sample);
    vi.advanceTimersByTime(18);
    expect(pacing.earliest).toBeGreaterThan(performance.now());
    const first = pacing.wait(sample, controller.signal);
    const second = pacing.wait(sample, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await Promise.all([first, second].map((pending) => expect(pending).rejects.toMatchObject({ name: "AbortError" })));
    expect(vi.getTimerCount()).toBe(0);
    // An arrival on the other direction alone ends the speculative pause.
    incoming.record(sample);
    expect(pacing.earliest).toBeLessThanOrEqual(performance.now());
    vi.advanceTimersByTime(90);
    pacing.feedback(4096, { at: performance.now() - 240, bytes: sample }, 120, 4096, sample);
    expect(pacing.earliest).toBeGreaterThan(performance.now());
    expect(pacing.earliest).toBeLessThanOrEqual(performance.now() + 120);
    pacing.withdraw();
    expect(pacing.earliest).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drains at the last rate when only ordinary credits remain and expires without new hints", async () => {
    const incoming = new DeliveryRate(true);
    const pacer = new DuplexPacer(incoming);
    const signal = new AbortController().signal;
    const size = SMALL_CREDIT_BYTES;
    incoming.record(size);
    pacer.feedback(4096, undefined, 120, 4096, size);
    vi.advanceTimersByTime(192);
    incoming.record(24 * size);
    pacer.feedback(4096, undefined, 120, 4096, 24 * size);
    vi.advanceTimersByTime(32);
    const sent = vi.fn();
    const pending = pacer.wait(size, signal)?.then(sent);
    expect(sent).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    pacer.finishOverlap();
    await pending;
    expect(sent).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(72);
    pacer.commit(size);
    expect(pacer.earliest - performance.now()).toBeLessThanOrEqual(8);
    pacer.finishOverlap();
    vi.advanceTimersByTime(1096);
    expect(pacer.active).toBe(false);
  });

  it("immediately releases a speculative pause when timely grants resume", async () => {
    const reverse = new DeliveryRate(true);
    const paced = new DuplexPacer(reverse);
    const size = SMALL_CREDIT_BYTES;
    const signal = new AbortController().signal;
    reverse.record(size);
    paced.feedback(4096, undefined, 120, 4096, size);
    vi.advanceTimersByTime(192);
    reverse.record(24 * size);
    paced.feedback(4096, undefined, 120, 4096, 24 * size);
    vi.advanceTimersByTime(18);
    const sent = vi.fn();
    void paced.wait(size, signal)?.then(sent);
    expect(vi.getTimerCount()).toBe(1);
    reverse.record(size);
    paced.feedback(4096, { at: performance.now() - 126, bytes: size }, 120, 4096, size);
    await Promise.resolve();
    expect(sent).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("never resumes the old peak on a timeout while both credits and reverse delivery are impaired", () => {
    const incoming = new DeliveryRate(true);
    const paced = new DuplexPacer(incoming);
    const size = SMALL_CREDIT_BYTES;
    incoming.record(size);
    paced.feedback(4096, undefined, 120, 4096, size);
    vi.advanceTimersByTime(192);
    incoming.record(24 * size);
    paced.feedback(4096, undefined, 120, 4096, 24 * size);
    vi.advanceTimersByTime(100);
    paced.commit(size);
    // Only reverse records arrive. Their rate stays far below the old
    // estimate for more than two round trips.
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(66);
      incoming.record(size);
    }
    paced.commit(size);
    expect(paced.earliest - performance.now()).toBeGreaterThan(150);
    vi.advanceTimersByTime(704);
    expect(paced.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves natural gaps on a short flight and compressed hints alone", () => {
    for (const reported of [1024, 65536]) {
      const incoming = new DeliveryRate(true);
      const pacing = new DuplexPacer(incoming);
      incoming.record(32768);
      pacing.feedback(reported, undefined, 80, reported, 32768);
      vi.advanceTimersByTime(192);
      incoming.record(192 * 1024);
      pacing.feedback(reported, undefined, 80, reported, 192 * 1024);
      vi.advanceTimersByTime(90);
      expect(pacing.earliest).toBe(0);
      pacing.feedback(reported, { at: performance.now() - 190, bytes: 32768 }, 80, reported, 32768);
      expect(pacing.earliest).toBe(0);
    }
  });

  it("charges overlapping uploads in FIFO order at dispatch and cancels the last wake", async () => {
    const pacer = new DuplexPacer(new DeliveryRate(true));
    const signal = new AbortController().signal;
    const stop = new AbortController();
    const sent: number[] = [];
    const size = 32768;
    pacer.feedback(1024, undefined, 120);
    expect(pacer.wait(size, signal)).toBeUndefined();
    const head = pacer.wait(size, signal)?.then(() => sent.push(1));
    const cancelled = pacer.wait(size, stop.signal);
    const last = pacer.wait(size, signal)?.then(() => sent.push(3));
    expect(vi.getTimerCount()).toBe(1);
    stop.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(10);
    pacer.feedback(256, undefined, 120);
    await vi.advanceTimersByTimeAsync(22);
    await head;
    expect(sent).toEqual([1]);
    await vi.advanceTimersByTimeAsync(124);
    expect(sent).toEqual([1]);
    await vi.advanceTimersByTimeAsync(4);
    await last;
    expect(sent).toEqual([1, 3]);
    const only = new AbortController();
    const pending = pacer.wait(size, only.signal);
    only.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("withdraws an upload schedule and releases each pending producer once", async () => {
    const pacer = new DuplexPacer(new DeliveryRate(true));
    const signal = new AbortController().signal;
    const sent = vi.fn();
    pacer.feedback(512, undefined, 140);
    expect(pacer.wait(32768, signal)).toBeUndefined();
    const waiting = Array.from({ length: 3 }, () => pacer.wait(32768, signal)?.then(sent));
    expect(vi.getTimerCount()).toBe(1);
    pacer.withdraw();
    pacer.withdraw();
    await Promise.all(waiting);
    expect(sent).toHaveBeenCalledTimes(3);
    expect(pacer.active).toBe(false);
    expect(pacer.earliest).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("probes only after two clear delivery windows and drops the allowance on late feedback", () => {
    const pacer = new DuplexPacer(new DeliveryRate(true));
    const rate = 3200,
      rtt = 120,
      grant = 32768;
    pacer.feedback(rate, undefined, rtt, rate);
    const feedback = (age: number) => {
      vi.advanceTimersByTime(250);
      return pacer.feedback(rate, { at: performance.now() - age, bytes: grant }, rtt, rate, rate * 250);
    };
    const initial = feedback(134);
    const probe = feedback(134);
    expect(probe).toBeGreaterThan(initial);
    expect(feedback(240)).toBeLessThan(initial);
    expect(feedback(134)).toBe(initial);
    expect(feedback(134)).toBe(probe);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, SMALL_CREDIT_BYTES, 2 * SMALL_CREDIT_BYTES] as const)(
    "adds room for a split source read only after two timely duplex windows (%s)",
    (readBytes) => {
      const pacer = new DuplexPacer(new DeliveryRate(true), readBytes);
      const rate = 3200,
        rtt = 120,
        size = SMALL_CREDIT_BYTES;
      const extra = readBytes === 2 * size ? size : 0;
      const flight = rate * rtt;
      pacer.feedback(rate, undefined, rtt, rate);
      const feedback = (age: number, bytes = size, credit = rate * 250) => {
        vi.advanceTimersByTime(250);
        return pacer.feedback(rate, { at: performance.now() - age, bytes }, rtt, rate, credit);
      };
      expect(feedback(132)).toBe(flight);
      expect(feedback(132)).toBe(flight + size / 2 + extra);
      expect(feedback(240)).toBe(192 * 1024);
      expect(feedback(132)).toBe(flight);
      expect(feedback(132)).toBe(flight + size / 2 + extra);
      expect(feedback(149)).toBe(flight);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["small-mark", "partial-credit", "missing", "expired", "late"] as const)(
    "does not add read headroom for a %s grant between rate updates",
    (kind) => {
      const rate = 3200,
        rtt = 120,
        size = SMALL_CREDIT_BYTES;
      function measure(readBytes?: number) {
        const p = new DuplexPacer(new DeliveryRate(true), readBytes);
        p.feedback(rate, undefined, rtt, rate);
        for (let i = 0; i < 2; i++) {
          vi.advanceTimersByTime(250);
          p.feedback(rate, { at: performance.now() - 132, bytes: size }, rtt, rate, rate * 250);
        }
        vi.advanceTimersByTime(kind === "expired" ? 1200 : 10);
        const mark =
          kind === "missing"
            ? undefined
            : {
                at: performance.now() - (kind === "late" ? 149 : 132),
                bytes: kind === "small-mark" ? size - 1 : size,
              };
        return p.feedback(rate, mark, rtt, rate, kind === "partial-credit" ? size - 1 : size);
      }
      expect(measure(2 * size)).toBe(measure());
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds the extra read allowance to the remaining grant and queue target", () => {
    const rate = 1600,
      rtt = 200,
      size = SMALL_CREDIT_BYTES;
    const pace = new DuplexPacer(new DeliveryRate(true), 2 * size);
    pace.feedback(rate, undefined, rtt, rate);
    const ack = () => {
      vi.advanceTimersByTime(400);
      return pace.feedback(rate, { at: performance.now() - 222, bytes: size }, rtt, rate, rate * 400);
    };
    expect(ack()).toBe(rate * rtt);
    expect(ack()).toBe(rate * rtt + size / 2 + 18 * rate);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps extra slack on short flights until the returned grants confirm a large flight", () => {
    const pace = new DuplexPacer(new DeliveryRate(true));
    const rtt = 120;
    const rate = 3200;
    const size = SMALL_CREDIT_BYTES;
    const flight = rate * rtt;
    pace.feedback(rate, undefined, rtt, rate);
    const feedback = (grants: number) => {
      vi.advanceTimersByTime(250);
      return pace.feedback(rate, { at: performance.now() - 132, bytes: size }, rtt, rate, grants * size);
    };
    // High hints in both directions do not establish sustained delivery.
    expect(feedback(6)).toBe(flight + size / 2);
    expect(feedback(6)).toBe(flight + size);
    expect(feedback(22)).toBe(flight + size / 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the flight despite compressed credits and never retains a slow schedule after expiry", async () => {
    const pacing = new DuplexPacer();
    expect(pacing.active).toBe(false);
    expect(pacing.feedback(0, undefined, Infinity)).toBe(512 * 1024);
    for (let n = 0; n < 20; n++) {
      expect(pacing.feedback(1000, undefined, 90)).toBeLessThanOrEqual(400 * 1024);
    }
    const signal = new AbortController().signal;
    expect(pacing.wait(48000, signal)).toBeUndefined();
    const done = vi.fn();
    const pending = pacing.wait(48000, signal)?.then(done);
    await vi.advanceTimersByTimeAsync(46);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3);
    await pending;
    expect(done).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1200);
    expect(pacing.active).toBe(false);
    expect(pacing.feedback(0, undefined, Infinity)).toBe(512 * 1024);
    expect(pacing.wait(48000, signal)).toBeUndefined();
    // A short RTT no longer needs the maximum flight at this rate.
    expect(pacing.feedback(65536, undefined, 10)).toBe(65536 * (10 + 28) + 96 * 1024);
    expect(pacing.feedback(65536, undefined, 100)).toBe(4 * 1024 * 1024);
    expect(pacing.wait(48000, signal)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps the established rate across one stall but reacts to a sustained step down", () => {
    const meter = new DeliveryRate();
    meter.record(1024);
    const sample = (ms: number) => {
      vi.advanceTimersByTime(ms);
      meter.record(192 * 1024);
      return meter.rate;
    };
    for (let i = 0; i < 6; i++) expect(sample(48)).toBe(4096);
    expect(sample(384)).toBe(4096);
    expect(sample(48)).toBe(4096);
    expect(sample(384)).toBe(4096);
    expect(sample(384)).toBe(512);
    expect(sample(48)).toBe(512);
    expect(sample(48)).toBe(4096);
  });

  it("uses the idle RTT and allows extra time only for an independently slow return path", () => {
    const pacer = new DuplexPacer();
    const short = pacer.feedback(3750, undefined, 80, 3750);
    const long = pacer.feedback(3750, undefined, 150, 3750);
    const unknown = pacer.feedback(3750, undefined, Infinity, 3750);
    expect(short).toBeLessThan(long);
    expect(long).toBeLessThan(unknown);
    // Both directions falling at once must not inflate the budget.
    expect(pacer.feedback(3750, undefined, 80, 500)).toBe(short);
    const asymmetric = new DuplexPacer().feedback(3750, undefined, 80, 500);
    expect(asymmetric).toBeGreaterThan(short);
    expect(asymmetric).toBeLessThanOrEqual(unknown);
    vi.advanceTimersByTime(1201);
    expect(pacer.feedback(3750, undefined, 80, 500)).toBe(asymmetric);
  });

  it("drains an old flight even before updated rate reports reach the sender", () => {
    const pacer = new DuplexPacer();
    const normal = pacer.feedback(4000, undefined, 120);
    vi.advanceTimersByTime(500);
    const delayed = pacer.feedback(4000, { at: 0, bytes: 48000 }, 120);
    expect(delayed).toBeLessThan(normal);
    expect(delayed).toBe(480000);
    expect(pacer.feedback(4000, { at: 360, bytes: 48000 }, 120)).toBe(normal);
    expect(pacer.feedback(1, { at: 0, bytes: 32768 }, 120)).toBe(128 * 1024);
  });

  it("probes the previous capacity after a queue drains, then forgets it on idle", async () => {
    const paced = new DuplexPacer();
    const signal = new AbortController().signal;
    paced.feedback(4000, undefined, 120);
    vi.advanceTimersByTime(300);
    paced.feedback(1000, { at: 0, bytes: 48000 }, 120);
    vi.advanceTimersByTime(300);
    const recovering = paced.feedback(1000, { at: 460, bytes: 48000 }, 120);
    expect(recovering).toBeGreaterThan(288 * 1024);
    expect(paced.wait(48000, signal)).toBeUndefined();
    const sent = vi.fn();
    void paced.wait(48000, signal)?.then(sent);
    await vi.advanceTimersByTimeAsync(20);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4);
    expect(sent).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1200);
    expect(paced.feedback(1000, undefined, 120)).toBe(288 * 1024);
    expect(paced.wait(48000, signal)).toBeUndefined();
    void paced.wait(48000, signal)?.then(sent);
    await vi.advanceTimersByTimeAsync(30);
    expect(sent).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("does not multiply a recovered delivery rate by a stale probe gain", async () => {
    const paced = new DuplexPacer();
    const steady = paced.feedback(4000, undefined, 120);
    vi.advanceTimersByTime(300);
    paced.feedback(1000, { at: 0, bytes: 48000 }, 120);
    vi.advanceTimersByTime(300);
    const probing = paced.feedback(1000, { at: 460, bytes: 48000 }, 120);
    expect(probing).toBeGreaterThan(288 * 1024);
    // A new sample arrives inside the recovery interval. The old peak
    // is the endpoint of the probe, not the base for another multiplier.
    expect(paced.feedback(4000, undefined, 120)).toBe(steady);
    const signal = new AbortController().signal;
    const sent = vi.fn();
    expect(paced.wait(48000, signal)).toBeUndefined();
    void paced.wait(48000, signal)?.then(sent);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3);
    expect(sent).toHaveBeenCalledOnce();
  });

  it("does not repeatedly reduce capacity when delivery follows the scheduled drain", () => {
    const paced = new DuplexPacer();
    const first = paced.feedback(4000, undefined, 120);
    let target = first;
    for (let n = 0; n < 6; n++) {
      const at = performance.now();
      vi.advanceTimersByTime(250);
      target = paced.feedback(4000 * 0.94 ** Math.min(n, 1), { at, bytes: 48000 }, 120);
    }
    expect(target).toBe(first);
    expect(paced.feedback(2000, undefined, 120)).toBeLessThan(target);
  });

  it("cancels a waiting file independently and bounds a near-zero delivery estimate", async () => {
    const pacing = new DuplexPacer();
    const stop = new AbortController();
    const signal = new AbortController().signal;
    expect(pacing.feedback(1, undefined, 100)).toBe(288 * 1024);
    expect(pacing.wait(58000, signal)).toBeUndefined();
    const cancelled = pacing.wait(58000, stop.signal);
    const completed = vi.fn();
    const sibling = pacing.wait(58000, signal)?.then(completed);
    stop.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(250);
    await sibling;
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
