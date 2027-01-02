import {
  CompanionPublicMessage,
  ComposioStatus,
  createDefaultCompanionInstanceConfig,
  type Receipt,
  type RemoteHostBinding,
  Routes,
  toCompanionSummary,
} from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHostClient, type HostClient } from "./host-client.ts";
import { createHostDirectoryStore } from "./host-directory.ts";
import { createClientCacheStorage } from "./local-cache.ts";
import { createHostStore, type HostStore } from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const unavailable = async () => new Response(null, { status: 404 });
function host(
  id = "local",
  client: HostClient = createHostClient({ baseUrl: "https://host.invalid", fetch: unavailable }),
) {
  const config = createDefaultCompanionInstanceConfig({
    companionId: "same-id",
    hostId: id,
    dataEpoch: "epoch",
    workspacePath: "/checkout",
    slug: "same-id",
    isPrimary: true,
    now: 1,
  });
  client.snapshot = async () => ({
    seq: 1,
    host: { id, dataEpoch: "epoch", name: id, kind: "local", status: "online", version: "1" },
    executors: [],
    projects: [],
    workspaces: [],
    agents: [],
    library: [],
    companions: [toCompanionSummary(config)],
  });
  client.observe = async function* (_since, signal, open) {
    open?.();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    yield* [];
  };
  return client;
}

async function start(store: HostStore) {
  cleanups.push(() => store.dispose?.());
  store.start();
  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
}

function message(seq: number, text = String(seq)) {
  return CompanionPublicMessage.parse({
    messageId: `message-${seq}`,
    seq,
    text,
    companionId: "same-id",
    hostId: "local",
    turnId: null,
    role: "user",
    intent: null,
    sourceKind: "chat",
    sourceLabel: null,
    matterId: seq <= 2 ? "first" : "second",
    createdAt: seq,
  });
}

function page(messages: CompanionPublicMessage[], incremental = false) {
  return {
    messages,
    hasMore: false,
    hasNewer: false,
    incremental,
    oldestSeq: messages[0]?.seq ?? null,
    newestSeq: messages.at(-1)?.seq ?? null,
    seq: 1,
  };
}

it("isolates equal-size matter pages and preserves unchanged rows through edits and appends", async () => {
  const client = host();
  const read = vi
    .spyOn(client.companion!, "messages")
    .mockImplementation(async (_id, query) =>
      page([1, 2, 3, 4].map((n) => message(n)).filter((row) => !query?.matterId || row.matterId === query.matterId)),
    );
  const store = createHostDirectoryStore(client, () => unavailable);
  await start(store);
  const id = store.getState().companions[0]!.companionId;
  const rows = () => store.getCompanionConversation!(id)!.messages;
  for (const matterId of ["second", "first", "second", null]) {
    await store.loadCompanionMessages!(id, { matterId });
    const expected = matterId === "second" ? [3, 4] : matterId === "first" ? [1, 2] : [1, 2, 3, 4];
    expect(rows().map((row) => row.seq)).toEqual(expected);
    expect(rows().every((row) => row.companionId === id)).toBe(true);
  }
  const before = rows();
  read.mockResolvedValueOnce(page([message(3, "three"), message(1, "one")], true));
  await store.loadCompanionMessages!(id);
  expect(rows().map((row) => row.text)).toEqual(["one", "2", "three", "4"]);
  expect(rows()[1]).toBe(before[1]);
  expect(rows()[3]).toBe(before[3]);
  read.mockResolvedValueOnce(page([message(1, "edited"), message(5)], true));
  await store.loadCompanionMessages!(id);
  expect(rows().map((row) => row.text)).toEqual(["edited", "2", "three", "4", "5"]);
  expect(rows()[3]).toBe(before[3]);
});

