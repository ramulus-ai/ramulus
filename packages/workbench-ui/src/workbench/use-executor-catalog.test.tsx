import { createHostStore, type HostState } from "@ramulus/client";
import type { ExecutorInfo, MagpieCatalog } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { magpieBinding, withMagpieModels } from "./use-account-catalog.ts";
import { useActiveExecutorCatalog } from "./use-executor-catalog.ts";
import { setWindowInactive } from "./use-now.ts";

afterEach(() => {
  cleanup();
  setWindowInactive(false);
  vi.useRealTimers();
});

const exec = {
  id: "codex",
  capabilities: { modelCatalog: true },
  readiness: {
    status: "ready",
    catalogExpiresAt: Date.now() + 86_400_000,
    models: [{ id: "demo", label: "Direct", efforts: ["high"], isDefault: true }],
  },
} as ExecutorInfo;
const route = (id: string) => [{ id, efforts: ["low"] }];
const binding = (credentialId: string) => ({ kind: "host_credential" as const, credentialId });
const state = {
  connection: "live",
  workspaces: [{ id: "ws", projectId: "pr" }],
  agents: [{ id: "chat", executor: "codex", workspaceId: "ws", authBindingOverride: binding("fixed") }],
  vaultCredentials: ["fixed", "default"].map((id) => ({
    id,
    kind: "custom_gateway",
    provider: "magpie",
    baseUrl: "http://localhost:3425/v1",
    configRevision: "one",
    verifyStatus: "ok",
  })),
  executorBindings: [{ executor: "codex", scope: { kind: "project", projectId: "pr" }, target: binding("default") }],
} as unknown as HostState;

