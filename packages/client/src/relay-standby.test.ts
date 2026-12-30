import type { HostRoute } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayStandby } from "./relay-standby.ts";

type Relay = Extract<HostRoute, { kind: "relay" }>;
function fixture(openingAge?: number) {
  const route = (region: string): Relay => ({
    kind: "relay",
    origin: `wss://${region}.example.invalid`,
    hostPublicKey: "k".repeat(43),
    accessToken: "t".repeat(43),
  });
  const primary = { route: route("primary"), instanceId: "i" };
  const secondary = route("secondary");
  const foreground = new AbortController();
  let warm = new AbortController();
  const suspend = vi.fn(() => true);
  const verify = vi.fn(async (_route: Relay, _signal: AbortSignal): Promise<string | undefined> => "i");
  const promote = vi.fn();
  const rejected = vi.fn();
  let eligible = true;
  let expiry = Date.now() + 120000;
  const standby = new RelayStandby({
    current: () => primary,
    allowed: () => eligible,
    expires: () => expiry,
    select: () => secondary,
    session: (r) => ({
      lifetime: () => (r === primary.route ? foreground.signal : warm.signal),
      suspend,
    }),
    verify,
    openingProof: () =>
      openingAge === undefined ? undefined : { at: Date.now() - openingAge, instanceId: "i", lifetime: warm.signal },
    promote,
    rejected,
  });
  return {
    standby,
    verify,
    promote,
    rejected,
    suspend,
    secondary,
    replace: () => {
      warm = new AbortController();
    },
    lose: () => warm.abort(),
    fail: () => foreground.abort(),
    allow(value: boolean) {
      eligible = value;
      standby.update();
    },
    expire() {
      expiry = Date.now();
      standby.update();
    },
  };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
});
describe("authenticated WSS standby", () => {
  it("uses the original opening proof deadline and renews only on a verified alternate read", async () => {
    const f = fixture(5500);
    f.standby.business();
    f.standby.setEnabled(true);
    expect(f.standby.ready()).toBe(true);
    await vi.advanceTimersByTimeAsync(18499);
    expect(f.verify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.verify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15000);
    f.standby.business();
    f.standby.verifiedRead(f.secondary);
    await vi.advanceTimersByTimeAsync(23999);
    expect(f.verify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.verify).toHaveBeenCalledTimes(2);
    f.standby.reset();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([-1, 24000, 30000])("checks stale and future proofs again at age %i", async (age) => {
    const f = fixture(age);
    f.standby.business();
    f.standby.setEnabled(true);
    expect(f.standby.ready()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.verify).toHaveBeenCalledOnce();
    f.standby.reset();
  });
  it("keeps the cold path passive, coalesces refreshes and releases idle sessions", async () => {
    const f = fixture();
    f.standby.setEnabled(true);
    expect(f.verify).not.toHaveBeenCalled();
    f.standby.business();
    f.standby.update();
    await vi.advanceTimersByTimeAsync(23999);
    expect(f.verify).toHaveBeenCalledTimes(1);
    expect(f.standby.readRoute()).toBe(f.secondary);
    await vi.advanceTimersByTimeAsync(36001);
    expect(f.verify).toHaveBeenCalledTimes(3);
    expect(f.standby.status()).toMatchObject({ hot: false, hotMs: 60000, eligibleMs: 60000 });
    expect(f.suspend).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("counts renewed activity past the old idle limit without extending a proof", async () => {
    const f = fixture();
    f.standby.business();
    f.standby.setEnabled(true);
    await vi.advanceTimersByTimeAsync(55_000);
    // The proof at 48s is valid until 78s. Fresh business keeps us
    // eligible beyond 60s without extending that proof or probing again.
    expect(f.verify).toHaveBeenCalledTimes(3);
    f.standby.business();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.standby.status()).toMatchObject({ hot: true, eligibleMs: 70_000, hotMs: 70_000 });
    expect(f.verify).toHaveBeenCalledTimes(3);
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 12_000);
    try {
      vi.setSystemTime(Date.now() + 12_000);
      expect(f.standby.status()).toMatchObject({ hot: false, eligibleMs: 82_000, hotMs: 78_000 });
    } finally {
      clock.mockRestore();
      f.standby.reset();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("promotes only the preverified live generation on a hard disconnect", async () => {
    for (const invalidate of ["none", "replaced", "grant", "lost", "hidden", "disabled", "rolled-back"]) {
      const f = fixture();
      f.standby.business();
      f.standby.setEnabled(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(f.standby.ready()).toBe(true);
      if (invalidate === "replaced") f.replace();
      if (invalidate === "grant") f.expire();
      if (invalidate === "lost") f.lose();
      if (invalidate === "hidden") f.allow(false);
      if (invalidate === "disabled") f.standby.setEnabled(false);
      if (invalidate === "rolled-back") vi.setSystemTime(Date.now() - 5000);
      f.fail();
      expect(f.standby.takeover()).toBe(false);
      expect(f.promote).toHaveBeenCalledTimes(invalidate === "none" ? 1 : 0);
      expect(f.standby.readRoute()).toBeUndefined();
      f.standby.reset();
      expect(vi.getTimerCount()).toBe(0);
    }
  });
  it("retires a stale in-flight proof without submitting a late success", async () => {
    const f = fixture();
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((accept) => {
      resolve = accept;
    });
    f.verify.mockReturnValueOnce(promise);
    f.standby.setEnabled(true);
    f.standby.business();
    f.allow(false);
    resolve("i");
    await vi.advanceTimersByTimeAsync(10);
    expect(f.standby.status()).toMatchObject({ checking: false, hot: false });
    expect(f.verify.mock.calls[0]?.[1].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.rejected).not.toHaveBeenCalled();
  });
  it("rejects mismatched instances, backs off and cancels a refresh on takeover", async () => {
    const f = fixture();
    f.verify.mockResolvedValueOnce("other");
    f.standby.business();
    f.standby.setEnabled(true);
    await vi.advanceTimersByTimeAsync(15);
    expect(f.standby.ready()).toBe(false);
    expect(f.rejected).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1400);
    expect(f.standby.ready()).toBe(true);
    f.verify.mockImplementationOnce(
      (_route, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    );
    await vi.advanceTimersByTimeAsync(24000);
    expect(f.standby.status()).toMatchObject({ hot: true, checking: true });
    f.fail();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.promote).toHaveBeenCalledExactlyOnceWith(f.secondary, "i");
    expect(f.suspend).toHaveBeenCalledOnce();
    expect(f.rejected).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("discards a refresh completed after the standby session was replaced", async () => {
    const f = fixture();
    f.standby.setEnabled(true);
    f.standby.business();
    await vi.advanceTimersByTimeAsync(10);
    let finish!: (s: string) => void;
    f.verify.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await vi.advanceTimersByTimeAsync(24000);
    expect(f.standby.status()).toMatchObject({ hot: true, checking: true });
    f.lose();
    f.replace();
    finish("i");
    await vi.advanceTimersByTimeAsync(1);
    expect(f.verify.mock.calls[1]?.[1].aborted).toBe(true);
    expect(f.standby.status()).toMatchObject({ hot: false, checking: false });
    expect(f.standby.takeover()).toBe(false);
    await vi.advanceTimersByTimeAsync(1400);
    expect(f.standby.ready()).toBe(true);
    f.standby.reset();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not count sleep beyond proof expiry as hot coverage", async () => {
    const f = fixture();
    f.standby.business();
    f.standby.setEnabled(true);
    await vi.advanceTimersByTimeAsync(1);
    const mark = performance.now();
    const now = vi.spyOn(performance, "now").mockReturnValue(mark + 70000);
    try {
      vi.setSystemTime(Date.now() + 70000);
      expect(f.standby.status()).toMatchObject({ hot: false, eligibleMs: 60000, hotMs: 30000 });
    } finally {
      now.mockRestore();
      f.standby.reset();
    }
  });
  it("excludes suspended time if a new request arrives before the delayed idle timer", async () => {
    const f = fixture();
    f.standby.setEnabled(true);
    f.standby.business();
    await vi.advanceTimersByTimeAsync(1);
    const mark = performance.now();
    const now = vi.spyOn(performance, "now").mockReturnValue(mark + 70000);
    try {
      vi.setSystemTime(Date.now() + 70000);
      f.standby.business();
      expect(f.standby.status()).toMatchObject({ checking: true, hot: false, eligibleMs: 60000, hotMs: 30000 });
      expect(f.suspend).toHaveBeenCalledOnce();
      expect(f.verify).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      f.standby.reset();
    }
  });
  it("leaves a non-cooperative proof at its deadline and ignores a stale completion after retry", async () => {
    const f = fixture();
    let late!: (s: string) => void;
    f.verify.mockReturnValueOnce(
      new Promise((resolve) => {
        late = resolve;
      }),
    );
    f.standby.business();
    f.standby.setEnabled(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.standby.status()).toMatchObject({ checking: false, hot: false });
    expect(f.verify.mock.calls[0]?.[1].aborted).toBe(true);
    expect(f.rejected).toHaveBeenCalledOnce();
    expect(f.suspend).toHaveBeenCalledOnce();
    f.replace();
    await vi.advanceTimersByTimeAsync(1300);
    expect(f.standby.ready()).toBe(true);
    late("bad");
    await vi.advanceTimersByTimeAsync(1);
    expect(f.standby.ready()).toBe(true);
    expect(f.rejected).toHaveBeenCalledOnce();
    f.standby.reset();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([-100, 5000])("does not accept a proof completed across a wall-clock jump of %i ms", async (delta) => {
    const f = fixture();
    f.standby.business();
    f.standby.setEnabled(true);
    vi.setSystemTime(Date.now() + delta);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.standby.status()).toMatchObject({ hot: false, checking: false });
    expect(f.standby.takeover()).toBe(false);
    f.standby.reset();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps the same foreground session on its retry deadline after retiring a metered read", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const f = fixture();
    try {
      f.standby.business();
      f.standby.setEnabled(true);
      await vi.advanceTimersByTimeAsync(1);
      f.standby.retire(f.secondary);
      expect(f.standby.ready()).toBe(false);
      await vi.advanceTimersByTimeAsync(799);
      f.standby.update();
      expect(f.verify).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.verify).toHaveBeenCalledTimes(2);
      expect(f.standby.ready()).toBe(true);
      expect(f.standby.status().eligibleMs).toBe(801);
    } finally {
      random.mockRestore();
      f.standby.reset();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [0, 800, 1600],
    [0.5, 1000, 2000],
    [0.9999, 1200, 2400],
  ] as const)("increases retry delay after standby timeout with jitter %s", async (jitter, first, second) => {
    const random = vi.spyOn(Math, "random").mockReturnValue(jitter);
    const f = fixture();
    try {
      f.standby.business();
      f.standby.setEnabled(true);
      await vi.advanceTimersByTimeAsync(1);
      f.standby.retire(f.secondary);
      f.verify.mockImplementation(
        (_route, signal) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      );
      await vi.advanceTimersByTimeAsync(first - 1);
      expect(f.verify).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.verify).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3999);
      expect(f.rejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.standby.ready()).toBe(false);
      expect(f.rejected).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(second - 1);
      expect(f.verify).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.verify).toHaveBeenCalledTimes(3);
    } finally {
      random.mockRestore();
      f.standby.reset();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});
