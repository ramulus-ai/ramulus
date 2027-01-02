import { HostRequestError, observePlugins } from "@ramulus/client";
import type { PluginCatalog, PluginChanges, PluginInstallation } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as channel from "./channel.ts";
import * as connection from "./connection.ts";
import { type PluginTarget, usePluginProjection } from "./connection.ts";
import { textActions } from "./text-actions.ts";
import { usePluginList } from "./WorkspacePlugins.tsx";

afterEach(cleanup);

it.each([
  [403, "permission_denied"],
  [404, "unavailable"],
  [409, "scope_changed"],
  [503, undefined],
] as const)(
  "distinguishes a rejected catalog read (%i) from transport loss and clears it on refresh",
  async (status, reason) => {
    const { target } = feed();
    const load = vi.fn(async () => ({ seq: 1 })).mockRejectedValueOnce(new HostRequestError(status, "test", "test"));
    const { result } = renderHook(() => usePluginProjection(target, "list", load, () => true));
    await act(async () => {});
    expect(result.current.data).toBeNull();
    expect(result.current.readFailure).toBe(reason);
    await act(async () => result.current.refresh());
    expect(result.current.readFailure).toBeUndefined();
    expect(result.current.offline).toBe(false);
    expect(result.current.data?.seq).toBe(1);
  },
);

function feed() {
  const session = new AbortController().signal;
  const pending: PluginChanges[] = [];
  let wake: (() => void) | undefined;
  const release = vi.fn();
  const events = async function* (_workspace: string, _seq: number, signal: AbortSignal) {
    signal.addEventListener(
      "abort",
      () => {
        release();
        wake?.();
      },
      { once: true },
    );
    while (!signal.aborted) {
      if (!pending.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      if (signal.aborted) return;
      yield pending.shift()!;
    }
  };
  const target = {
    id: "h",
    workspaceId: "w",
    session,
    online: true,
    api: { session, events },
  } as unknown as PluginTarget;
  return {
    target,
    release,
    notify(batch: PluginChanges) {
      pending.push(batch);
      wake?.();
    },
  };
}

function change(seq: number, reset = false): PluginChanges {
  return {
    seq,
    reset,
    events: reset
      ? []
      : [{ seq, resourceId: "one", workspaceId: "w", revision: 1, type: "plugin.run.changed", status: "succeeded" }],
  };
}

it("keeps controls paused across HTTP reads until the shared stream and its fresh snapshot recover", async () => {
  vi.useFakeTimers();
  try {
    const { target, notify } = feed();
    const events = target.api.events;
    let disconnect!: () => void;
    const lost = new Promise<void>((resolve) => {
      disconnect = resolve;
    });
    Object.assign(target.api, {
      events: vi.fn(events).mockImplementationOnce(async function* () {
        yield { seq: 1, reset: false, events: [] };
        await lost;
      }),
    });
    let slow!: (snapshot: { seq: number }) => void;
    let fresh!: (snapshot: { seq: number }) => void;
    const load = vi
      .fn()
      .mockResolvedValueOnce({ seq: 1 })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          slow = resolve;
        }),
      )
      .mockResolvedValueOnce({ seq: 2 })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          fresh = resolve;
        }),
      );
    const { result } = renderHook(() => usePluginProjection(target, "one", load, () => true));
    await act(async () => {});
    expect(result.current.offline).toBe(false);
    await act(async () => {
      result.current.refresh();
      disconnect();
    });
    expect(result.current.offline).toBe(true);
    await act(async () => slow({ seq: 1 }));
    expect(result.current.offline).toBe(true);
    await act(async () => result.current.refresh());
    expect(result.current.data?.seq).toBe(2);
    expect(result.current.offline).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      notify({ seq: 2, reset: false, events: [] });
    });
    expect(load).toHaveBeenCalledTimes(4);
    expect(result.current.offline).toBe(true);
    await act(async () => fresh({ seq: 3 }));
    expect(result.current.data?.seq).toBe(3);
    expect(result.current.offline).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

