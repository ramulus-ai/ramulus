import { createResourceCache, HostRequestError, type HostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useUnmanagedNativeSummary } from "../destinations/library/bring-in.ts";
import { useLibrarySectionCounts } from "../destinations/library/counts.ts";
import { useBuiltinSkills } from "../destinations/library/use-builtin-skills.ts";
import { HostProvider, useHostStore } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useDeviceAccess } from "./access.ts";
import { DevicePanel } from "./DevicePanel.tsx";

vi.mock("../destinations/library/shared.tsx", () => ({
  useLibrarySettings: () => ({}),
  useLibraryScope: () => ({ scopeWorkspaceId: null }),
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function fixture(client: Record<string, unknown>, extra = {}) {
  const state = { connection: "live", library: [], ...extra };
  const store = {
    client,
    getState: () => state,
    subscribe: () => () => {},
    resources: createResourceCache(),
  } as unknown as HostStore;
  return {
    store,
    wrapper: ({ children }: { children: ReactNode }) => <HostProvider store={store}>{children}</HostProvider>,
  };
}
it("watches source changes only for a directory and releases the subscription on unmount", () => {
  const inventory = vi.fn();
  const { store, wrapper } = fixture({ libraryNativeInventory: inventory });
  const listeners = new Set<() => void>();
  const subscribeTree = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  Object.assign(store, { subscribeTree });
  const local = renderHook(useHostStore, { wrapper });
  expect(local.result.current).toBe(store);
  expect(listeners.size).toBe(0);
  local.unmount();

  Object.assign(store, { directory: {} });
  const directory = renderHook(useHostStore, { wrapper });
  expect(listeners.size).toBe(1);
  const update = (local: boolean) =>
    act(() => {
      Object.assign(store.getState(), { hostSources: [{ local }] });
      for (const listener of listeners) listener();
    });
  update(false);
  expect(directory.result.current.client.libraryNativeInventory).toBeUndefined();
  update(true);
  expect(directory.result.current.client.libraryNativeInventory).toBe(inventory);
  directory.unmount();
  expect(listeners.size).toBe(0);
});

it("shares the allowed catalog without requesting or retrying operator resources on a paired device", async () => {
  const denied = vi.fn(async () => {
    throw new HostRequestError(403, "forbidden", "local operator");
  });
  const listSkills = vi.fn(async () => [
    ...Array.from({ length: 17 }, (_, n) => ({ name: `skill-${n}`, source: "builtin" })),
    { name: "managed", source: "library" },
  ]);
  const client = {
    deviceGrant: vi.fn(),
    libraryNativeInventory: denied,
    libraryPlugins: denied,
    libraryComposioStatus: denied,
    libraryEffective: vi.fn(),
    listSkills,
  };
  const { wrapper } = fixture(client);
  const { result } = renderHook(
    () => ({
      sidebar: useLibrarySectionCounts(),
      toolbar: useLibrarySectionCounts(),
      builtins: useBuiltinSkills({ visible: true }),
      summary: useUnmanagedNativeSummary(),
      store: useHostStore(),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.sidebar.skills?.builtin).toBe(17));
  expect(result.current.toolbar.skills?.total).toBe(17);
  expect(result.current.builtins).toHaveLength(17);
  expect(result.current.builtins.every((skill) => skill.source === "builtin")).toBe(true);
  act(() => result.current.store.resources.invalidate("library:skills"));
  expect(listSkills).toHaveBeenCalledOnce();
  act(() => result.current.store.resources.invalidate("library:builtinSkills"));
  await waitFor(() => expect(listSkills).toHaveBeenCalledTimes(2));
  expect(result.current.toolbar.plugins).toBeNull();
  expect(result.current.sidebar.connectors).toBeNull();
  expect(result.current.store.client.libraryEffective).toBe(client.libraryEffective);
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.summary.refresh();
  });
  await pending;
  expect(result.current.summary.error).toBeFalsy();
  expect(listSkills).toHaveBeenCalledTimes(2);
  expect(denied).not.toHaveBeenCalled();
  expect(client.libraryNativeInventory).toBe(denied);
});
it("keeps local inventory available, deduplicates subscribers and classifies permanent failures", async () => {
  const libraryNativeInventory = vi.fn(async () => ({ scannedAt: 1, items: [], plugins: [] }));
  const { wrapper } = fixture({ libraryNativeInventory });
  const { result } = renderHook(
    () => ({
      summary: useUnmanagedNativeSummary(),
      other: useUnmanagedNativeSummary(),
      problem: useHostResource(useHostStore(), "denied", async () => {
        throw new HostRequestError(403, "forbidden", "local operator");
      }),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.problem.error).toBeTruthy());
  expect(result.current.problem.retryable).toBe(false);
  expect(libraryNativeInventory).toHaveBeenCalledOnce();
});
it("scopes access to the selected Host and epoch, shares one grant and ignores a late response", async () => {
  let release!: (data: unknown) => void;
  const late = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  const trusted = { hostId: "a", dataEpoch: "current", expiresAt: Date.now() + 60_000, domains: ["defaults"] };
  const clients = {
    a: { deviceGrant: vi.fn(() => late) },
    b: { deviceGrant: vi.fn(async () => ({ management: trusted })) },
    c: { deviceGrant: vi.fn(async () => ({})) },
  };
  const { wrapper, store } = fixture(
    {},
    {
      hostSources: Object.keys(clients).map((key) => ({
        key,
        local: false,
        enabled: true,
        connection: "live",
        host: { id: key, dataEpoch: "current" },
      })),
    },
  );
  Object.assign(store, { directory: { clientForHost: (key: keyof typeof clients) => clients[key] } });
  const { result, rerender } = renderHook((id: string) => [useDeviceAccess(id), useDeviceAccess(id)], {
    wrapper,
    initialProps: "a",
  });
  rerender("b");
  await act(async () => {
    release({ management: trusted });
    await late;
  });
  expect(clients.a.deviceGrant).toHaveBeenCalledOnce();
  expect(clients.b.deviceGrant).toHaveBeenCalledOnce();
  expect(result.current[0]?.trust).toBeNull();
  rerender("c");
  await waitFor(() => expect(result.current[1]?.state).toBe("unsupported"));
  rerender("missing");
  expect(result.current[1]?.client).toBeUndefined();
});
it("clears management at expiry without granting a new session", async () => {
  vi.useFakeTimers();
  const deviceGrant = vi
    .fn()
    .mockResolvedValueOnce({ management: { expiresAt: Date.now() + 1500, domains: ["inventory"] } })
    .mockResolvedValue({ management: null });
  const { wrapper } = fixture({ deviceGrant });
  const { result } = renderHook(() => useDeviceAccess(), { wrapper });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(result.current.trust?.domains).toEqual(["inventory"]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(result.current.trust).toBeNull();
  expect(deviceGrant).toHaveBeenCalledTimes(2);
});

const tablet = { id: "tablet-id", name: "Tablet", scope: "full", capabilities: ["read", "operate"], management: null };

function showAccess(deviceGrant: ReturnType<typeof vi.fn>, extra = {}) {
  const deviceManagement = vi.fn();
  const { store, wrapper } = fixture({ deviceGrant, deviceManagement }, { host: { name: "Office" }, ...extra });
  const recheck = vi.fn();
  Object.assign(store, { recheck });
  const close = vi.fn();
  render(
    <I18nProvider i18n={createI18n("en")}>
      <DevicePanel focus="defaults" close={close} />
    </I18nProvider>,
    { wrapper },
  );
  return { close, deviceManagement, recheck };
}

it("shows the missing permission and rechecks defaults without opening a management session or applying changes", async () => {
  const deviceGrant = vi.fn().mockResolvedValue(tablet);
  const { close, deviceManagement } = showAccess(deviceGrant);
  expect(await screen.findByText("Skill defaults are read-only")).toBeTruthy();
  expect(screen.getByText(/each conversation/)).toBeTruthy();
  expect(screen.getByText("On Office")).toBeTruthy();
  expect(screen.getByText("Edit permissions for Tablet")).toBeTruthy();
  expect(screen.getByText("First enable “Host administration”.")).toBeTruthy();
  expect(screen.getByText(/Change built-in defaults and groups/)).toBeTruthy();
  const check = screen.getByRole("button", { name: "Check again" });
  fireEvent.click(check);
  expect(await screen.findByText(/Access is still limited/)).toBeTruthy();
  deviceGrant.mockResolvedValue({
    ...tablet,
    capabilities: [...tablet.capabilities, "admin"],
    management: { domains: ["defaults"], expiresAt: Date.now() + 60_000 },
  });
  fireEvent.click(check);
  expect(await screen.findByText("You can now edit skill defaults")).toBeTruthy();
  expect(deviceGrant).toHaveBeenCalledTimes(3);
  expect(deviceManagement).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).toHaveBeenCalledOnce();
});

it("distinguishes a new invitation from editing a device and does not promise conversation changes without operate", async () => {
  showAccess(vi.fn().mockResolvedValue({ ...tablet, capabilities: ["read"], scope: "selected_workspaces" }));
  expect(await screen.findByText("Pair Tablet again")).toBeTruthy();
  expect(screen.getByText(/Full access/)).toBeTruthy();
  expect(screen.queryByText(/each conversation|Edit permissions/)).toBeNull();
});

it("retries the selected offline Host without claiming a permission denial or probing its grant", async () => {
  const deviceGrant = vi.fn();
  const { recheck } = showAccess(deviceGrant, { connection: "reconnecting" });
  expect(screen.getByText("Disconnected from Office")).toBeTruthy();
  expect(screen.queryByText(/read-only|Authorized devices/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
  await waitFor(() => expect(recheck).toHaveBeenCalledOnce());
  expect(deviceGrant).not.toHaveBeenCalled();
});

it("keeps a rejected session separate from a dropped connection", () => {
  const deviceGrant = vi.fn();
  showAccess(deviceGrant, { connection: "unauthorized" });
  expect(screen.getByText("Access to Office has changed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Retry|Check again/ })).toBeNull();
  expect(deviceGrant).not.toHaveBeenCalled();
});

it("targets only the selected offline device connection and stops offering retries if the Host changes", async () => {
  const { store, wrapper } = fixture(
    {},
    {
      connection: "live",
      hostSources: ["a", "b"].map((key) => ({
        key,
        name: key,
        enabled: true,
        local: false,
        connection: "reconnecting",
      })),
    },
  );
  const recheck = vi.fn();
  Object.assign(store, { directory: { recheck } });
  const i18n = createI18n("en");
  const panel = (hostId: string) => (
    <I18nProvider i18n={i18n}>
      <DevicePanel hostId={hostId} close={vi.fn()} />
    </I18nProvider>
  );
  const { rerender } = render(panel("b"), { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
  await waitFor(() => expect(recheck).toHaveBeenCalledWith("b", { reason: "manual" }));
  rerender(panel("a"));
  expect(screen.getByText("You switched Hosts")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();
});

it("allows a failed permission read to recover, but does not retry a denial", async () => {
  const deviceGrant = vi
    .fn()
    .mockRejectedValueOnce(new Error("timeout"))
    .mockRejectedValue(new HostRequestError(403, "denied", ""));
  const { recheck } = showAccess(deviceGrant);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Access to Office has changed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Retry|Check again/ })).toBeNull();
  expect(deviceGrant).toHaveBeenCalledTimes(2);
  expect(recheck).not.toHaveBeenCalled();
});
