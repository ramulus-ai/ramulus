import type { HostStore } from "@ramulus/client";
import type { FileEntry } from "@ramulus/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, useLayoutEffect } from "react";
import { expect, it, vi } from "vitest";
import { HostContext } from "../host.tsx";
import { useComposerTriggers } from "../workbench/use-composer-triggers.ts";
import { useWorkspaceFileSearch, useWorkspaceFiles } from "./workspace-files.ts";

it("does not re-expose file candidates from another grant or a superseded in-flight read", async () => {
  const listeners = new Set<() => void>();
  let grantId = "one";
  let connection = "live";
  const index = (name: string) => ({
    files: [{ path: name, name, kind: "file", size: 1 } as FileEntry],
    limited: false,
  });
  let finish!: (data: ReturnType<typeof index>) => void;
  const read = vi.fn(async () => index(grantId));
  const host = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => ({ connection }),
    scopeForResource: () => ({ hostId: "h", dataEpoch: "a", grantId }),
    workspaceFiles: read,
    peekWorkspaceFiles: () => index("one"),
  } as unknown as HostStore;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <HostContext.Provider value={host}>{children}</HostContext.Provider>
  );
  const update = async () =>
    act(async () => {
      for (const listener of listeners) listener();
    });
  const { result, unmount } = renderHook(() => useWorkspaceFiles("w", true), { wrapper });
  await update();
  expect(result.current.files).toEqual(index("one").files);
  grantId = "two";
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await update();
  expect(result.current.files).toBeNull();
  grantId = "one";
  let finishReturn!: typeof finish;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishReturn = resolve;
      }),
  );
  await update();
  expect(result.current.files).toBeNull();
  await act(async () => finish(index("two")));
  expect(result.current.files).toBeNull();
  connection = "unauthorized";
  await update();
  await act(async () => {
    finishReturn(index("one"));
  });
  expect(result.current.files).toBeNull();
  grantId = "three";
  connection = "live";
  await update();
  expect(result.current.files).toEqual(index("three").files);
  unmount();
  expect(listeners.size).toBe(0);
});

it("retires invalidated files while @ is closed and shares the new list across eight open editors", async () => {
  const listeners = new Set<(ws: string, paths?: string[], sizes?: undefined, pathIndexChanged?: boolean) => void>();
  const index = (path: string) => ({
    files: [{ name: path, path, kind: "file", size: 1 } as FileEntry],
    limited: true,
    nextCursor: path,
  });
  const old = index("removed.ts");
  const fresh = index("created.ts");
  const normalize = vi.spyOn(fresh.files, "map");
  let finish!: (result: typeof fresh) => void;
  const pending = new Promise<typeof fresh>((resolve) => {
    finish = resolve;
  });
  let finishStale!: typeof finish;
  const superseded = new Promise<typeof fresh>((resolve) => {
    finishStale = resolve;
  });
  const read = vi.fn(() => Promise.resolve(old));
  const host = {
    subscribe: () => () => {},
    getState: () => ({ connection: "live" }),
    workspaceFiles: read,
    // SDK peeks may still return the old list while the next scan is running.
    peekWorkspaceFiles: () => old,
    subscribeWorkspaceFilesInvalidated(listener: Parameters<typeof listeners.add>[0]) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostStore;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <HostContext.Provider value={host}>{children}</HostContext.Provider>
  );
  const editors = Array.from({ length: 8 }, () =>
    renderHook(
      (open: boolean) => {
        const { files, nextCursor } = useWorkspaceFiles("w", open);
        const { flat } = useComposerTriggers({
          trigger: open ? { kind: "@", from: 1, to: 2, query: "", atStart: true } : null,
          t: (key) => key,
          workspaceId: "w",
          files,
          openFilePaths: new Set(),
          gitChangedFiles: [],
          allAgents: [],
          allExecutors: [],
          allWorkspaces: [],
          currentWsObj: undefined,
          slashCommands: [],
          exec: undefined,
          running: false,
          hasConversation: true,
          linkedControl: { perm: "ask", permLabel: "Ask" },
        });
        return { paths: flat.map((candidate) => candidate.ref), nextCursor };
      },
      { wrapper, initialProps: true as boolean },
    ),
  );
  try {
    await act(async () => {});
    const check = (path?: string) => {
      for (const editor of editors) {
        expect(editor.result.current).toEqual({ paths: path ? [path] : [], nextCursor: path });
      }
    };
    check("removed.ts");
    read.mockClear();
    act(() => {
      for (const notify of listeners) {
        notify("other");
        notify("w", undefined, undefined, false);
      }
    });
    check("removed.ts");
    for (const editor of editors) editor.rerender(false);
    act(() => {
      for (const notify of listeners) notify("w");
    });
    expect(read).not.toHaveBeenCalled();
    read.mockReturnValue(superseded);
    for (const editor of editors) editor.rerender(true);
    check();
    read.mockReturnValue(pending);
    act(() => {
      for (const notify of listeners) notify("w");
    });
    await act(async () => finishStale(old));
    check();
    await act(async () => finish(fresh));
    check("created.ts");
    expect(normalize).toHaveBeenCalledOnce();
  } finally {
    for (const editor of editors) editor.unmount();
    normalize.mockRestore();
  }
  expect(listeners.size).toBe(0);
});