function pendingCatalog() {
  const { target, notify } = feed();
  const copy = (installationId: string): PluginInstallation => ({
    workspaceId: "w",
    installationId,
    title: "Format",
    origin: "private",
    generation: 1,
    status: "active",
    digest: "a".repeat(64),
    actions: ["format"],
    entry: "script",
    textActions: [{ actionId: "format", maxBytes: 120 }],
  });
  const first = copy("first");
  const second = copy("second");
  const catalog: PluginCatalog = {
    items: [first, second],
    canManage: true,
    safeMode: { enabled: false, revision: 1 },
    cursor: null,
    seq: 1,
  };
  let deliver!: (snapshot: PluginCatalog) => void;
  const pending = new Promise<PluginCatalog>((resolve) => {
    deliver = resolve;
  });
  const list = vi.fn().mockResolvedValueOnce(catalog).mockReturnValue(pending);
  Object.assign(target, { operator: true });
  Object.assign(target.api, { list });
  const scope = vi.spyOn(connection, "usePluginTarget").mockReturnValue(target);
  return { target, notify, first, second, catalog, list, deliver, scope };
}

it("reads past 500 installations and continues in bounded batches from the last visible cursor", async () => {
  const { first, catalog, list, scope } = pendingCatalog();
  let seq = 1;
  const id = (n: number) => String(n).padStart(4, "0");
  list.mockReset().mockImplementation(async (_workspace: string, cursor = "0") => {
    const start = Number(cursor);
    return {
      ...catalog,
      seq,
      items: Array.from({ length: 50 }, (_, index) => ({
        ...first,
        installationId: id(start + index + 1),
        generation: seq,
      })),
      cursor: start < 800 ? id(start + 50) : null,
    };
  });
  try {
    const { result } = renderHook(() => usePluginList("w"));
    await act(async () => {});
    expect(result.current.data?.items).toHaveLength(800);
    expect(list).toHaveBeenCalledTimes(16);
    await act(async () => result.current.loadMore?.());
    expect(list.mock.calls.slice(16).map((call) => call[1])).toEqual([undefined, "0800"]);
    expect(result.current.data?.items.at(-1)?.installationId).toBe("0850");
    expect(result.current.data?.items).toHaveLength(850);
    expect(result.current.loadMore).toBeUndefined();
    seq++;
    await act(async () => result.current.refresh());
    expect(result.current.data?.items[0]?.generation).toBe(2);
    expect(result.current.data?.items.at(-1)?.generation).toBe(2);
  } finally {
    scope.mockRestore();
  }
});

it.each([true, false])("only continues restricted catalogs on opted-in Nightly (remote %s)", async (remote) => {
  const { first, second, catalog, list, scope } = pendingCatalog();
  const store = vi.spyOn(channel, "storeBuild", "get").mockReturnValue(true);
  const optedIn = vi.spyOn(channel, "remotePluginBuild", "get").mockReturnValue(remote);
  list
    .mockReset()
    .mockResolvedValueOnce({ ...catalog, canManage: false, items: [first], cursor: "first" })
    .mockResolvedValueOnce({ ...catalog, canManage: false, items: [second] });
  try {
    const { result } = renderHook(() => usePluginList("w"));
    await act(async () => {});
    expect(list.mock.calls.map((call) => call[1])).toEqual(remote ? [undefined, "first"] : [undefined]);
    expect(result.current.data?.items).toEqual(remote ? [first, second] : [first]);
  } finally {
    optedIn.mockRestore();
    store.mockRestore();
    scope.mockRestore();
  }
});

