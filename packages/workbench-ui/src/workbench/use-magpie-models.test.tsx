import { createHostStore, type HostState } from "@ramulus/client";
import type { ExecutorInfo, MagpieCatalog } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { magpieBinding, useMagpieModels, withMagpieModels } from "./use-magpie-models.ts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const exec = {
  id: "codex",
  readiness: { models: [{ id: "demo", label: "Direct", efforts: ["high"], isDefault: true }] },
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

describe("Magpie picker", () => {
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

  it("checks on open and focus, updates a still-open menu, keeps known data on outage and stops on close", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    const models = vi
      .fn(async (): Promise<MagpieCatalog> => route("group/new"))
      .mockResolvedValueOnce(route("auto/demo"))
      .mockRejectedValueOnce(new Error("offline"));
    const live = { ...store, client: { ...fixture, magpie: { status: vi.fn(), models } }, getState: () => state };
    vi.useFakeTimers();
    try {
      const hook = renderHook(() => useMagpieModels(exec, "ws", "chat"), {
        wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
      });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(models).toHaveBeenCalledWith({ credentialId: "fixed", revision: "one" }, expect.any(AbortSignal));
      expect(hook.result.current.exec.readiness.models[0]?.id).toBe("auto/demo");
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(hook.result.current.failed).toBe(true);
      expect(hook.result.current.exec.readiness.models[0]?.id).toBe("auto/demo");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(hook.result.current.exec.readiness.models[0]?.id).toBe("group/new");
      expect(hook.result.current.failed).toBe(false);
      hook.unmount();
      await vi.advanceTimersByTimeAsync(60_000);
      window.dispatchEvent(new Event("focus"));
      expect(models).toHaveBeenCalledTimes(3);
    } finally {
      store.dispose?.();
      fixture.dispose();
    }
  });

  it("discards a late gateway response when a draft switches accounts", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    const old = Promise.withResolvers<MagpieCatalog>();
    const models = vi.fn(async () => route("new")).mockReturnValueOnce(old.promise);
    const live = { ...store, client: { ...fixture, magpie: { status: vi.fn(), models } }, getState: () => state };
    try {
      const hook = renderHook((id: string) => useMagpieModels(exec, "ws", undefined, binding(id)), {
        initialProps: "fixed",
        wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
      });
      await act(async () => hook.rerender("default"));
      await act(async () => old.resolve(route("retired")));
      expect(hook.result.current.exec.readiness.models[0]?.id).toBe("new");
      expect(models).toHaveBeenCalledTimes(2);
      hook.unmount();
    } finally {
      store.dispose?.();
      fixture.dispose();
    }
  });
});
