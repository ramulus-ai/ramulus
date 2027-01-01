import type { HostStore } from "@ramulus/client";
import { PLUGIN_HOME } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCompanionPluginWorkspace } from "../companion/plugin-workspace.ts";
import { ConnectionTag } from "../host/ConnectionControls.tsx";
import { HostContext } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import * as channel from "../plugins/channel.ts";
import { usePluginLaunchers } from "../plugins/WorkspacePlugins.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { openLibraryPluginCatalog, usePluginCommandWorkspace } from "../workbench/model/plugin-workspace.ts";
import { PluginsHome } from "./PluginViews.tsx";

afterEach(cleanup);

function directory(
  workspaces: { id: string; unavailable?: boolean; role?: "companion" }[],
  capabilities = ["read"],
  pairedEnabled = true,
  mobile?: "unpaired" | "paused",
) {
  const ui = createUiStore(null);
  ui.getState().set(() => ({
    dest: "plugins",
    ws: "b~same",
    filter: { "plugins:host": "paired", "library:sec": "plugins" },
  }));
  const source = (key: string, reference: string, name: string, local: boolean) => ({
    key,
    reference,
    name,
    local,
    enabled: local || pairedEnabled,
    connection: "live",
    host: { id: reference, dataEpoch: "1", compatibility: { features: ["plugins-v1"] } },
    capabilities: local ? null : capabilities,
  });
  const primary = source("local", "a", "Office", true);
  const remote = source("paired", "b", "Studio", false);
  const hostSources = mobile === "unpaired" ? [] : mobile ? [remote] : [primary, remote];
  // Leave the read pending so we can inspect where it went and when switching cancels it.
  const makeClient = () => ({
    plugins: {
      session: new AbortController().signal,
      editingSession: new AbortController().signal,
      list: vi.fn(
        (_id: string, _cursor: unknown, signal: AbortSignal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
      ),
    },
  });
  const local = makeClient(),
    paired = makeClient();
  const state = { host: primary.host, hostSources, workspaces, projects: [], agents: [], connection: "live" };
  const setActiveHostKeys = vi.fn();
  const host = {
    client: local,
    getState: () => state,
    subscribe: () => () => {},
    directory: {
      setActiveHostKeys,
      sourceForWorkspace: (id: string) => hostSources.find((s) => s.reference === id.split("~")[0]),
      clientForHost: (key: string) => (key === "local" ? local : paired),
    },
  } as unknown as HostStore;
  const api = {
    ui,
    host,
    go: vi.fn(),
    platform: mobile ? { kind: "mobile", remoteHosts: {} } : {},
    openSettings: vi.fn(),
    dests: { plugins: { Single: PluginsHome } },
  } as unknown as ShellApi;
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <UiContext.Provider value={ui}>
        <HostContext.Provider value={host}>
          <ShellContext.Provider value={api}>
            <OverlayProvider>
              <ConnectionTag />
              <PluginsHome />
              <OverlayLayer />
            </OverlayProvider>
          </ShellContext.Provider>
        </HostContext.Provider>
      </UiContext.Provider>
    </I18nProvider>,
  );
  return { view, api, primary, remote, local: local.plugins.list, paired: paired.plugins.list, setActiveHostKeys };
}

function commandWorkspace({ ui, host }: ShellApi) {
  return renderHook(() => usePluginCommandWorkspace("b~focused"), {
    wrapper: ({ children }) => (
      <UiContext.Provider value={ui}>
        <HostContext.Provider value={host}>{children}</HostContext.Provider>
      </UiContext.Provider>
    ),
  }).result;
}

