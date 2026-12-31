import { describe, expect, it, vi } from "vitest";
import { createResourceCache } from "./resource-cache.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ResourceCache", () => {
  it.each(["cancel", "fail", "unversioned"])(
    "does not retain a fresh pre-event value after a %s read",
    async (mode) => {
      const cache = createResourceCache();
      const key = "accountQuotas:scope";
      cache.prime(key, ["old"]);
      const waiting = deferred<string[]>();
      const controller = new AbortController();
      const result = cache
        .read(key, () => waiting.promise, { force: true, signal: controller.signal })
        .catch((error) => error.name);
      cache.invalidate("accountQuotas:", { hard: true, observedSeq: 5 });
      if (mode === "cancel") controller.abort();
      if (mode === "fail") waiting.reject(new Error("unavailable"));
      else waiting.resolve(["unproven"]);
      expect(await result).toBe(mode === "fail" ? "Error" : "AbortError");
      if (mode === "unversioned") expect(cache.peek(key)).toBeNull();
      else expect(cache.peek(key)).toMatchObject({ data: ["old"], stale: true });
      cache.clear();
    },
  );

  it.each(["owner", "caller"])("honors %s cancellation during synchronous request setup", async (source) => {
    const cache = createResourceCache({ maxEntries: 0 });
    const caller = new AbortController();
    const load = vi.fn(async (_signal: AbortSignal) => {
      if (source === "caller") caller.abort();
      else cache.clear();
      return "late";
    });
    await expect(cache.read("item", load, { signal: caller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(load.mock.calls[0]?.[0].aborted).toBe(true);
  });

  it("shares concurrent reads without keeping finished response bodies at zero capacity", async () => {
    const cache = createResourceCache({ maxEntries: 0 });
    const load = vi.fn(async () => "body");
    await expect(Promise.all([cache.read("key", load), cache.read("key", load)])).resolves.toEqual(["body", "body"]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.peek("key")).toBeNull();
    await cache.read("key", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each(["invalidate", "replace"])("cancels superseded transports on clear after %s", async (mode) => {
    const cache = createResourceCache();
    const slow = deferred<string>();
    const read = vi.fn((_signal: AbortSignal) => slow.promise);
    const result = cache.read("k", read);
    if (mode === "invalidate") cache.invalidate("k");
    else await cache.read("k", async () => "new", { force: true });
    expect(read.mock.calls[0]?.[0].aborted).toBe(false);
    cache.clear();
    expect(read.mock.calls[0]?.[0].aborted).toBe(true);
    await expect(result).rejects.toThrow("Cache cleared");
    slow.resolve("late");
    expect(cache.peek("k")).toBeNull();
  });

  it("cancels obsolete background refreshes without cooling down a newly primed value", async () => {
    const cache = createResourceCache({ defaultStaleTimeMs: 0 });
    cache.prime("k", "initial");
    const slow = deferred<string>();
    const background = vi.fn((_signal: AbortSignal) => slow.promise);
    await cache.read("k", background);
    cache.prime("k", "updated");
    expect(background.mock.calls[0]?.[0].aborted).toBe(true);
    slow.reject(Error("old request"));
    const retry = vi.fn(async () => "new");
    await cache.read("k", retry);
    expect(retry).toHaveBeenCalledTimes(1);
    cache.clear();
  });

  it("supports synchronous peek() and prime() for frame-0 rendering", () => {
    const cache = createResourceCache();
    expect(cache.peek("k1")).toBeNull();

    let hits = 0;
    const unsub = cache.subscribe("k1", () => hits++);
    cache.prime("k1", { count: 42 }, { staleTimeMs: 10_000, tags: ["ws:1"] });

    const entry = cache.peek<{ count: number }>("k1");
    expect(entry).not.toBeNull();
    expect(entry?.data).toEqual({ count: 42 });
    expect(entry?.stale).toBe(false);
    expect(hits).toBe(1);

    // Stable snapshot identity across repeated peeks while state is unchanged.
    expect(cache.peek("k1")).toBe(entry);
    unsub();
  });

  it("prevents superseded responses from repopulating a cleared cache", async () => {
    const cache = createResourceCache();
    const slow = deferred<string>();
    const obsolete = cache.read("changes:w1", () => slow.promise);
    cache.invalidate("changes:w1", { exact: true });
    cache.clear();
    slow.resolve("previous authorization");
    await expect(obsolete).rejects.toThrow("Cache cleared");
    expect(cache.peek("changes:w1")).toBeNull();
    await expect(cache.read("changes:w1", async () => "current authorization")).resolves.toBe("current authorization");
  });

  it("keeps subscribed snapshots under LRU pressure and trims overage on the last unsubscribe", () => {
    const cache = createResourceCache({ maxEntries: 1 });
    const onChange = vi.fn();
    const unsubscribe = cache.subscribe("selected", onChange);
    const unsubscribeSecondView = cache.subscribe("selected", vi.fn());
    cache.prime("selected", "visible");
    const selected = cache.peek("selected");

    cache.prime("unobserved", "background read");
    expect(cache.peek("unobserved")).toBeNull();
    expect(cache.peek("selected")).toBe(selected);
    expect(onChange).toHaveBeenCalledTimes(1);

    const unsubscribeOther = cache.subscribe("second", vi.fn());
    cache.prime("second", "also visible");
    unsubscribe();
    expect(cache.peek("selected")).toBe(selected);
    expect(cache.peek("second")?.data).toBe("also visible");

    unsubscribeSecondView();
    expect(cache.peek("selected")).toBeNull();
    expect(cache.peek("second")?.data).toBe("also visible");
    unsubscribeOther();
  });

  it("keeps the warm snapshot during a read and trims overage after a failed refresh", async () => {
    const cache = createResourceCache({ maxEntries: 1 });
    cache.prime("refreshing", "warm");
    const slow = deferred<string>();
    const result = cache.read("refreshing", () => slow.promise, { force: true });

    const unsubscribe = cache.subscribe("visible", vi.fn());
    cache.prime("visible", "selected");
    expect(cache.peek("refreshing")?.data).toBe("warm");

    slow.reject(new Error("offline"));
    await expect(result).rejects.toThrow("offline");
    expect(cache.peek("refreshing")).toBeNull();
    expect(cache.peek("visible")?.data).toBe("selected");
    unsubscribe();
  });

  it.each([false, true])(
    "keeps a superseded response out of the LRU after eviction (invalidate=%s)",
    async (invalidate) => {
      const cache = createResourceCache({ maxEntries: 1 });
      const slow = deferred<string>();
      const obsolete = cache.read("changes:w1", () => slow.promise);
      if (invalidate) cache.invalidate("changes:w1", { exact: true });

      await cache.read("changes:w1", async () => "fresh", { force: true });
      cache.prime("changes:w2", "retained");
      expect(cache.peek("changes:w1")).toBeNull();

      slow.resolve("outdated");
      await expect(obsolete).resolves.toBe("outdated");
      expect(cache.peek("changes:w1")).toBeNull();
      expect(cache.peek("changes:w2")?.data).toBe("retained");
    },
  );

  it("keeps a primed value when a current read settles with an older result", async () => {
    const cache = createResourceCache();
    const slow = deferred<string>();
    const read = cache.read("changes:w1", () => slow.promise);
    cache.prime("changes:w1", "event value");

    slow.resolve("old response");
    await expect(read).resolves.toBe("old response");
    expect(cache.peek("changes:w1")?.data).toBe("event value");
  });

  it("deduplicates concurrent read() calls and only aborts underlying fetch when all callers abort", async () => {
    const cache = createResourceCache();
    const d = deferred<string>();
    let observedSignal!: AbortSignal;
    const fetcher = vi.fn((signal: AbortSignal) => {
      observedSignal = signal;
      return d.promise;
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = cache.read("shared", fetcher, { signal: ac1.signal });
    const p2 = cache.read("shared", fetcher, { signal: ac2.signal });

    expect(fetcher).toHaveBeenCalledTimes(1);

    // Aborting caller 1 rejects p1 only; underlying fetch stays alive for caller 2.
    ac1.abort();
    await expect(p1).rejects.toThrow();
    expect(observedSignal.aborted).toBe(false);

    d.resolve("ok");
    await expect(p2).resolves.toBe("ok");
    expect(cache.peek<string>("shared")?.data).toBe("ok");

    // Now test aborting ALL callers aborts the underlying fetch.
    const d2 = deferred<string>();
    let observedSignal2!: AbortSignal;
    const ac3 = new AbortController();
    const ac4 = new AbortController();
    const p3 = cache.read(
      "all-abort",
      (sig) => {
        observedSignal2 = sig;
        return d2.promise;
      },
      { signal: ac3.signal },
    );
    const p4 = cache.read(
      "all-abort",
      () => {
        throw new Error("should not run second fetcher");
      },
      { signal: ac4.signal },
    );
    ac3.abort();
    await expect(p3).rejects.toThrow();
    expect(observedSignal2.aborted).toBe(false);

    ac4.abort();
    await expect(p4).rejects.toThrow();
    expect(observedSignal2.aborted).toBe(true);
  });

  it("returns stale data immediately on SWR while firing single-flight background refresh and notifying subscribers", async () => {
    const cache = createResourceCache({ defaultStaleTimeMs: 0 });
    cache.prime("doc:1", "v1", { staleTimeMs: 0 });

    const refresh = deferred<string>();
    const fetcher = vi.fn(() => refresh.promise);
    let notifications = 0;
    const unsub = cache.subscribe("doc:1", () => notifications++);

    // Two concurrent stale reads return "v1" immediately and trigger ONLY 1 background refresh.
    expect(await cache.read("doc:1", fetcher, { staleTimeMs: 0 })).toBe("v1");
    expect(await cache.read("doc:1", fetcher, { staleTimeMs: 0 })).toBe("v1");
    expect(fetcher).toHaveBeenCalledTimes(1);

    refresh.resolve("v2");
    await vi.waitFor(() => expect(cache.peek<string>("doc:1")?.data).toBe("v2"));
    expect(notifications).toBe(1);
    unsub();
  });

  it("supports force refresh, prefix/tag invalidation, hard eviction, LRU cap, and clear()", async () => {
    const cache = createResourceCache({ maxEntries: 2 });
    cache.prime("files:w1", ["a.ts"], { tags: ["ws:w1"] });
    cache.prime("changes:w1", ["M a.ts"], { tags: ["ws:w1"] });

    // Touch files:w1 so changes:w1 is LRU, then insert 3rd entry -> evicts changes:w1.
    expect(cache.peek("files:w1")?.data).toEqual(["a.ts"]);
    cache.prime("files:w2", ["b.ts"], { tags: ["ws:w2"] });
    expect(cache.peek("changes:w1")).toBeNull();
    expect(cache.peek("files:w1")?.data).toEqual(["a.ts"]);

    let subHits = 0;
    const unsub = cache.subscribe("files:w1", () => subHits++);

    // Soft invalidation by tag marks stale while keeping warm data for SWR.
    cache.invalidate("ws:w1");
    expect(cache.peek("files:w1")?.stale).toBe(true);
    expect(cache.peek("files:w1")?.data).toEqual(["a.ts"]);
    expect(subHits).toBe(1);

    // Force read bypasses stale value and awaits fresh result.
    const fresh = await cache.read("files:w1", async () => ["a.ts", "c.ts"], { force: true });
    expect(fresh).toEqual(["a.ts", "c.ts"]);
    expect(cache.peek("files:w1")?.stale).toBe(false);

    // Hard invalidation by prefix removes matching entries.
    cache.invalidate("files:", { hard: true });
    expect(cache.peek("files:w1")).toBeNull();
    expect(cache.peek("files:w2")).toBeNull();

    // clear() aborts in-flight requests and notifies active subscribers.
    const slow = deferred<string>();
    let clearedSignal!: AbortSignal;
    const inflight = cache.read("files:w1", (sig) => {
      clearedSignal = sig;
      return slow.promise;
    });
    const beforeClearHits = subHits;
    cache.clear();
    expect(clearedSignal.aborted).toBe(true);
    await expect(inflight).rejects.toThrow();
    expect(subHits).toBeGreaterThan(beforeClearHits);
    unsub();
  });

  it("scales positive staleTimeMs windows via setStaleMultiplier() while keeping staleTimeMs=0 immediate", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const cache = createResourceCache();
      cache.prime("changes:w1", { files: [] }, { staleTimeMs: 10_000 });
      cache.prime("immediate", "now", { staleTimeMs: 0 });

      cache.setStaleMultiplier(2.5);
      vi.advanceTimersByTime(15_000);
      // 15s < 25s (10s * 2.5) -> still fresh on constrained remote links!
      expect(cache.peek("changes:w1")?.stale).toBe(false);
      // Explicit staleTimeMs: 0 remains immediately stale.
      expect(cache.peek("immediate")?.stale).toBe(true);

      vi.advanceTimersByTime(10_000);
      // At 25s -> now stale.
      expect(cache.peek("changes:w1")?.stale).toBe(true);

      // Dropping multiplier back to 1 restores standard window.
      cache.setStaleMultiplier(1);
      cache.prime("changes:w2", { files: [] }, { staleTimeMs: 10_000 });
      vi.advanceTimersByTime(10_000);
      expect(cache.peek("changes:w2")?.stale).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts only predicate-matching entries and aborts matching in-flight reads via invalidateWhere()", async () => {
    const cache = createResourceCache();
    cache.prime("host:authorizedDevices", ["dev-1"], { tags: ["host:devices"] });
    cache.prime("files:host-b~w1", ["remote.ts"], { tags: ["workspace:host-b~w1"] });

    let localNotifs = 0;
    let remoteNotifs = 0;
    const unsubLocal = cache.subscribe("host:authorizedDevices", () => localNotifs++);
    const unsubRemote = cache.subscribe("files:host-b~w1", () => remoteNotifs++);

    const slow = deferred<string[]>();
    let remoteSignal!: AbortSignal;
    const remoteRead = cache.read("changes:host-b~w1", (sig) => {
      remoteSignal = sig;
      return slow.promise;
    });

    cache.invalidateWhere((key, tags) => key.includes("host-b~") || tags.has("workspace:host-b~w1"), { hard: true });

    expect(cache.peek("files:host-b~w1")).toBeNull();
    expect(cache.peek("host:authorizedDevices")?.data).toEqual(["dev-1"]);
    expect(remoteSignal.aborted).toBe(true);
    await expect(remoteRead).rejects.toThrow();
    expect(remoteNotifs).toBe(1);
    expect(localNotifs).toBe(0);

    unsubLocal();
    unsubRemote();
  });
});