it.each(["reset", "revoked"])("rechecks an opening panel behind the hub cursor, then retires on %s", async (kind) => {
  const { target, notify, catalog, list, deliver, scope } = pendingCatalog();
  const retire = vi.fn();
  // The hub received a newer event while the dialog was loading its catalog.
  const release = observePlugins(target.api, "w", 2, vi.fn());
  try {
    const { result } = renderHook(() => usePluginList("w", undefined, retire));
    await act(async () => {});
    expect(retire).not.toHaveBeenCalled();
    expect(result.current.data).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => deliver({ ...catalog, seq: 2 }));
    expect(result.current.data?.seq).toBe(2);
    await act(async () =>
      notify({
        seq: 3,
        reset: kind === "reset",
        events:
          kind === "reset"
            ? []
            : [
                {
                  seq: 3,
                  type: "plugin.access.changed",
                  workspaceId: "w",
                  resourceId: "workspace",
                  revision: 1,
                  status: "revoked",
                },
              ],
      }),
    );
    expect(retire).toHaveBeenCalledOnce();
    expect(result.current.data).toBeNull();
  } finally {
    release();
    scope.mockRestore();
  }
});

it("drops shared panels immediately but reloads the Android catalog once after a burst", async () => {
  vi.useFakeTimers();
  const { notify, catalog, list, deliver, scope } = pendingCatalog();
  const remote = vi.spyOn(channel, "remotePluginBuild", "get").mockReturnValue(true);
  const revoke = (seq: number) =>
    notify({
      seq,
      reset: false,
      events: [
        {
          type: "plugin.access.changed",
          workspaceId: "w",
          resourceId: "workspace",
          revision: 1,
          seq,
          status: "revoked",
        },
      ],
    });
  try {
    const { result, unmount } = renderHook(() => usePluginList("w"));
    await act(async () => {});
    expect(result.current.data?.items).toHaveLength(2);
    act(() => {
      result.current.refresh();
    });
    list.mockResolvedValue({ ...catalog, seq: 6, items: [] });
    await act(async () => revoke(2));
    expect(result.current.data).toBeNull();
    await act(async () => deliver(catalog));
    for (const seq of [3, 4, 5, 6]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
        revoke(seq);
      });
      expect(result.current.data).toBeNull();
      expect(list).toHaveBeenCalledTimes(2);
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(list).toHaveBeenCalledTimes(3);
    expect(result.current.data?.items).toEqual([]);
    await act(async () => revoke(7));
    unmount();
    await vi.advanceTimersByTimeAsync(250);
    expect(list).toHaveBeenCalledTimes(3);
  } finally {
    remote.mockRestore();
    scope.mockRestore();
    vi.useRealTimers();
  }
});

it("interrupts a repeated plugin cursor before exposing a partial management list", async () => {
  const { catalog, list, scope } = pendingCatalog();
  list.mockReset().mockResolvedValue({ ...catalog, cursor: "second" });
  try {
    const { result } = renderHook(() => usePluginList("w"));
    await act(async () => {});
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.current.data).toBeNull();
    expect(result.current.offline).toBe(true);
  } finally {
    scope.mockRestore();
  }
});

it.each(["disabled", "removed", "quarantined"] as const)(
  "withdraws a %s text action before the catalog refresh resolves and keeps the other copy",
  async (status) => {
    const { target, notify, first, second, catalog, list, deliver, scope } = pendingCatalog();
    try {
      const { result } = renderHook(() => usePluginList("w"));
      const actions = () => textActions(target, result.current.data!).map((a) => a.item.installationId);
      await act(async () => {});
      expect(actions()).toEqual(["first", "second"]);
      await act(async () =>
        notify({
          seq: 2,
          reset: false,
          events: [
            { type: "plugin.installation.changed", seq: 2, workspaceId: "w", resourceId: "first", revision: 2, status },
          ],
        }),
      );
      expect(list).toHaveBeenCalledTimes(2);
      expect(actions()).toEqual(["second"]);
      expect(result.current.data?.items).toEqual([second]);
      const items = status === "removed" ? [second] : [{ ...first, generation: 2, status }, second];
      await act(async () => deliver({ ...catalog, items, seq: 2 }));
      expect(result.current.data?.items).toEqual(items);
      expect(actions()).toEqual(["second"]);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      scope.mockRestore();
    }
  },
);

