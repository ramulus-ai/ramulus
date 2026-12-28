// @vitest-environment happy-dom
import type { CompanionTurnTracePage, HostStore } from "@ramulus/client";
import type { CompanionTraceEntry } from "@ramulus/core";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { createTraceIndex, matchesTraceQuery, normalizeCompanionTraceEntries } from "./companion-trace.ts";
import { useCompanionTurnTrace } from "./use-companion.ts";

afterEach(cleanup);

function entry(seq: number) {
  return { seq, kind: "event", at: seq, summary: String(seq) };
}

function mount(initial: number | CompanionTurnTracePage["entries"], generation?: string) {
  const listeners = new Set<() => void>();
  const liveListeners = new Set<() => void>();
  let live: readonly CompanionTraceEntry[] = [];
  let authorized = true;
  let rows = typeof initial === "number" ? Array.from({ length: initial }, (_, i) => String(i)) : initial;
  let version = generation;
  const read = vi.fn(
    async (
      _id: string,
      turnId: string,
      { offset = 0, limit = 2 }: { offset?: number; limit?: number; signal?: AbortSignal; filter?: string },
    ): Promise<CompanionTurnTracePage> => ({
      turnId,
      ...(version ? { generation: version } : {}),
      entries: rows
        .slice(offset, offset + limit)
        .map((row) => (typeof row === "string" ? { type: "event", text: row } : row)),
      total: rows.length,
      hasMore: offset + limit < rows.length,
    }),
  );
  const store = {
    client: { companion: { turnTrace: read } },
    getState: () => ({ connection: authorized ? "live" : "unauthorized", companionLiveTraces: { t: live } }),
    subscribe: (callback: () => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    subscribeCompanion: (_id: string, callback: () => void) => {
      liveListeners.add(callback);
      return () => liveListeners.delete(callback);
    },
  } as unknown as HostStore;
  const notify = () =>
    act(() => {
      for (const listener of listeners) listener();
      for (const listener of liveListeners) listener();
    });
  const { result, rerender, unmount } = renderHook(
    ({ filter }) => useCompanionTurnTrace("c", "t", { pageSize: 2, filter }),
    {
      initialProps: { filter: "" },
      wrapper: ({ children }: { children: ReactNode }) => <HostProvider store={store}>{children}</HostProvider>,
    },
  );
  return {
    result,
    rerender,
    unmount,
    liveListeners,
    read,
    publish: (next: CompanionTraceEntry[]) => {
      live = next;
      notify();
    },
    replace: (next: string[] | CompanionTurnTracePage["entries"], nextVersion?: string) => {
      rows = next;
      version = nextVersion;
    },
    revoke: () => {
      authorized = false;
      notify();
    },
    more: () =>
      act(async () => {
        await result.current.loadMore();
      }),
    ready: () => waitFor(() => expect(result.current.loaded).toBe(2)),
  };
}

describe("Companion trace page recovery", () => {
  it.each(["v1", undefined])(
    "fills a missing delta from a persisted page without double counting the live tail (%s)",
    async (generation) => {
      const events = ["检查", "未", "通过"].map((text, seq) => ({
        seq,
        at: seq,
        kind: "text.delta",
        data: { type: "text.delta", key: "reply", text },
      }));
      const rows = events.map(({ at, data }) => ({ ts: at, ...data }));
      const ctx = mount(rows.slice(0, 1), generation);
      await waitFor(() => expect(ctx.result.current.loaded).toBe(1));
      const read = createTraceIndex();
      const project = () => read(ctx.result.current.pages, ctx.result.current.liveEntries);
      ctx.publish([events[2]!, events[0]!, events[2]!]);
      expect(ctx.result.current).toMatchObject({ total: 3, loaded: 1, hasMore: true });
      const split = project();
      expect(split.rows.map((row) => row.key)).toEqual(["0", "2"]);
      expect(split.normalized.steps.some((s) => matchesTraceQuery(s, "检查通过"))).toBe(false);
      ctx.publish([events[2]!, events[1]!, events[0]!, events[1]!]);
      expect(ctx.result.current.hasMore).toBe(false);
      expect(project().normalized).toEqual(normalizeCompanionTraceEntries(rows));
      ctx.publish([events[2]!]);
      expect(ctx.result.current.hasMore).toBe(true);
      expect(project().normalized).toEqual(split.normalized);
      ctx.replace(rows.slice(0, 2), generation);
      await ctx.more();
      expect(ctx.read.mock.calls.at(-1)?.[2].offset).toBe(generation ? 1 : 0);
      expect(ctx.result.current).toMatchObject({ total: 3, loaded: 2, hasMore: false });
      expect(project().normalized).toEqual(normalizeCompanionTraceEntries(rows));
      expect(project().rows.map((row) => row.key)).toEqual(["0", "1", "2"]);
    },
  );

  it("detaches the live reader for filtered pages and aborts a pending gap read on unmount", async () => {
    const ctx = mount(2, "v1");
    await ctx.ready();
    expect(ctx.liveListeners.size).toBe(1);
    ctx.rerender({ filter: "errors" });
    await ctx.ready();
    expect(ctx.liveListeners.size).toBe(0);
    ctx.rerender({ filter: "" });
    await ctx.ready();
    expect(ctx.liveListeners.size).toBe(1);
    ctx.publish([entry(3)]);
    expect(ctx.result.current.hasMore).toBe(true);
    let finish!: (page: CompanionTurnTracePage) => void;
    ctx.read.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let pending!: ReturnType<typeof ctx.result.current.loadMore>;
    act(() => {
      pending = ctx.result.current.loadMore();
    });
    const signal = ctx.read.mock.calls.at(-1)?.[2].signal;
    ctx.unmount();
    expect(ctx.liveListeners.size).toBe(0);
    expect(signal?.aborted).toBe(true);
    finish({ turnId: "t", generation: "v1", entries: [{ text: "late" }], total: 3, hasMore: false });
    expect(await pending).toBeNull();
  });

  it.each([
    ["same size", "v1", "v2", ["a", "b", "c", "d"]],
    ["smaller", "v1", "v2", ["a"]],
    ["legacy truncate", undefined, undefined, ["a"]],
    ["legacy boundary replacement", undefined, undefined, ["a", "b", "c", "d"]],
    ["downgrade", "v1", undefined, ["a", "b", "c", "d"]],
  ] as const)("resets the old prefix and live overlay on %s", async (_, before, after, rows) => {
    const ctx = mount(4, before);
    await ctx.ready();
    const old = ctx.result.current.owner;
    ctx.publish([entry(5)]);
    ctx.replace([...rows], after);
    await ctx.more();
    const state = ctx.result.current;
    expect(state.owner).not.toBe(old);
    expect(state.pages.flat().map((e) => e.text)).toEqual(rows.slice(0, 2));
    expect(state.total).toBe(rows.length);
    expect(state.loaded).toBe(Math.min(2, rows.length));
    expect(state.hasMore).toBe(rows.length > 2);
    expect(state.liveEntries).toHaveLength(0);
    expect(ctx.read.mock.calls.at(-1)?.[2].offset).toBe(0);
    if (rows.length > 2) {
      await ctx.more();
      expect(ctx.result.current.pages.flat().map((e) => e.text)).toEqual(rows);
    }
  });

  it.each(["v1", undefined])(
    "offers paginated fallback after 500 live events and deduplicates the overlap (%s)",
    async (version) => {
      const ctx = mount(2, version);
      await ctx.ready();
      const read = createTraceIndex();
      const project = () => read(ctx.result.current.pages, ctx.result.current.liveEntries);
      const all = Array.from({ length: 505 }, (_, i) => String(i));
      ctx.replace(all, version);
      ctx.publish(Array.from({ length: 500 }, (_, i) => entry(i + 2)));
      expect(ctx.result.current.hasMore).toBe(false);
      expect(project().rows).toHaveLength(502);
      ctx.publish(Array.from({ length: 500 }, (_, i) => entry(i + 5)));
      expect(ctx.result.current).toMatchObject({ hasMore: true, total: 505, loaded: 2 });
      expect(ctx.read).toHaveBeenCalledTimes(1);
      await ctx.more();
      expect(ctx.result.current.loaded).toBe(4);
      expect(project().rows[3]?.key).toBe("3");
      await ctx.more();
      expect(project().rows.map((row) => row.key)).toEqual(all);
      expect(ctx.result.current.loaded).toBe(6);
    },
  );

  it("detects a reconnect hole, clears stale pages before retry and rejects an old response after revocation", async () => {
    const ctx = mount(2, "a");
    await ctx.ready();
    ctx.publish([entry(2), entry(4)]);
    expect(ctx.result.current.hasMore).toBe(true);
    ctx.read
      .mockResolvedValueOnce({ turnId: "t", generation: "b", total: 1, hasMore: false, entries: [] })
      .mockRejectedValueOnce(new Error("offline"));
    await ctx.more();
    expect(ctx.result.current).toMatchObject({ pages: [], liveEntries: [], total: 0, loaded: 0, hasMore: false });
    expect(ctx.result.current.error).toBeTruthy();
    ctx.replace(["new", "next", "more"], "b");
    await act(async () => {
      await ctx.result.current.refresh();
    });
    expect(ctx.result.current.pages.flat()[0]?.text).toBe("new");
    let resolve!: (page: CompanionTurnTracePage) => void;
    const pending = new Promise<CompanionTurnTracePage>((accept) => {
      resolve = accept;
    });
    ctx.read.mockImplementationOnce(() => pending);
    let result: Promise<CompanionTurnTracePage | null> | undefined;
    act(() => {
      result = ctx.result.current.loadMore();
    });
    ctx.revoke();
    expect(ctx.liveListeners.size).toBe(0);
    expect(ctx.read.mock.calls.at(-1)?.[2].signal?.aborted).toBe(true);
    await act(async () => {
      resolve({ turnId: "t", generation: "b", entries: [{ text: "late" }], total: 3, hasMore: false });
      await result;
    });
    expect(ctx.result.current).toMatchObject({ pages: [], liveEntries: [], loaded: 0, total: 0, loading: false });
  });

  it("keeps paging available if another turn evicts the entire live buffer", async () => {
    const ctx = mount(2, "a");
    await ctx.ready();
    ctx.publish([entry(2), entry(3)]);
    expect(ctx.result.current.hasMore).toBe(false);
    ctx.publish([]);
    expect(ctx.result.current).toMatchObject({ total: 4, hasMore: true, loaded: 2 });
    ctx.replace(["0", "1", "2", "3"], "a");
    await ctx.more();
    expect(ctx.result.current).toMatchObject({ total: 4, hasMore: false, loaded: 4 });
  });

  it("keeps filtered offsets independent of the live suffix and restarts on filter change", async () => {
    const ctx = mount(4, "a");
    await ctx.ready();
    await ctx.more();
    ctx.publish([entry(500)]);
    ctx.rerender({ filter: "errors" });
    await ctx.ready();
    expect(ctx.result.current.liveEntries).toEqual([]);
    expect(ctx.result.current.total).toBe(4);
    expect(ctx.read.mock.calls.at(-1)?.[2]).toMatchObject({ filter: "errors", offset: 0 });
  });
});