it("supersedes a stale matter read and keeps the unfiltered cache intact", async () => {
  const client = host();
  const store = createHostStore(client);
  const read = vi.spyOn(client.companion!, "messages").mockResolvedValueOnce(page([message(1), message(3)]));
  await start(store);
  await store.loadCompanionMessages!("same-id");
  const gate = deferred();
  read.mockImplementationOnce(async () => {
    await gate.promise;
    return page([message(1)]);
  });
  const first = store.loadCompanionMessages!("same-id", { matterId: "first" });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  read.mockResolvedValueOnce(page([message(3), message(4)]));
  const second = store.loadCompanionMessages!("same-id", { matterId: "second" });
  gate.open();
  await Promise.all([first, second]);
  expect(read.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  expect(store.getCompanionConversation!("same-id")?.messages.map((m) => m.seq)).toEqual([3, 4]);
  const scope = store.scopeForResource!()!;
  expect(store.cache!.peekCompanionMessages!(scope, "same-id")?.messages.map((m) => m.seq)).toEqual([1, 3]);
});

it("preserves a reading anchor that arrives during a hidden Companion tail prefetch", async () => {
  const client = host();
  const read = vi.spyOn(client.companion!, "messages").mockResolvedValue(page([message(1)]));
  const store = createHostStore(client);
  await start(store);
  const pending = store.prefetchCompanionMessages!("same-id", "hover");
  store.setCompanionScrollAnchor!("same-id", 7);
  await pending;
  expect(read).not.toHaveBeenCalled();
  expect(store.getCompanionScrollAnchor!("same-id")).toBe(7);
  store.setCompanionScrollAnchor!("same-id", null);
  await store.prefetchCompanionMessages!("same-id", "hover");
  expect(read).toHaveBeenCalledTimes(1);
  store.dispose?.();
});

it("warms a hidden Companion tail without taking over an observed or matter-scoped read", async () => {
  const client = host();
  const read = vi.spyOn(client.companion!, "messages").mockResolvedValue(page([message(1)]));
  const store = createHostStore(client);
  await start(store);

  await store.prefetchCompanionMessages!("same-id", "commit");
  expect(read).toHaveBeenCalledTimes(1);

  const stopObserving = store.subscribeCompanion!("same-id", () => {});
  await store.prefetchCompanionMessages!("same-id", "commit");
  expect(read).toHaveBeenCalledTimes(1);
  stopObserving();

  const gate = deferred();
  read.mockImplementationOnce(async (_id, query) => {
    expect(query?.matterId).toBe("selected-matter");
    await gate.promise;
    return page([message(2)]);
  });
  const selected = store.loadCompanionMessages!("same-id", { matterId: "selected-matter" });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await store.prefetchCompanionMessages!("same-id", "commit");
  expect(read).toHaveBeenCalledTimes(2);
  gate.open();
  await selected;
  await store.prefetchCompanionMessages!("same-id", "commit");
  expect(read).toHaveBeenCalledTimes(2);
  store.dispose?.();
});

function deferred() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const accepted = (commandId: string): Receipt => ({ commandId, status: "accepted", result: null, error: null, at: 1 });

async function outbox() {
  const network = { onLine: true };
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("window", new EventTarget());
  const client = host();
  const posts: string[] = [];
  const gate = deferred();
  client.command = async (_type, _input, id = "") => {
    posts.push(id);
    if (id === "offline-A") await gate.promise;
    if (id === "unknown-C") throw new Error("lost response");
    return accepted(id);
  };
  const cache = createClientCacheStorage({ disableIdb: true });
  cleanups.push(() => cache.close());
  const store = createHostStore(client, { cache });
  await start(store);
  const send = (id: string, companionId = "same-id") =>
    store.sendCompanionOutbox!(companionId, { text: id, mode: "queue" }, id);
  return { store, client, cache, send, network, posts, gate };
}

it.each(["online", "recheck", "reopen"])("orders queued and live sends per Companion on %s", async (wake) => {
  const { store, send, network, posts, gate } = await outbox();
  if (wake === "reopen") store.suspend!();
  network.onLine = false;
  window.dispatchEvent(new Event("offline"));
  expect((await send("offline-A")).status).toBe("queued_offline");
  expect((await send("offline-B")).status).toBe("queued_offline");
  network.onLine = true;
  if (wake === "online") window.dispatchEvent(new Event("online"));
  if (wake === "recheck") await store.recheck!();
  if (wake === "reopen") {
    store.resume!();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
  }
  await vi.waitFor(() => expect(posts).toEqual(["offline-A"]));
  const latest = send("online-C");
  window.dispatchEvent(new Event("online"));
  await store.recheck!();
  await send("other-id", "different");
  expect(posts).toEqual(["offline-A", "other-id"]);
  gate.open();
  expect((await latest).status).toBe("accepted");
  expect(posts).toEqual(["offline-A", "other-id", "offline-B", "online-C"]);
  expect(store.getState().companionOutbox?.["same-id"]).toEqual([]);
});

it("joins an in-progress outbox scan and only reads an uncertain receipt on recovery", async () => {
  const { store, client, cache, send, network, posts, gate } = await outbox();
  const receipt = vi.spyOn(client, "getReceipt").mockResolvedValue(null);
  expect((await send("unknown-C")).status).toBe("unconfirmed");
  network.onLine = false;
  await send("offline-A");
  const scan = deferred();
  const read = cache.getCompanionOutbox!;
  vi.spyOn(cache, "getCompanionOutbox").mockImplementationOnce(async (scope) => {
    await scan.promise;
    return read(scope);
  });
  network.onLine = true;
  window.dispatchEvent(new Event("online"));
  const newer = send("online-B");
  await store.recheck!();
  expect(posts).toEqual(["unknown-C"]);
  scan.open();
  await vi.waitFor(() => expect(posts).toEqual(["unknown-C", "offline-A"]));
  expect(receipt.mock.calls.map(([id]) => id)).toEqual(["unknown-C"]);
  gate.open();
  await newer;
  expect((await send("unknown-C")).status).toBe("unconfirmed");
  expect(posts).toEqual(["unknown-C", "offline-A", "online-B"]);
  expect(store.getState().companionOutbox?.["same-id"]).toMatchObject([
    { commandId: "unknown-C", status: "unconfirmed" },
  ]);
});

it("keeps the offline sender's place when connectivity returns during persistence", async () => {
  const { store, cache, send, network, posts, gate } = await outbox();
  const pending = deferred();
  const put = cache.putCompanionOutboxItem!;
  vi.spyOn(cache, "putCompanionOutboxItem").mockImplementationOnce(async (scope, item) => {
    await pending.promise;
    await put(scope, item);
  });
  network.onLine = false;
  const first = send("offline-A");
  network.onLine = true;
  window.dispatchEvent(new Event("online"));
  const second = send("online-B");
  await store.recheck!();
  expect(posts).toEqual([]);
  pending.open();
  await vi.waitFor(() => expect(posts).toEqual(["offline-A"]));
  gate.open();
  await Promise.all([first, second]);
  expect(posts).toEqual(["offline-A", "online-B"]);
});

it("keeps the Companion selector out of the Composio status request", async () => {
  const requests: string[] = [];
  const client = createHostClient({
    baseUrl: "https://host.invalid",
    fetch: async (url) => {
      requests.push(String(url));
      return Response.json({ connected: false, mode: null, entryId: null, accountLabel: null, accountEmail: null });
    },
  });
  await client.libraryComposioStatus!({ companionId: "same-id", refresh: true });
  await client.libraryComposioStatus!({ companionId: "same-id" });
  const endpoint = `https://host.invalid${Routes.libraryComposioStatus}`;
  expect(requests).toEqual([`${endpoint}?refresh=1`, endpoint]);
});

it("only reads and connects Composio on the owning local Host and unwraps Companion and workspace ids", async () => {
  const binding: RemoteHostBinding = {
    hostId: "paired",
    dataEpoch: "epoch",
    publicKey: "test",
    name: "Paired",
    mode: "auto",
    token: "A".repeat(43),
    grant: {
      id: "grant",
      name: "Desktop",
      expiresAt: Date.now() + 60000,
      revokedAt: null,
      devicePublicKey: "test",
      scope: "full",
      workspaceIds: [],
      capabilities: ["admin", "read", "operate"],
      paths: ["lan"],
    },
    routes: [{ kind: "lan", origin: "https://paired.invalid" }],
  };
  const local = host();
  const store = createHostDirectoryStore(local, () => unavailable, { initialHosts: [{ binding, enabled: true }] });
  const paired = host("paired", store.directory.clientForHost!("paired")!);
  const remoteStatus = vi.spyOn(paired, "libraryComposioStatus");
  const remoteOAuth = vi.spyOn(paired, "libraryComposioConnectOAuth");
  const remoteKey = vi.spyOn(paired, "libraryComposioConnectApiKey");
  const oauth = vi.spyOn(local, "libraryComposioConnectOAuth").mockResolvedValue({
    entryId: "connector",
    authUrl: "https://host.invalid",
    redirectUri: "https://host.invalid",
    state: "state",
    expiresAt: 10,
  });
  const connected = ComposioStatus.parse({
    connected: true,
    mode: "api_key",
    entryId: "connector",
    accountLabel: null,
    accountEmail: null,
  });
  const key = vi.spyOn(local, "libraryComposioConnectApiKey").mockResolvedValue(connected);
  const status = vi.spyOn(local, "libraryComposioStatus").mockResolvedValue(connected);
  const connectApp = vi.spyOn(local, "libraryComposioAppConnect").mockRejectedValue(new Error("app unavailable"));
  const refreshApps = vi.spyOn(local, "libraryComposioAppRefresh").mockResolvedValue(connected);
  await start(store);
  await vi.waitFor(() => expect(store.getState().companions).toHaveLength(2));
  const id = (owner: string) => store.getState().companions.find((c) => c.hostId === owner)!.companionId;
  const localId = id("local"),
    pairedId = id("paired");
  const targets = [{ executor: "codex", workspaceId: localId.replace("~same-id", "~ws") }];
  const input = { companionId: localId, companionTarget: "companion_scoped" as const, targets };
  const expected = { ...input, companionId: "same-id", targets: [{ executor: "codex", workspaceId: "ws" }] };
  const signal = new AbortController().signal;
  await expect(store.client.libraryComposioStatus!({ companionId: localId, refresh: true, signal })).resolves.toBe(
    connected,
  );
  expect(status).toHaveBeenCalledWith({ refresh: true, signal });
  await expect(
    store.client.libraryComposioAppConnect!({ companionId: localId, toolkit: "mail" }, signal),
  ).rejects.toThrow("app unavailable");
  expect(connectApp).toHaveBeenCalledWith({ toolkit: "mail" }, signal);
  await expect(
    store.client.libraryComposioAppRefresh!({ companionId: localId, toolkits: ["mail"] }, signal),
  ).resolves.toBe(connected);
  expect(refreshApps).toHaveBeenCalledWith({ toolkits: ["mail"] }, signal);
  for (const companionId of [pairedId, "stale~same-id"]) {
    const failure = companionId === pairedId ? { status: 403 } : { code: "host_resource_missing" };
    await expect(store.client.libraryComposioAppConnect!({ companionId, toolkit: "mail" })).rejects.toMatchObject(
      failure,
    );
    await expect(store.client.libraryComposioAppRefresh!({ companionId })).rejects.toMatchObject(failure);
  }
  expect(connectApp).toHaveBeenCalledOnce();
  expect(refreshApps).toHaveBeenCalledOnce();
  await store.client.libraryComposioStatus!({ refresh: false });
  expect(status).toHaveBeenLastCalledWith({ refresh: false });
  await store.client.libraryComposioConnectOAuth!(input, signal);
  expect(oauth).toHaveBeenCalledWith(expected, signal);
  await expect(store.client.libraryComposioConnectApiKey!({ ...input, apiKey: "test" }, signal)).resolves.toBe(
    connected,
  );
  expect(key).toHaveBeenCalledWith({ ...expected, apiKey: "test" }, signal);
  await vi.waitFor(() => expect(store.directory.hostState!("paired")?.connection).toBe("live"));
  await expect(store.client.libraryComposioStatus!({ companionId: pairedId })).rejects.toMatchObject({ status: 403 });
  await expect(store.client.libraryComposioStatus!({ companionId: "stale~same-id" })).rejects.toMatchObject({
    code: "host_resource_missing",
  });
  await expect(store.client.libraryComposioConnectOAuth!({ ...input, companionId: pairedId })).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    store.client.libraryComposioConnectApiKey!({ ...input, companionId: pairedId, apiKey: "test" }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    store.client.libraryComposioConnectOAuth!({
      ...input,
      targets: [{ executor: "codex", workspaceId: pairedId.replace("~same-id", "~ws") }],
    }),
  ).rejects.toMatchObject({ code: "host_mismatch" });
  await expect(
    store.client.libraryComposioConnectOAuth!({ ...input, companionId: "stale~same-id" }),
  ).rejects.toMatchObject({ code: "host_resource_missing" });
  store.directory.suspend!();
  await expect(store.client.libraryComposioStatus!({ companionId: localId })).rejects.toMatchObject({ status: 503 });
  await expect(store.client.libraryComposioConnectApiKey!({ ...input, apiKey: "test" })).rejects.toMatchObject({
    status: 503,
  });
  expect(status).toHaveBeenCalledTimes(2);
  expect(remoteStatus).not.toHaveBeenCalled();
  expect(oauth).toHaveBeenCalledTimes(1);
  expect(key).toHaveBeenCalledTimes(1);
  expect(remoteOAuth).not.toHaveBeenCalled();
  expect(remoteKey).not.toHaveBeenCalled();
});