it("offers reply plugins only to a live operator on a Host advertising a script loader", () => {
  const { api, primary, remote, local } = directory([
    { id: "a~same" },
    { id: "b~same" },
    { id: "a~private", role: "companion" },
  ]);
  const { result, rerender } = renderHook((id: string) => usePluginLaunchers(id), {
    initialProps: "a~same",
    wrapper: ({ children }) => (
      <I18nProvider i18n={createI18n("en")}>
        <HostContext.Provider value={api.host}>
          <OverlayProvider>{children}</OverlayProvider>
        </HostContext.Provider>
      </I18nProvider>
    ),
  });
  expect(result.current.replyTarget).toBeNull();
  expect(result.current.openChangePlugins).toBeTypeOf("function");
  primary.host.compatibility.features.push("plugin-script-loader-v1");
  rerender("a~same");
  expect(result.current.replyTarget?.address).toBe("a~same");
  for (const id of ["a~private", "a~companionfs_private", "companionfs_private"]) {
    rerender(id);
    expect(result.current.replyTarget).toBeNull();
    expect(result.current.openChangePlugins).toBeUndefined();
  }
  primary.connection = "offline";
  rerender("a~same");
  expect(result.current.replyTarget).toBeNull();
  remote.host.compatibility.features.push("plugin-script-loader-v1");
  rerender("b~same");
  expect(result.current.replyTarget).toBeNull();
  expect(local).not.toHaveBeenCalled();
});

it("makes no catalog requests from a regular client even with a plugin-capable Host", () => {
  const gate = vi.spyOn(channel, "pluginPreview", "get").mockReturnValue(false);
  try {
    const { local, paired } = directory([{ id: "a~same" }, { id: "b~same" }]);
    expect(local).not.toHaveBeenCalled();
    expect(paired).not.toHaveBeenCalled();
  } finally {
    gate.mockRestore();
  }
});

it("targets plugin commands at the selected Host only while in Plugins", async () => {
  const { api, view } = directory([{ id: "a~same" }, { id: "b~same" }, { id: "b~focused" }]);
  const commands = commandWorkspace(api);
  expect(commands.current).toBe("b~same");
  fireEvent.click(view.getByRole("button", { name: "Select Host" }));
  fireEvent.click(await view.findByRole("menuitemradio", { name: "Office" }));
  expect(commands.current).toBe("a~same");
  expect(api.ui.getState().ws).toBe("b~same");
  view.unmount();
  act(() => api.ui.getState().set(() => ({ dest: "companion" })));
  expect(commands.current).toBeNull();
  act(() => api.ui.getState().set(() => ({ dest: "workbench" })));
  expect(commands.current).toBe("b~focused");
});

it("offers pairing in Plugins on a fresh phone without a catalog read", () => {
  const { view, local, paired } = directory([], [], false, "unpaired");
  expect(view.getByText("Connect your computer Host")).toBeTruthy();
  expect(view.getByRole("button", { name: "Connect Host" })).toBeTruthy();
  expect(local).not.toHaveBeenCalled();
  expect(paired).not.toHaveBeenCalled();
});

it("keeps Companion actions on the owning Host, including borrowed tabs and project grants", () => {
  const { api, view, remote } = directory([]);
  view.unmount();
  const { host, ui } = api;
  const ref = { companionId: "b~companion-1", hostId: "b", dataEpoch: "1" };
  const companion = { ...ref, status: "active" };
  const defaults = { hostId: "b", defaultWorkspacePolicy: "deny_all" };
  Object.assign(host.directory!, {
    hostState: (key: string) => (key === "paired" ? { companionDefaults: defaults } : null),
  });
  Object.assign(host.getState(), {
    allCompanions: [companion],
    companionDefaults: { hostId: "a", defaultWorkspacePolicy: "all_workspaces" },
    companionConfigs: {
      [ref.companionId]: {
        ...companion,
        workspaceGrants: [{ scopeKind: "project", scopeId: "allowed", access: "workspace" }],
      },
    },
    workspaces: [
      { id: "a~same", projectId: "a~allowed" },
      { id: "b~same", projectId: "b~allowed" },
      { id: "b~secret", projectId: "b~allowed", role: "companion" },
      { id: "b~companionfs_companion-1", projectId: "b~allowed" },
      { id: "b~denied", projectId: "b~other" },
      { id: "b~old", projectId: "b~allowed", unavailable: true },
    ],
  });
  Object.assign(api.dests, { workbench: { tabs: { wsOf: (key: string) => key.split(":")[1] } } });
  ui.getState().set(() => ({ dest: "companion", selectedCompanionRef: ref, ws: "a~same" }));
  const { result, rerender } = renderHook((tab: string) => useCompanionPluginWorkspace(api, ref.companionId, tab), {
    initialProps: "companion-talk:b~companion-1",
    wrapper: ({ children }) => (
      <UiContext.Provider value={ui}>
        <HostContext.Provider value={host}>{children}</HostContext.Provider>
      </UiContext.Provider>
    ),
  });
  expect(result.current?.current?.ws.id).toBe("b~same");
  rerender("file:b~same:path");
  expect(result.current?.current?.ws.id).toBe("b~same");
  for (const tab of [
    "companion-memory:b~companion-1",
    "file:b~companionfs_companion-1:MEMORY.md",
    "file:a~same:path",
    "companion-workspace:b~companion-1|b~denied",
    "companion-workspace:b~companion-1|b~old",
  ]) {
    rerender(tab);
    expect(result.current).toBeNull();
  }
  remote.host.dataEpoch = "2";
  rerender("companion-talk:b~companion-1");
  expect(result.current).toBeNull();
});

