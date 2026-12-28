import type { Snapshot } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { type CachedTreeRecord, createClientCacheStorage } from "./local-cache.ts";
import { createHostStore, type HostStore } from "./store.ts";

const path = "/api/snapshot?compact=1&archivedLimit=200";
const key = "web:https://example.test|current";
const etag = 'W/"warm"';
const base: Snapshot = {
  seq: 10,
  host: {
    id: "h",
    dataEpoch: "epoch",
    instanceId: "one",
    name: "Example",
    kind: "local",
    version: "1",
    status: "online",
  },
  projects: [],
  workspaces: [],
  agents: [],
  executors: [],
  library: [],
};
const headers = {
  etag,
  "x-ramulus-seq": "14",
  "x-ramulus-host-id": "h",
  "x-ramulus-data-epoch": "epoch",
};
const warm = (): CachedTreeRecord => ({
  tree: {
    tree: { host: base.host, projects: [], workspaces: [], agents: [], executors: [] },
    grantId: "current",
    observedAt: Date.now(),
  },
  snapshot: base,
  snapshotPath: path,
  etag,
});
const stores: HostStore[] = [];
const caches: ReturnType<typeof createClientCacheStorage>[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose?.();
  for (const cache of caches.splice(0)) cache.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function boot(
  options: {
    cacheMs?: number;
    preloadMs?: number;
    response?: Response;
    record?: CachedTreeRecord | null;
    earlyKey?: string;
    earlyPath?: string;
    earlyEtag?: string;
    current?: () => boolean;
    preload?: boolean;
    persisted?: (tree: CachedTreeRecord["tree"], committed: boolean) => void;
  } = {},
) {
  const cache = createClientCacheStorage({ disableIdb: true });
  caches.push(cache);
  const read = vi.fn(
    () =>
      new Promise<CachedTreeRecord | null>((resolve) => {
        setTimeout(() => resolve(options.record === undefined ? warm() : options.record), options.cacheMs ?? 90);
      }),
  );
  cache.getTreeRecord = read;
  const network = vi.fn<typeof fetch>(async () =>
    Response.json({ ...base, seq: 20 }, { headers: { etag: 'W/"latest"' } }),
  );
  if (options.preload !== false)
    vi.stubGlobal("__ramulusEarlySnapshot", {
      treeCacheKey: options.earlyKey ?? key,
      path: options.earlyPath ?? path,
      etag: options.earlyEtag ?? etag,
      promise: new Promise<Response>((done) =>
        setTimeout(
          () => done(options.response ?? new Response(null, { status: 304, headers })),
          options.preloadMs ?? 0,
        ),
      ),
    });
  const client = createHostClient({ baseUrl: "", fetch: network });
  const cursors: number[] = [];
  client.observe = async function* (seq, signal, open) {
    cursors.push(seq);
    open?.();
    if (!signal.aborted)
      await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    yield* [];
  };
  const store = createHostStore(client, {
    getProfile: () => "local",
    treeCacheKey: key,
    grantId: "current",
    cache,
    ...(options.current ? { isCurrentCacheScope: options.current } : {}),
    ...(options.persisted ? { onTreePersisted: options.persisted } : {}),
  });
  stores.push(store);
  store.start();
  await advance();
  return { store, cache, network, read, cursors };
}

it.each([
  [90, 0],
  [90, 110],
  [110, 75],
])("joins a pending %i ms cache read with an early 304 arriving at %i ms", async (cacheMs, preloadMs) => {
  const { store, read, network, cursors } = await boot({ cacheMs, preloadMs });
  await advance(155);
  expect(read).toHaveBeenCalledTimes(1);
  expect(network).not.toHaveBeenCalled();
  expect(cursors).toEqual([14]);
  expect(store.getState()).toMatchObject({ seq: 14, connection: "live" });
});

it("applies an early 200 without an ETag before slow IDB can replace it", async () => {
  const { store, network, cursors } = await boot({ response: Response.json({ ...base, seq: 16 }) });
  expect(cursors).toEqual([16]);
  await advance(200);
  expect(store.getState()).toMatchObject({ seq: 16, connection: "live" });
  expect(network).not.toHaveBeenCalled();
});

it("keeps ordinary network requests on their original 60ms budget", async () => {
  const { network, store } = await boot({ preload: false });
  await advance(59);
  expect(network).not.toHaveBeenCalled();
  await advance(1);
  expect(network).toHaveBeenCalledTimes(1);
  await advance(100);
  expect(store.getState().seq).toBe(20);
});

it("bounds a missing 304 body and leaves a late IDB result behind the network snapshot", async () => {
  const { network, store, cursors } = await boot({ cacheMs: 800 });
  await advance(200);
  expect(network).toHaveBeenCalledTimes(1);
  expect(new Headers(network.mock.calls[0]?.[1]?.headers).has("if-none-match")).toBe(false);
  await advance(900);
  expect(cursors).toEqual([20]);
  expect(store.getState().seq).toBe(20);
});

it.each(["missing", "incomplete", "path", "grant", "tag", "header", "epoch", "instance", "host", "missing-identity"])(
  "fetches one full body when a 304 cannot reuse %s",
  async (reason) => {
    const record = warm();
    const updated = new Headers(headers);
    if (reason === "incomplete") delete record.snapshot;
    if (reason === "path") record.snapshotPath = "/api/snapshot?compact=1&archivedLimit=15";
    if (reason === "grant") record.tree.grantId = "old";
    if (reason === "tag") record.etag = 'W/"old"';
    if (reason === "header") updated.set("etag", 'W/"other"');
    if (reason === "epoch") updated.set("x-ramulus-data-epoch", "other");
    if (reason === "instance") updated.set("x-ramulus-instance-id", "other");
    if (reason === "host") updated.set("x-ramulus-host-id", "other");
    if (reason === "missing-identity") updated.delete("x-ramulus-host-id");
    const { network, cursors } = await boot({
      record: reason === "missing" ? null : record,
      cacheMs: 5,
      response: new Response(null, { status: 304, headers: updated }),
    });
    await advance(10);
    expect(network).toHaveBeenCalledTimes(1);
    expect(new Headers(network.mock.calls[0]?.[1]?.headers).has("if-none-match")).toBe(false);
    expect(cursors).toEqual([20]);
  },
);

it.each(["scope", "query"])("never adopts a 200 from another %s", async (reason) => {
  const { network, cursors } = await boot({
    cacheMs: 5,
    earlyKey: reason === "scope" ? "other" : key,
    earlyPath: reason === "query" ? "/api/snapshot" : path,
    response: Response.json({ ...base, seq: 99 }),
  });
  await advance(10);
  expect(network).toHaveBeenCalledTimes(1);
  expect(cursors).toEqual([20]);
  expect((globalThis as { __ramulusEarlySnapshot?: unknown }).__ramulusEarlySnapshot).toBeUndefined();
});

it("rejects a replaced identity's cached body and makes a fresh request without the old validator", async () => {
  let current = true;
  const { store, network, cursors } = await boot({ current: () => current });
  current = false;
  await advance(200);
  expect(store.getState()).toMatchObject({ seq: 20, connection: "live" });
  expect(network).toHaveBeenCalledTimes(1);
  expect(new Headers(network.mock.calls[0]?.[1]?.headers).has("if-none-match")).toBe(false);
  expect(cursors).toEqual([20]);
});

it("does not consume a purged body even if the cache read eventually resolves", async () => {
  const { store, cache, network } = await boot();
  await advance(45);
  await cache.purgeAll();
  await advance(200);
  expect(store.getState()).toMatchObject({ seq: 20, connection: "live" });
  expect(network).toHaveBeenCalledTimes(1);
});

it.each(["commit", "rejected", "replaced", "purged"])(
  "publishes a validator only for a current durable IDB write (%s)",
  async (scenario) => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => values.set(k, v),
      removeItem: (k: string) => values.delete(k),
    });
    let current = true;
    const persisted = vi.fn();
    const { cache } = await boot({ response: Response.json(base, { headers }), current: () => current, persisted });
    let finish!: (committed: boolean) => void;
    const saved = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const write = vi.spyOn(cache, "putTree").mockReturnValue(saved);
    const hint = "ramulus.snap.etag.v1";
    expect(values.has(hint)).toBe(false);
    await advance(600);
    expect(write).toHaveBeenCalledTimes(1);
    expect(values.has(hint)).toBe(false);
    expect(persisted).not.toHaveBeenCalled();
    if (scenario === "replaced") {
      current = false;
      values.set(hint, "another-tab");
    }
    if (scenario === "purged") await cache.purgeAll();
    finish(scenario !== "rejected");
    await advance();
    if (scenario === "commit" || scenario === "rejected") {
      expect(persisted).toHaveBeenCalledWith(expect.objectContaining({ grantId: "current" }), scenario === "commit");
    } else expect(persisted).not.toHaveBeenCalled();
    if (scenario === "commit")
      expect(JSON.parse(values.get(hint) ?? "null")).toEqual({ treeCacheKey: key, path, etag });
    else expect(values.get(hint)).toBe(scenario === "replaced" ? "another-tab" : undefined);
  },
);