it("stops sparse paging and retry completion when a same-grant generation retires before notification", async () => {
  let generation = "one";
  const index = { files: [], limited: true, nextCursor: "same" };
  const read = vi.fn(async () => index);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const page = vi.fn(async () => {
    await gate;
    return { files: [], truncated: true, scannedAt: 1, nextCursor: "next" };
  });
  const host = {
    subscribe: () => () => {},
    getState: () => ({ connection: "live" }),
    scopeForResource: () => ({ hostId: "h", dataEpoch: "e", grantId: "g", generation }),
    workspaceFiles: read,
    client: { workspaceTree: page },
  } as unknown as HostStore;
  const { result, rerender, unmount } = renderHook(() => useWorkspaceFileSearch("w", true, "tail"), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <HostContext.Provider value={host}>{children}</HostContext.Provider>
    ),
  });
  try {
    await waitFor(() => expect(result.current.more).toBeTruthy());
    const oldMore = result.current.more!;
    act(() => void oldMore());
    generation = "two";
    await act(async () => release());
    expect(page).toHaveBeenCalledOnce();
    await act(async () => rerender());
    await act(async () => oldMore());
    expect(page).toHaveBeenCalledOnce();
    expect(result.current.refreshing).toBe(false);
    expect(result.current.more).toBeTruthy();

    let finish!: () => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(index);
        }),
    );
    let retry!: Promise<boolean>;
    act(() => {
      retry = result.current.retry();
    });
    generation = "three";
    await act(async () => finish());
    await act(async () => rerender());
    await expect(retry).resolves.toBe(false);
  } finally {
    unmount();
  }
});

it("keeps a continuation started before the previous search's passive cleanup", async () => {
  const signals: AbortSignal[] = [];
  const host = {
    subscribe: () => () => {},
    getState: () => ({ connection: "live" }),
    workspaceFiles: async () => ({ files: [], limited: true, nextCursor: "more" }),
    client: {
      workspaceTree: async (_id: string, signal: AbortSignal) => {
        signals.push(signal);
        return { files: ["tail.ts"], scannedAt: 1, truncated: false };
      },
    },
  } as unknown as HostStore;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <HostContext.Provider value={host}>{children}</HostContext.Provider>
  );
  const { result, rerender, unmount } = renderHook(
    (query: string) => {
      const search = useWorkspaceFileSearch("w", true, query);
      const { more } = search;
      // Reproduce clicking Show more as soon as the new results are committed.
      useLayoutEffect(() => {
        if (query && !signals.length) void more?.();
      }, [query, more]);
      return search;
    },
    { wrapper, initialProps: "" },
  );
  await waitFor(() => expect(result.current.more).toBeTruthy());
  await act(async () => rerender("tail"));
  expect(signals.map((signal) => signal.aborted)).toEqual([false]);
  expect(result.current.matches.map((file) => file.path)).toEqual(["tail.ts"]);
  expect(result.current.refreshing).toBe(false);
  unmount();
});

it("bounds sparse reads per action, coalesces clicks and cancels on query change or dismissal", async () => {
  const signals: AbortSignal[] = [];
  const cursors: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = {
    subscribe: () => () => {},
    getState: () => ({ connection: "live" }),
    workspaceFiles: async () => ({ files: [], limited: true, nextCursor: "0" }),
    client: {
      workspaceTree: async (_ws: string, signal: AbortSignal, cursor: string) => {
        signals.push(signal);
        cursors.push(cursor);
        if (cursors.length > 8) await pending;
        return { files: [], scannedAt: 1, truncated: true, nextCursor: String(Number(cursor) + 1) };
      },
    },
  } as unknown as HostStore;
  const { result, rerender, unmount } = renderHook((query: string) => useWorkspaceFileSearch("w", !!query, query), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <HostContext.Provider value={host}>{children}</HostContext.Provider>
    ),
    initialProps: "tail",
  });
  try {
    await waitFor(() => expect(result.current.more).toBeTruthy());
    await act(async () => {
      const more = result.current.more!;
      await Promise.all([more(), more()]);
    });
    expect(cursors).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
    expect(result.current.limited).toBe(true);
    expect(result.current.refreshing).toBe(false);
    act(() => void result.current.more!());
    expect(cursors.at(-1)).toBe("8");
    expect(result.current.refreshing).toBe(true);
    rerender("next");
    expect(signals.at(-1)?.aborted).toBe(true);
    act(() => void result.current.more!());
    expect(cursors.at(-1)).toBe("0");
    rerender("");
    expect(signals.at(-1)?.aborted).toBe(true);
    await act(async () => release());
    expect(cursors).toHaveLength(10);
    expect(result.current.more).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.refreshing).toBe(false);
  } finally {
    release();
    unmount();
  }
});
