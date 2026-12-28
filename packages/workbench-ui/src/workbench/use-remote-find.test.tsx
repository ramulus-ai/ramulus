import {
  type ConversationSearchPage,
  type ConversationState,
  type HostClient,
  HostRequestError,
  type HostStore,
} from "@ramulus/client";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { setWindowInactive } from "./use-now.ts";
import { useRemoteFind } from "./use-remote-find.ts";

afterEach(() => {
  cleanup();
  setWindowInactive(false);
  vi.useRealTimers();
});

function page(ids: string[], offset = 0): ConversationSearchPage {
  return {
    agentId: "a",
    query: "needle",
    offset,
    totalItems: ids.length + offset,
    totalOccurrences: ids.length + offset,
    truncated: offset > 0,
    hits: ids.map((itemId) => ({
      turnId: "t",
      turnIndex: 1,
      itemId,
      kind: "agent_message",
      field: "assistant",
      matchCountInItem: 1,
      snippet: "needle",
      highlights: [[0, 6]],
      timestamp: 1,
    })),
  };
}

function setup(initial: ConversationSearchPage) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const search = vi.fn<NonNullable<HostClient["searchConversation"]>>().mockResolvedValue(initial);
  let conversation: ConversationState = {
    items: [],
    turns: [],
    status: "ready",
    error: null,
    seq: 1,
    hasMore: true,
    newestTurnIndex: 10,
  };
  const listeners = new Set<() => void>();
  const host = {
    client: { searchConversation: search },
    getConversation: () => conversation,
    subscribeConversation(id: string, listener: () => void) {
      expect(id).toBe("a");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostStore;
  const hook = renderHook(({ query, updatedAt }) => useRemoteFind(host, "a", query, "all", "grant", null, updatedAt), {
    initialProps: { query: "needle", updatedAt: 1 },
  });
  function update(change: Partial<ConversationState>) {
    conversation = { ...conversation, ...change };
    for (const listener of listeners) listener();
  }
  return { ...hook, update, search, listeners };
}

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

it("refreshes an empty remote result once for an append and a burst of same-sequence deltas", async () => {
  const { result, update, search, rerender, listeners } = setup(page([]));
  await tick(150);
  expect(result.current?.page?.total).toBe(0);
  search.mockResolvedValue(page(["new"]));
  const message = {
    id: "new",
    agentId: "a",
    turnId: "t",
    kind: "agent_message" as const,
    order: 1,
    createdAt: 1,
    text: "",
    streaming: true,
  };
  update({ seq: 2, items: [message] });
  for (let i = 0; i < 60; i++) {
    update({ items: [{ ...message, text: i === 59 ? "needle" : String(i) }] });
    await tick(10);
  }
  expect(search).toHaveBeenCalledOnce();
  await tick(250);
  expect(search).toHaveBeenCalledTimes(2);
  expect(search.mock.lastCall?.[2]?.page).toBe("first");
  expect(result.current?.page?.hits[0]?.entryId).toBe("new");
  update({ items: [] });
  rerender({ query: "", updatedAt: 1 });
  await tick(2000);
  expect(listeners.size).toBe(0);
  expect(search).toHaveBeenCalledTimes(2);
});

it("keeps the current hit during a refresh and gives a keyboard step priority over its stale response", async () => {
  const { result, update, search } = setup(page(["a", "b", "c"]));
  await tick(150);
  act(() => result.current?.step(1));
  let finish!: (value: ConversationSearchPage) => void;
  search.mockImplementationOnce(
    () =>
      new Promise<ConversationSearchPage>((resolve) => {
        finish = resolve;
      }),
  );
  update({ items: [] });
  await tick(250);
  const options = search.mock.lastCall?.[2];
  expect(options).toMatchObject({ page: "at", anchorItemId: "b" });
  expect(result.current?.status).toBe("ready");
  act(() => result.current?.step(1));
  expect(options?.signal?.aborted).toBe(true);
  await act(async () => finish(page(["b", "c"], 1)));
  expect(result.current?.page?.index).toBe(2);
  search.mockResolvedValue(page(["c", "d"], 2));
  await tick(250);
  expect(search.mock.lastCall?.[2]).toMatchObject({ page: "at", anchorItemId: "c" });
  expect(result.current?.page).toMatchObject({ offset: 2, index: 0, total: 4 });
  expect(result.current?.page?.hits[0]?.entryId).toBe("c");
});

it("bounds continuous updates, coalesces changes during a slow read and recovers a deleted anchor", async () => {
  const { result, update, search } = setup(page(["old"]));
  await tick(150);
  let finish!: (value: ConversationSearchPage) => void;
  search.mockImplementationOnce(
    () =>
      new Promise<ConversationSearchPage>((resolve) => {
        finish = resolve;
      }),
  );
  for (let i = 0; i < 20; i++) {
    update({ items: [] });
    await tick(100);
  }
  expect(search).toHaveBeenCalledTimes(2);
  search.mockRejectedValueOnce(new HostRequestError(409, "search_anchor_gone", "Deleted"));
  search.mockResolvedValue(page(["new"]));
  await act(async () => finish(page(["old"])));
  await tick(250);
  expect(search.mock.calls.map((call) => call[2]?.page)).toEqual(["first", "at", "at", "first"]);
  expect(result.current?.page?.hits[0]?.entryId).toBe("new");
});

it("retries an empty refresh and discards a late result after a query change", async () => {
  const { result, update, search, rerender } = setup(page([]));
  await tick(150);
  search.mockRejectedValueOnce(new HostRequestError(409, "conflict", "Busy"));
  update({ seq: 2 });
  await tick(250);
  expect(result.current?.status).toBe("error");
  let finish!: (value: ConversationSearchPage) => void;
  search.mockImplementationOnce(
    () =>
      new Promise<ConversationSearchPage>((resolve) => {
        finish = resolve;
      }),
  );
  act(() => result.current?.retry());
  const retry = search.mock.lastCall?.[2];
  expect(search).toHaveBeenCalledTimes(3);
  rerender({ query: "other", updatedAt: 1 });
  expect(retry?.signal?.aborted).toBe(true);
  await act(async () => finish(page(["stale"])));
  expect(result.current).toBeNull();
  await tick(150);
  expect(search.mock.lastCall?.[1]).toBe("other");
  expect(result.current?.page?.total).toBe(0);
});

it("retains a legacy hit by ID and falls back to a surviving hit when it disappears", async () => {
  const legacy = (ids: string[]) => {
    const { offset: _offset, ...response } = page(ids);
    return response;
  };
  const { result, update, search } = setup(legacy(["a", "b"]));
  await tick(150);
  act(() => result.current?.step(1));
  search.mockResolvedValue(legacy(["new", "a", "b"]));
  update({ seq: 2 });
  await tick(250);
  expect(result.current?.page?.index).toBe(2);
  search.mockResolvedValue(legacy(["a"]));
  update({ seq: 3 });
  await tick(250);
  expect(result.current?.page).toMatchObject({ index: 0, total: 1 });
});

it("revalidates a dirty page after reversing an in-flight boundary step", async () => {
  const { result, update, search } = setup(page(["b", "c"], 1));
  await tick(150);
  update({ seq: 2 });
  let finish!: (value: ConversationSearchPage) => void;
  search.mockImplementationOnce(
    () =>
      new Promise<ConversationSearchPage>((resolve) => {
        finish = resolve;
      }),
  );
  act(() => result.current?.step(-1));
  const boundary = search.mock.lastCall?.[2];
  expect(boundary).toMatchObject({ page: "before", anchorItemId: "b" });
  act(() => result.current?.step(1));
  expect(boundary?.signal?.aborted).toBe(true);
  await act(async () => finish(page(["a"])));
  search.mockResolvedValue(page(["b", "c", "d"], 1));
  await tick(250);
  expect(search.mock.lastCall?.[2]).toMatchObject({ page: "at", anchorItemId: "b" });
  expect(result.current?.page).toMatchObject({ index: 0, offset: 1, total: 4 });
});

it("ignores window paging, observes historical activity and resumes at the same hit after hiding", async () => {
  const { result, update, search, rerender, listeners } = setup(page(["a", "b"]));
  await tick(150);
  act(() => result.current?.step(1));
  update({ items: [], newestTurnIndex: 2, hasNewer: true });
  update({ loadingOlder: true });
  await tick(2000);
  expect(search).toHaveBeenCalledOnce();
  search.mockResolvedValue(page(["b", "c"], 1));
  rerender({ query: "needle", updatedAt: 2 });
  await tick(250);
  expect(search.mock.lastCall?.[2]?.anchorItemId).toBe("b");
  update({ seq: 2 });
  act(() => setWindowInactive(true));
  expect(listeners.size).toBe(0);
  await tick(2000);
  expect(search).toHaveBeenCalledTimes(2);
  await act(async () => setWindowInactive(false));
  expect(search).toHaveBeenCalledTimes(3);
  expect(search.mock.lastCall?.[2]?.anchorItemId).toBe("b");
  expect(result.current?.page?.hits[0]?.entryId).toBe("b");
});