it.each([
  ["first", 2, true],
  ["first", 1, false],
  ["second", 2, false],
] as const)(
  "checks editor authority during a slow update to %s generation %i",
  async (resourceId, revision, suspend) => {
    const { notify, first, second, catalog, list, deliver, scope } = pendingCatalog();
    try {
      const { result } = renderHook(() => usePluginList("w", "first"));
      await act(async () => {});
      expect(result.current.data?.items).toEqual([first, second]);
      await act(async () =>
        notify({
          seq: 2,
          reset: false,
          events: [
            { type: "plugin.installation.changed", seq: 2, workspaceId: "w", resourceId, revision, status: "active" },
          ],
        }),
      );
      expect(list).toHaveBeenCalledTimes(2);
      expect(result.current.data === null).toBe(suspend);
      const items = catalog.items.map((item) =>
        item.installationId === resourceId ? { ...item, generation: revision } : item,
      );
      await act(async () => deliver({ ...catalog, seq: 2, items }));
      expect(result.current.data?.items).toEqual(items);
      expect(result.current.offline).toBe(false);
    } finally {
      scope.mockRestore();
    }
  },
);

it("removes retired controls immediately, even when a pending read ignores cancellation", async () => {
  const { target, notify, release } = feed();
  let deliver!: (snapshot: { seq: number }) => void;
  const load = vi
    .fn(async () => ({ seq: 1 }))
    .mockImplementationOnce(async () => ({ seq: 1 }))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
    );
  const { result } = renderHook(() =>
    usePluginProjection(target, "one", load, (batch) => (batch.seq === 3 ? "retire" : true)),
  );
  await act(async () => {});
  expect(result.current.data?.seq).toBe(1);
  await act(async () => notify(change(2)));
  await act(async () => notify(change(3)));
  expect(result.current.data).toBeNull();
  expect(release).toHaveBeenCalledOnce();
  await act(async () => deliver({ seq: 3 }));
  await act(async () => result.current.refresh());
  expect(result.current.data).toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
});

it.each(["covered", "newer", "manual", "reset", "revoked"] as const)(
  "coalesces in-flight reads without missing %s notifications",
  async (kind) => {
    const stream = feed();
    const { target } = stream;
    let deliver!: (value: { seq: number }) => void;
    const next = new Promise<{ seq: number }>((resolve) => {
      deliver = resolve;
    });
    const load = vi
      .fn()
      .mockResolvedValueOnce({ seq: 1 })
      .mockImplementationOnce(() => next)
      .mockResolvedValue({ seq: 4 });
    const { result, unmount } = renderHook(() => usePluginProjection(target, "one", load, () => true));
    await act(async () => {});
    expect(result.current.data?.seq).toBe(1);
    await act(async () => {
      result.current.refresh();
      stream.notify(change(2));
      if (kind === "newer") stream.notify(change(3));
      if (kind === "manual") result.current.refresh();
      if (kind === "reset") stream.notify(change(2, true));
      if (kind === "revoked")
        stream.notify({
          seq: 2,
          reset: false,
          events: [
            {
              workspaceId: "w",
              resourceId: "one",
              revision: 1,
              seq: 2,
              type: "plugin.access.changed",
              status: "revoked",
            },
          ],
        });
    });
    expect(load).toHaveBeenCalledTimes(2);
    if (kind === "reset" || kind === "revoked") expect(result.current.data).toBeNull();
    await act(async () => deliver({ seq: 2 }));
    expect(load).toHaveBeenCalledTimes(kind === "covered" ? 2 : 3);
    expect(result.current.data?.seq).toBe(kind === "covered" ? 2 : 4);
    unmount();
    expect(stream.release).toHaveBeenCalledOnce();
  },
);