it("keeps fresh paired requests available without access to the persisted scope", async () => {
  const { store, read, network, cursors } = await boot({
    current: () => false,
    response: Response.json({ ...base, seq: 18 }),
  });
  expect(read).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledTimes(1);
  expect(cursors).toEqual([20]);
  expect(store.getState().connection).toBe("live");
});

it("ignores an explicitly injected tree when its cache scope is no longer current", () => {
  const store = createHostStore(createHostClient({ baseUrl: "" }), {
    cachedTree: warm().tree.tree,
    treeCacheKey: key,
    isCurrentCacheScope: () => false,
  });
  stores.push(store);
  expect(store.getState().host).toBeNull();
});

it.each(["scope", "generation"])("rechecks the %s after a conditional GET before using a 304", async (change) => {
  let current = true;
  const validators: (string | null)[] = [];
  const client = createHostClient({
    baseUrl: "",
    fetch: async (_url, init) => {
      validators.push(new Headers(init?.headers).get("if-none-match"));
      if (validators.length > 1) return Response.json({ ...base, seq: 20 }, { headers });
      if (change === "scope") current = false;
      else client.clearConditionalCaches?.();
      return new Response(null, { status: 304, headers });
    },
  });
  const publish = vi.fn();
  const snap = await client.snapshot(undefined, {
    treeCacheKey: key,
    initialEtag: etag,
    initialValue: base,
    isCurrentCacheScope: () => current,
    onEtag: publish,
  });
  expect(snap.seq).toBe(20);
  expect(validators).toEqual([etag, null]);
  expect(publish).not.toHaveBeenCalled();
});

