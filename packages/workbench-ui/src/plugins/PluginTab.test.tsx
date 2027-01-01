import type { PluginCatalog, PluginInstallation } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayProvider } from "../ui/overlays.tsx";
import * as connection from "./connection.ts";
import { PluginTab } from "./PluginTab.tsx";
import * as views from "./PluginView.tsx";
import * as actions from "./ScriptActions.tsx";
import { openPluginTab, pluginTabKey } from "./tab.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup() {
  const command = vi.fn(async (_type: string, _body: unknown, commandId: string) => ({
    status: "accepted",
    commandId,
    result: { runId: "first", viewLease: "lease" },
  }));
  const target = {
    id: "one",
    workspaceId: "w",
    address: "source~w",
    online: true,
    operator: true,
    session: new AbortController().signal,
    sourceHost: { hostId: "host", dataEpoch: "epoch" },
    client: { command },
  } as unknown as connection.PluginTarget;
  const item: PluginInstallation = {
    workspaceId: "w",
    installationId: "copy",
    title: "Weekly activity",
    status: "active",
    tab: true,
    entry: "script",
    view: "open",
    actions: ["open", "export"],
    generation: 3,
    installedGeneration: 2,
    origin: "private",
    digest: "b".repeat(64),
  };
  const data: PluginCatalog = {
    canManage: true,
    items: [item],
    safeMode: { enabled: false, revision: 7 },
    seq: 1,
    cursor: null,
  };
  const api = { ui: createUiStore(null), openTab: vi.fn(), host: {} } as unknown as ShellApi;
  vi.spyOn(connection, "usePluginTarget").mockReturnValue(target);
  vi.spyOn(connection, "usePluginProjection").mockReturnValue({ data, offline: false, refresh: vi.fn() });
  vi.spyOn(actions, "ScriptActions").mockImplementation(({ initial }) => <span>{initial || "idle"}</span>);
  vi.spyOn(views, "PreviousPluginFrame").mockImplementation(({ runId }) => <span>previous {runId}</span>);
  const key = pluginTabKey(target, item)!;
  const element = (hidden = false) => (
    <StrictMode>
      <I18nProvider i18n={createI18n("en")}>
        <UiContext.Provider value={api.ui}>
          <ShellContext.Provider value={api}>
            <OverlayProvider>
              <TabVisibilityContext.Provider value={hidden}>
                <PluginTab tabKey={key} />
              </TabVisibilityContext.Provider>
            </OverlayProvider>
          </ShellContext.Provider>
        </UiContext.Provider>
      </I18nProvider>
    </StrictMode>
  );
  return { target, item, data, api, key, element, command };
}

it("only opens the chosen panel once, keeps the lease when parked and releases it on close", async () => {
  const { target, item, api, key, element, command } = setup();
  openPluginTab(api, target, item, 7);
  expect(api.openTab).toHaveBeenCalledWith(key, { dest: "workbench", forceWorkspace: true });
  const view = render(element());
  await view.findByText("first");
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.invoke",
    expect.objectContaining({
      workspaceId: "w",
      installationId: "copy",
      actionId: "open",
      generation: 3,
    }),
    expect.any(String),
  );
  view.rerender(element(true));
  expect(view.queryByText("first")).toBeNull();
  act(() => openPluginTab(api, target, item, 7));
  view.rerender(element());
  expect(view.getByText("first")).toBeTruthy();
  expect(command).toHaveBeenCalledOnce();
  view.unmount();
  await waitFor(() =>
    expect(command).toHaveBeenLastCalledWith(
      "plugin.view.release",
      { workspaceId: "w", lease: "lease", runId: "first" },
      expect.any(String),
    ),
  );
});

it("suspends controls on updates and retires the frame on disable or reinstall", async () => {
  const { target, item, data, api, key, element, command } = setup();
  openPluginTab(api, target, item, 7);
  const view = render(element());
  await view.findByText("first");
  data.items = [{ ...item, generation: 4, title: "Updated" }];
  view.rerender(element());
  expect(view.getByText("previous first")).toBeTruthy();
  expect(api.ui.getState().pluginTabs[key]?.title).toBe("Updated");
  data.items = [{ ...item, status: "disabled", generation: 5 }];
  view.rerender(element());
  expect(view.queryByText("previous first")).toBeNull();
  expect(api.ui.getState().pluginTabs[key]).toBeUndefined();
  data.items = [{ ...item, installedGeneration: 6, generation: 6 }];
  view.rerender(element());
  expect(view.queryByText("idle")).toBeNull();
  expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.invoke", "plugin.view.release"]);
});

it("never executes saved tabs, stale requests, selected-file views or a different Host", () => {
  const { target, item, data, api, element, command } = setup();
  const view = render(element());
  expect(view.getByText("idle")).toBeTruthy();
  act(() => openPluginTab(api, target, item, 6));
  act(() => openPluginTab(api, target, { ...item, generation: 4 }, 7));
  act(() => openPluginTab(api, target, { ...item, selectionActions: ["open"] }, 7));
  expect(view.getByText("idle")).toBeTruthy();
  data.safeMode = { enabled: true, revision: 8 };
  view.rerender(element());
  expect(view.queryByText("idle")).toBeNull();
  data.safeMode = { enabled: false, revision: 9 };
  target.sourceHost = { hostId: "host", dataEpoch: "replacement" };
  view.rerender(element());
  expect(view.queryByText("idle")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});
