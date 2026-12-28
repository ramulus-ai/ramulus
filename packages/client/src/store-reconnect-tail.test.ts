import type { Conversation, HostEvent, Snapshot, StreamDelta } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHostClient, type HostClient, HostRequestError } from "./host-client.ts";
import { createHostStore, type HostStore, type HostStoreOptions } from "./store.ts";

const snapshot: Snapshot = {
  seq: 3,
  host: { id: "h", kind: "local", status: "online", name: "Host", version: "0.0.0", dataEpoch: "epoch" },
  agents: [],
  projects: [],
  workspaces: [],
  library: [],
  executors: [],
};
const tail = (agentId: string, text: string): Conversation => ({
  agentId,
  seq: 3,
  turns: [{ id: "turn", index: 1, agentId, status: "running", startedAt: 1, endedAt: null, message: null }],
  items: [
    { id: "reply", agentId, turnId: "turn", order: 1, createdAt: 1, kind: "agent_message", text, streaming: true },
  ],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let store: HostStore;
afterEach(() => {
  store.dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function start(options: HostStoreOptions = {}) {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", doc);
  const cursors: number[] = [];
  const conversation = vi.fn<HostClient["conversation"]>(async (id) => tail(id, "Hel"));
  const readSnapshot = vi.fn(async () => snapshot);
  const failures: Array<"network" | "handshake" | "expired"> = [];
  let send!: (event?: StreamDelta | HostEvent) => void;
  const client: HostClient = {
    ...createHostClient({
      baseUrl: "http://127.0.0.1",
      fetch: async () => {
        throw new Error("Unexpected request");
      },
    }),
    snapshot: readSnapshot,
    conversation,
    probeLiveness: async () => true,
    updateEventFocus: async () => {},
    async *observe(since, signal, open) {
      cursors.push(since);
      const failure = failures.shift();
      if (failure === "expired") throw new HostRequestError(410, "cursor_expired", "Cursor expired");
      if (failure === "network") throw new TypeError("Connection lost");
      open?.();
      if (failure === "handshake") return;
      while (!signal.aborted) {
        const packet = deferred<HostEvent | StreamDelta | undefined>();
        send = packet.resolve;
        const close = () => packet.resolve(undefined);
        signal.addEventListener("abort", close, { once: true });
        const event = await packet.promise;
        signal.removeEventListener("abort", close);
        if (!event) return;
        yield event;
      }
    },
  };
  store = createHostStore(client, { getProfile: () => "local", reconnectDelayMs: 10, ...options });
  store.setObservedAgents?.(["a"]);
  store.start();
  await advance();
  await store.loadConversation("a");
  conversation.mockClear().mockImplementation(async (id) => ({ ...tail(id, "Hello"), incremental: true }));
  const reconnect = async () => {
    send();
    await advance();
    expect(store.getState().connection).toBe("reconnecting");
    await advance(250);
    expect(store.getState().connection).toBe("live");
  };
  const visibility = (value: "visible" | "hidden") => {
    doc.visibilityState = value;
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return {
    conversation,
    cursors,
    readSnapshot,
    reconnect,
    visibility,
    send: (event?: StreamDelta | HostEvent) => send(event),
    failures,
  };
}

it("retires a warm remote read after the first stream attempt fails", async () => {
  const { conversation, cursors, failures } = await start({ getProfile: () => "lan" });
  store.suspend?.();
  conversation.mockResolvedValueOnce(tail("a", "Hel"));
  failures.push("network", "handshake");
  store.resume?.();
  await advance(500);
  expect(store.getState().connection).toBe("live");
  expect(cursors).toEqual([3, 3, 3, 3]);
  expect(conversation).toHaveBeenCalledTimes(2);
  expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hello").items);
});

it.each(["local", "lan"] as const)(
  "covers a hidden %s snapshot gap before sibling traffic advances the cursor",
  async (profile) => {
    const { conversation, readSnapshot, failures, visibility, send } = await start({ getProfile: () => profile });
    readSnapshot.mockResolvedValueOnce({ ...snapshot, seq: 6 });
    conversation.mockImplementation(async (id, options) => {
      if (options && "sinceSeq" in options && options.sinceSeq === 3)
        return { ...tail(id, "Hello"), seq: 6, incremental: true };
      return { agentId: id, seq: 7, unchanged: true, turns: [], items: [] };
    });
    visibility("hidden");
    failures.push("expired");
    send();
    await advance(500);
    expect(store.getState().connection).toBe("live");
    expect(readSnapshot).toHaveBeenCalledTimes(2);
    send({ type: "item.upserted", seq: 7, item: { ...tail("a", "sibling").items[0]!, id: "other", order: 2 } });
    await advance(100);
    visibility("visible");
    await advance(100);
    expect(store.getConversation?.("a")?.items[0]).toMatchObject({ id: "reply", text: "Hello" });
    expect(store.getConversation?.("a")?.items[1]).toMatchObject({ id: "other", text: "sibling" });
    expect(store.getState().seq).toBe(7);
  },
);

it("shows sibling events without skipping an unobserved snapshot gap when the tab returns", async () => {
  const { conversation, readSnapshot, failures, send } = await start();
  store.setObservedAgents?.([]);
  readSnapshot.mockResolvedValueOnce({ ...snapshot, seq: 6 });
  failures.push("expired");
  send();
  await advance(500);
  expect(store.getState().seq).toBe(6);
  expect(conversation).not.toHaveBeenCalled();
  const sibling = { ...tail("a", "sibling").items[0]!, id: "other", order: 2 };
  send({ type: "item.upserted", seq: 7, item: sibling });
  await advance(20);
  expect(store.getState().seq).toBe(7);
  expect(store.getConversation?.("a")?.items[1]).toEqual(sibling);
  conversation.mockResolvedValueOnce({ ...tail("a", "Hello"), seq: 7, incremental: true });
  store.setObservedAgents?.(["a"]);
  await advance();
  expect(conversation).toHaveBeenCalledExactlyOnceWith(
    "a",
    expect.objectContaining({ sinceSeq: 3, incremental: true }),
  );
  expect(store.getConversation?.("a")?.items).toEqual([...tail("a", "Hello").items, sibling]);
  expect(store.getConversation?.("a")?.seq).toBe(7);
});

it.each([true, false])("reads the final delta once after a pre-EOF tail settles (silent %s)", async (silent) => {
  const { conversation, cursors, reconnect } = await start();
  const stale = deferred<Conversation>();
  conversation.mockReturnValueOnce(stale.promise);
  const pending = store.loadConversation("a", { silent });
  await advance();
  expect(conversation).toHaveBeenCalledOnce();
  await reconnect();
  await reconnect();
  expect(conversation).toHaveBeenCalledOnce();
  stale.resolve({ agentId: "a", seq: 3, unchanged: true, turns: [], items: [] });
  await pending;
  await advance(60_000);
  expect(conversation).toHaveBeenCalledTimes(2);
  expect(conversation).toHaveBeenLastCalledWith("a", expect.objectContaining({ sinceSeq: 3, incremental: true }));
  expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hello").items);
  expect(store.getState().seq).toBe(3);
  expect(cursors).toEqual([3, 3, 3]);
});

it("recovers each observed running tail independently and skips idle, detached and unfocused views", async () => {
  const { conversation, reconnect } = await start({ getProfile: () => "lan" });
  store.setObservedAgents?.(["a", "b", "idle", "history"]);
  conversation.mockImplementation(async (id) =>
    id === "idle" ? { agentId: id, seq: 3, turns: [], items: [] } : { ...tail(id, "Hel"), hasNewer: id === "history" },
  );
  for (const id of ["b", "idle", "history", "other"]) await store.loadConversation(id);
  const stale = deferred<Conversation>();
  conversation
    .mockClear()
    .mockReturnValueOnce(stale.promise)
    .mockImplementation(async (id) => ({ ...tail(id, "Hello"), seq: 4, incremental: true }));
  const pending = store.loadConversation("a", { silent: true });
  await advance();
  await reconnect();
  expect(conversation.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  expect(store.getConversation?.("b")?.items).toEqual(tail("b", "Hello").items);
  stale.resolve({ ...tail("a", "Hel"), seq: 4, incremental: true });
  await pending;
  await advance(1_000);
  expect(conversation.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a"]);
  expect(conversation).toHaveBeenLastCalledWith("a", expect.objectContaining({ sinceSeq: 4, incremental: true }));
  expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hello").items);
  expect(store.getState().seq).toBe(3);
});

it("shares the GET scheduled by a live subscriber in the same turn as reconnect", async () => {
  const { conversation, reconnect } = await start();
  const off = store.subscribeTree?.(() => {
    if (store.getState().connection === "live") void store.loadConversation("a", { silent: true });
  });
  await reconnect();
  off?.();
  await advance(1_000);
  expect(conversation).toHaveBeenCalledOnce();
  expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hello").items);
});

it.each(["transient", "denied"])("handles a late %s failure of an explicit pre-EOF read", async (failure) => {
  const { conversation, reconnect } = await start();
  const release = deferred<void>();
  conversation.mockImplementationOnce(async () => {
    await release.promise;
    if (failure === "denied") throw new HostRequestError(403, "forbidden", "Access denied");
    throw new TypeError("Failed to fetch");
  });
  const pending = store.loadConversation("a");
  await advance();
  await reconnect();
  release.resolve();
  await pending;
  await advance(60_000);
  expect(conversation).toHaveBeenCalledTimes(failure === "denied" ? 1 : 2);
  if (failure === "denied") expect(store.getConversation?.("a")?.error).toBeTruthy();
  else expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hello").items);
});

it.each(["local", "lan"] as const)("recovers a buffered delta discarded on warm %s resume", async (profile) => {
  const { conversation, cursors, readSnapshot, visibility, send } = await start({ getProfile: () => profile });
  visibility("hidden");
  send({ type: "item.delta", agentId: "a", itemId: "reply", field: "text", offset: 3, delta: "lo" });
  await advance(1);
  store.suspend?.();
  expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hel").items);
  visibility("visible");
  store.resume?.();
  await advance(1_000);
  expect(conversation).toHaveBeenCalledOnce();
  expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hello").items);
  expect(readSnapshot).toHaveBeenCalledOnce();
  expect(cursors).toEqual([3, 3]);
});

it.each(["unobserve", "suspend", "dispose", "revoke", "hidden"])(
  "rechecks ownership and visibility before following a late GET (%s)",
  async (action) => {
    let current = true;
    const { conversation, reconnect, visibility } = await start({ isCurrentProjection: () => current });
    const stale = deferred<Conversation>();
    conversation.mockReturnValueOnce(stale.promise);
    const pending = store.loadConversation("a", { silent: true });
    await advance();
    await reconnect();
    if (action === "unobserve") store.setObservedAgents?.([]);
    if (action === "suspend") store.suspend?.();
    if (action === "dispose") store.dispose?.();
    if (action === "revoke") current = false;
    if (action === "hidden") visibility("hidden");
    stale.resolve(tail("a", "Hel"));
    await pending;
    await advance(1_000);
    expect(conversation).toHaveBeenCalledOnce();
    if (action === "hidden") {
      visibility("visible");
      await advance();
      expect(conversation).toHaveBeenCalledTimes(2);
      expect(store.getConversation?.("a")?.items).toEqual(tail("a", "Hello").items);
    }
  },
);