it.each([true, false])("rechecks the scope after reading a preloaded 200 (etag: %s)", async (withEtag) => {
  let current = true;
  const response = Response.json({ ...base, seq: 99 }, withEtag ? { headers } : {});
  const read = vi.spyOn(response, withEtag ? "text" : "json").mockImplementation(async () => {
    current = false;
    return withEtag ? JSON.stringify(base) : base;
  });
  const { network, cursors } = await boot({ response, current: () => current });
  expect(read).toHaveBeenCalledTimes(1);
  expect(network).toHaveBeenCalledTimes(1);
  expect(cursors).toEqual([20]);
});

it("isolates in-memory snapshot validators per cache key even when sharing a transport", async () => {
  const sent: (string | null)[] = [];
  const client = createHostClient({
    baseUrl: "",
    fetch: async (_url, init) => {
      sent.push(new Headers(init?.headers).get("if-none-match"));
      return Response.json(base, { headers: { etag } });
    },
  });
  for (const treeCacheKey of [key, key, "different"]) await client.snapshot(undefined, { treeCacheKey });
  expect(sent).toEqual([null, etag, null]);
});

it("does not publish a hint for memory-only cache storage", async () => {
  const cache = createClientCacheStorage({ disableIdb: true });
  caches.push(cache);
  const record = warm();
  expect(await cache.putTree(key, record.tree, { snapshot: base, etag, snapshotPath: path })).toBe(false);
  expect(cache.peekTreeRecord?.(key)?.etag).toBe(etag);
});

it("does not fetch or open a stream if the store stops while waiting for a 304 body", async () => {
  const { store, cursors, network } = await boot();
  store.stop();
  await advance(200);
  expect(cursors).toEqual([]);
  expect(network).not.toHaveBeenCalled();
});
