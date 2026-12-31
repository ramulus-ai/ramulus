import { HostRequestError, type HostStore } from "@ramulus/client";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostContext } from "../../host.tsx";
import { useConversationAccounts } from "./use-conversation-accounts.ts";

afterEach(cleanup);

function mount(ensureDeferredSnapshot: ReturnType<typeof vi.fn>, directory?: unknown) {
  const state = {
    host: { id: "local", dataEpoch: "one" },
    deferredSlicesHydrated: false,
    agentProfiles: [],
    vaultCredentials: [],
    executorBindings: [],
  };
  const host = {
    getState: () => state,
    subscribe: () => () => {},
    ensureDeferredSnapshot,
    directory,
  } as unknown as HostStore;
  const params = { key: "local", allowed: true, live: true };
  const hook = renderHook(
    ({ key, allowed, live }: typeof params) =>
      useConversationAccounts(host, "workspace", key, true, live ? "live" : "reconnecting", allowed),
    {
      initialProps: params,
      wrapper: ({ children }: { children: ReactNode }) => (
        <HostContext.Provider value={host}>{children}</HostContext.Provider>
      ),
    },
  );
  return { ...hook, params, state };
}

describe("deep-linked account projections", () => {
  it("reads only accounts on entry, retries failure and accepts a confirmed empty response", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const { result, rerender, params, state } = mount(read);
    expect(result.current.status).toBe("loading");
    expect(read).toHaveBeenCalledWith(undefined, ["accounts"]);
    await waitFor(() => expect(result.current.status).toBe("failed"));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.profiles).toEqual([]);
    rerender({ ...params, live: false });
    expect(result.current.status).toBe("offline");
    rerender(params);
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(3);
    state.deferredSlicesHydrated = true;
    rerender({ ...params, live: false });
    rerender(params);
    expect(result.current.status).toBe("ready");
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("keeps late results and cached credentials scoped, and discards a revoked view immediately", async () => {
    let rejectRead!: (error: Error) => void;
    const delayed = new Promise<void>((_, reject) => {
      rejectRead = reject;
    });
    const grouped = vi.fn();
    const load = vi.fn().mockReturnValue(delayed);
    const local = { host: { id: "local" }, deferredSlicesHydrated: false, vaultCredentials: [{ id: "local-only" }] };
    const remote = {
      host: { id: "other" },
      deferredSlicesHydrated: false,
      accountsHydrated: true,
      vaultCredentials: [{ id: "remote-only" }],
    };
    const { result, rerender, params } = mount(grouped, {
      sourceForWorkspace: () => undefined,
      hostState: (key: string) => (key === "local" ? local : remote),
      ensureHostAccounts: load,
    });
    expect(result.current.status).toBe("loading");
    expect(load).toHaveBeenCalledWith("local");
    const other = { ...params, key: "other" };
    rerender(other);
    expect(result.current.status).toBe("ready");
    expect(result.current.credentials).toEqual(remote.vaultCredentials);
    await act(async () => {
      rejectRead(new Error("late failure"));
      await Promise.resolve();
    });
    expect(result.current.status).toBe("ready");
    expect(result.current.credentials).toEqual(remote.vaultCredentials);
    rerender({ ...other, live: false });
    expect(result.current.credentials).toEqual(remote.vaultCredentials);
    rerender({ ...other, allowed: false });
    expect(result.current.status).toBe("forbidden");
    expect(result.current.credentials).toEqual([]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(grouped).not.toHaveBeenCalled();
  });

  it("accepts an empty scoped group while other slices are pending and never reads the aggregate", async () => {
    const grouped = vi.fn();
    const local = { accountsHydrated: false, deferredSlicesHydrated: false, agentProfiles: [] };
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async () => {
        local.accountsHydrated = true;
      });
    const { result, rerender, params } = mount(grouped, {
      sourceForWorkspace: () => undefined,
      hostState: () => local,
      ensureHostAccounts: load,
    });
    await waitFor(() => expect(result.current.status).toBe("failed"));
    await act(async () => result.current.retry());
    rerender(params);
    expect(result.current.status).toBe("ready");
    expect(result.current.profiles).toEqual([]);
    rerender({ ...params, live: false });
    rerender(params);
    expect(load).toHaveBeenCalledTimes(2);
    expect(grouped).not.toHaveBeenCalled();
  });

  it("separates refused access and unavailable directory reads from empty accounts", async () => {
    const denied = mount(vi.fn().mockRejectedValue(new HostRequestError(403, "forbidden", "forbidden")));
    await waitFor(() => expect(denied.result.current.status).toBe("forbidden"));
    denied.unmount();
    const empty = { deferredSlicesHydrated: false, agentProfiles: [], executorBindings: [], vaultCredentials: [] };
    const grouped = vi.fn().mockResolvedValue(undefined);
    const failed = mount(grouped, {
      sourceForWorkspace: () => undefined,
      hostState: () => empty,
    });
    await waitFor(() => expect(failed.result.current.status).toBe("failed"));
    expect(grouped).not.toHaveBeenCalled();
  });
});