it("keeps paused Hosts paired and opens connection settings from Plugins without a catalog read", () => {
  const { view, api, local, paired } = directory([{ id: "b~same" }], ["read"], false, "paused");
  expect(commandWorkspace(api).current).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Host & connections" }));
  expect(api.openSettings).toHaveBeenCalledWith("host");
  expect(local).not.toHaveBeenCalled();
  expect(paired).not.toHaveBeenCalled();
});

it("keeps the connection indicator on the catalog Host when the saved workspace Host is paused", () => {
  const { view, api, local, paired, setActiveHostKeys } = directory(
    [{ id: "a~same" }, { id: "b~same", unavailable: true }],
    ["read"],
    false,
  );
  expect(local.mock.calls[0]?.[0]).toBe("same");
  expect(paired).not.toHaveBeenCalled();
  expect(setActiveHostKeys).toHaveBeenLastCalledWith(["local"]);
  expect(view.container.querySelector(".conn-tag")).toBeNull();
  expect(api.ui.getState().ws).toBe("b~same");
});

it("uses the Library owner over a saved Host and preserves the Workbench workspace", () => {
  const { api, view, local, paired } = directory([{ id: "a~same" }, { id: "b~same" }]);
  expect(paired.mock.calls[0]?.[0]).toBe("same");
  expect(local).not.toHaveBeenCalled();
  act(() => openLibraryPluginCatalog(api, "a"));
  expect(api.go).toHaveBeenCalledWith("plugins");
  expect(view.getByRole("button", { name: "Select Host" }).textContent).toContain("Office");
  expect(api.ui.getState()).toMatchObject({
    ws: "b~same",
    filter: { "plugins:host": "local", "library:sec": "plugins" },
  });
  expect(paired.mock.calls[0]?.[2].aborted).toBe(true);
  expect(local.mock.calls[0]?.[0]).toBe("same");
});

it("skips an unavailable preferred workspace without crossing Hosts", () => {
  const { local, paired } = directory([{ id: "a~same" }, { id: "b~same", unavailable: true }, { id: "b~usable" }]);
  expect(local).not.toHaveBeenCalled();
  expect(paired.mock.calls[0]?.[0]).toBe("usable");
});

it("keeps the Host picker available and reserves workspace-free reads for the operator", async () => {
  const { view, api, local, paired } = directory([{ id: "b~same", unavailable: true }]);
  const commands = commandWorkspace(api);
  expect(commands.current).toBeNull();
  expect(view.getByText("No active workspaces yet")).toBeTruthy();
  expect(view.queryByText("Disconnected")).toBeNull();
  expect(paired).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Select Host" }));
  fireEvent.click(await view.findByRole("menuitemradio", { name: "Office" }));
  expect(local.mock.calls[0]?.[0]).toBe(PLUGIN_HOME);
  expect(commands.current).toBeNull();
  expect(paired).not.toHaveBeenCalled();
});

it("does not send a catalog read when the live device grant lacks read access", () => {
  const { view, api, paired } = directory([{ id: "b~same" }], []);
  expect(commandWorkspace(api).current).toBeNull();
  expect(view.getByText("This session doesn’t have permission for this action.")).toBeTruthy();
  expect(paired).not.toHaveBeenCalled();
});