describe("Foreground executor catalog", () => {
  it("reuses a foreground observation for five minutes across selection, focus and reconnect", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    let online = true;
    const refreshExecutorModels = vi.fn(async () => exec);
    const live = {
      ...store,
      refreshExecutorModels,
      getState: () => ({ ...state, connection: online ? ("live" as const) : ("reconnecting" as const) }),
    };
    vi.useFakeTimers();
    try {
      const hook = renderHook(({ selected, visible }) => useActiveExecutorCatalog(exec, visible, { selected }), {
        initialProps: { selected: false, visible: true },
        wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
      });
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(refreshExecutorModels).not.toHaveBeenCalled();
      const show = async (visible = true, selected = true) => {
        hook.rerender({ visible, selected });
        await act(() => vi.advanceTimersByTimeAsync(0));
      };
      await show();
      expect(refreshExecutorModels).toHaveBeenCalledWith("codex", undefined, "auto");
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      await show(true, false);
      await show();
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("online"));
      });
      expect(refreshExecutorModels).toHaveBeenCalledTimes(1);
      online = false;
      await show();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      online = true;
      await show();
      await act(() => vi.advanceTimersByTimeAsync(179_999));
      expect(refreshExecutorModels).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(refreshExecutorModels).toHaveBeenCalledTimes(2);
      online = false;
      await show();
      await act(() => vi.advanceTimersByTimeAsync(310_000));
      expect(refreshExecutorModels).toHaveBeenCalledTimes(2);
      online = true;
      await show();
      expect(refreshExecutorModels).toHaveBeenCalledTimes(3);
      await show(false);
      await act(() => vi.advanceTimersByTimeAsync(610_000));
      window.dispatchEvent(new Event("focus"));
      expect(refreshExecutorModels).toHaveBeenCalledTimes(3);
      hook.unmount();
    } finally {
      store.dispose?.();
      fixture.dispose();
    }
  });

  it("does not proactively replace static catalogs without a Host deadline", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    const refreshExecutorModels = vi.fn(async () => exec);
    const live = { ...store, refreshExecutorModels, getState: () => state };
    const readiness = { ...exec.readiness };
    delete readiness.catalogExpiresAt;
    vi.useFakeTimers();
    try {
      const hook = renderHook(
        () => useActiveExecutorCatalog({ ...exec, readiness }, true, { selected: true, menu: true }),
        {
          wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
        },
      );
      window.dispatchEvent(new Event("focus"));
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(refreshExecutorModels).not.toHaveBeenCalled();
      hook.unmount();
    } finally {
      store.dispose?.();
      fixture.dispose();
    }
  });

  it("follows the actual account and excludes retired, unavailable and unrelated bindings", () => {
    expect(magpieBinding(state, "codex", "ws")?.id).toBe("default");
    expect(magpieBinding(state, "codex", "ws", "chat")?.id).toBe("fixed");
    expect(magpieBinding(state, "codex", "ws", undefined, binding("fixed"))?.id).toBe("fixed");
    expect(
      magpieBinding(state, "codex", "ws", undefined, { ...binding("fixed"), expectedRevision: "old" }),
    ).toBeUndefined();
    expect(magpieBinding(state, "codex", "ws", undefined, null)).toBeUndefined();
    expect(magpieBinding(state, "codex", "ws", "retired")).toBeUndefined();
    expect(magpieBinding(state, "pi", "ws", undefined, binding("fixed"))).toBeUndefined();
    expect(magpieBinding(state, "codex", "elsewhere", "chat")).toBeUndefined();
  });

  it("keeps explicit IDs, maps native profiles and never mixes a workspace catalog into the executor", () => {
    for (const [id, prefix] of [
      ["codex", ""],
      ["claude", ""],
      ["kilo", "magpie/"],
      ["factory-droid", "custom:magpie/"],
      ["minimax-code", "custom_provider:magpie/"],
    ] as const) {
      const result = withMagpieModels({ ...exec, id }, [...route("auto/demo"), ...route("group/demo")]);
      expect(result.readiness.models.map((m) => m.id)).toEqual([`${prefix}auto/demo`, `${prefix}group/demo`]);
    }
    expect(withMagpieModels(exec, []).readiness.models).toEqual([]);
    expect(exec.readiness.models.map((m) => m.id)).toEqual(["demo"]);
  });

  it("shares warm reads with the composer and keeps the menu usable until the next result", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    const models = vi.fn(async (): Promise<MagpieCatalog> => route("group/first"));
    const live = { ...store, client: { ...fixture, magpie: { status: vi.fn(), models } }, getState: () => state };
    const options = { workspaceId: "ws", agentId: "chat" };
    vi.useFakeTimers();
    try {
      const hook = renderHook(
        (menu: boolean) => {
          const composer = useActiveExecutorCatalog(exec, true, { ...options, selected: true });
          const picker = useActiveExecutorCatalog(exec, menu, { ...options, menu });
          return { composer, picker };
        },
        {
          initialProps: true,
          wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
        },
      );
      const toggle = async (open: boolean) => {
        hook.rerender(open);
        await act(() => vi.advanceTimersByTimeAsync(0));
      };
      expect(hook.result.current.picker.loading).toBe(true);
      expect(hook.result.current.picker.exec?.readiness.models).toEqual([]);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(models).toHaveBeenCalledTimes(1);
      await toggle(false);
      await act(() => vi.advanceTimersByTimeAsync(14_999));
      await toggle(true);
      expect(models).toHaveBeenCalledTimes(1);
      await toggle(false);
      await act(() => vi.advanceTimersByTimeAsync(1));
      let resolve!: (routes: MagpieCatalog) => void;
      models.mockReturnValueOnce(
        new Promise<MagpieCatalog>((done) => {
          resolve = done;
        }),
      );
      await toggle(true);
      expect(models).toHaveBeenCalledTimes(2);
      expect(hook.result.current.picker.loading).toBe(false);
      expect(hook.result.current.picker.exec?.readiness.models[0]?.id).toBe("group/first");
      await toggle(false);
      await toggle(true);
      expect(models).toHaveBeenCalledTimes(2);
      await act(async () => resolve(route("group/new")));
      expect(hook.result.current.composer.exec?.readiness.models[0]?.id).toBe("group/new");
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await act(async () => setWindowInactive(true));
      await act(async () => setWindowInactive(false));
      await act(() => vi.advanceTimersByTimeAsync(13_999));
      expect(models).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(models).toHaveBeenCalledTimes(3);
      await toggle(false);
      // The original composer timer wakes at t=300s, 255s after the last menu check.
      await act(() => vi.advanceTimersByTimeAsync(299_999));
      expect(models).toHaveBeenCalledTimes(3);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(models).toHaveBeenCalledTimes(4);
      await toggle(true);
      await act(async () => {
        await hook.result.current.picker.refreshAccount?.();
      });
      expect(models).toHaveBeenCalledTimes(5);
      await act(async () => setWindowInactive(true));
      await act(() => vi.advanceTimersByTimeAsync(360_000));
      expect(models).toHaveBeenCalledTimes(5);
      await act(async () => setWindowInactive(false));
      expect(models).toHaveBeenCalledTimes(6);
      hook.unmount();
    } finally {
      store.dispose?.();
      fixture.dispose();
    }
  });

  it("checks a still-open menu every thirty seconds, keeps known data on outage and stops on close", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    const models = vi
      .fn(async (): Promise<MagpieCatalog> => route("group/new"))
      .mockResolvedValueOnce(route("auto/demo"))
      .mockRejectedValueOnce(new Error("offline"));
    const live = { ...store, client: { ...fixture, magpie: { status: vi.fn(), models } }, getState: () => state };
    vi.useFakeTimers();
    try {
      const hook = renderHook(
        () => useActiveExecutorCatalog(exec, true, { workspaceId: "ws", agentId: "chat", menu: true }),
        {
          wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
        },
      );
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(models).toHaveBeenCalledWith({ credentialId: "fixed", revision: "one" }, expect.any(AbortSignal));
      expect(hook.result.current.exec?.readiness.models[0]?.id).toBe("auto/demo");
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(hook.result.current.failed).toBe(true);
      expect(hook.result.current.backgroundFailed).toBe(true);
      expect(hook.result.current.exec?.readiness.models[0]?.id).toBe("auto/demo");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(models).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(hook.result.current.exec?.readiness.models[0]?.id).toBe("group/new");
      expect(hook.result.current.failed).toBe(false);
      models.mockRejectedValueOnce(new Error("offline"));
      await act(async () => {
        expect(await hook.result.current.refreshAccount?.()).toBe(false);
      });
      expect(hook.result.current.failed).toBe(true);
      expect(hook.result.current.backgroundFailed).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(hook.result.current.failed).toBe(false);
      models.mockRejectedValueOnce(Object.assign(new Error("revoked"), { status: 403 }));
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(hook.result.current.failed).toBe(true);
      expect(hook.result.current.exec?.readiness.models[0]?.id).toBe("demo");
      await act(async () => {
        await hook.result.current.refreshAccount?.();
      });
      expect(hook.result.current.failed).toBe(false);
      expect(hook.result.current.exec?.readiness.models[0]?.id).toBe("group/new");
      hook.unmount();
      await vi.advanceTimersByTimeAsync(60_000);
      window.dispatchEvent(new Event("focus"));
      expect(models).toHaveBeenCalledTimes(7);
    } finally {
      store.dispose?.();
      fixture.dispose();
    }
  });

  it("discards a late gateway response when a draft switches accounts", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    let finish!: (routes: MagpieCatalog) => void;
    const old = new Promise<MagpieCatalog>((resolve) => {
      finish = resolve;
    });
    const models = vi.fn(async () => route("new")).mockReturnValueOnce(old);
    const live = { ...store, client: { ...fixture, magpie: { status: vi.fn(), models } }, getState: () => state };
    try {
      const hook = renderHook(
        (id: string) =>
          useActiveExecutorCatalog(exec, true, { workspaceId: "ws", draftAuth: binding(id), selected: true }),
        {
          initialProps: "fixed",
          wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
        },
      );
      await act(async () => hook.rerender("default"));
      await act(async () => finish(route("retired")));
      expect(hook.result.current.exec?.readiness.models[0]?.id).toBe("new");
      expect(models).toHaveBeenCalledTimes(2);
      hook.unmount();
    } finally {
      store.dispose?.();
      fixture.dispose();
    }
  });
});
