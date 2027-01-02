import {
  createHostClient,
  createHostStore,
  type HostClient,
  type HostSourceSummary,
  type HostState,
} from "@ramulus/client";
import {
  type CompanionRef,
  ComposioStatus,
  createDefaultCompanionInstanceConfig,
  toCompanionSummary,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CompanionTabRender } from "../destinations/companion-views.tsx";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { FormTierContext, ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext, useUi } from "../state/ui-store.ts";
import { CompanionCapabilitiesView } from "./CompanionCapabilitiesView.tsx";
import { CompanionPanel } from "./CompanionPanel.tsx";

afterEach(cleanup);

function source(id: string, local: boolean): HostSourceSummary {
  return {
    key: id,
    reference: encodeURIComponent(JSON.stringify([id, "epoch", local ? null : "grant"])),
    host: { id, dataEpoch: "epoch", name: id, kind: "local", status: "online", version: "1" },
    local,
    name: id,
    enabled: true,
    connection: "live",
    error: null,
    path: null,
    mode: "auto",
    capabilities: local ? null : ["admin", "operate"],
    authorization: null,
    observations: [],
    observedAt: null,
    paths: [],
  };
}

const local = source("local", true);
const paired = source("paired", false);
function config(owner: HostSourceSummary, id = "same-id") {
  return createDefaultCompanionInstanceConfig({
    hostId: owner.key,
    dataEpoch: "epoch",
    companionId: `${owner.reference}~${id}`,
    workspacePath: "/fixture",
    isPrimary: owner.local && id === "same-id",
  });
}
const first = config(local);
const other = config(local, "other");
const remote = config(paired);
const connectorDescription = "Connect to 100+ MCP services";
const connected = ComposioStatus.parse({
  connected: true,
  entryId: "connector",
  mode: "oauth",
  accountLabel: null,
  accountEmail: null,
  toolkits: [
    { slug: "mail", name: "Private Mail", category: "other", description: "", iconRef: "mail", status: "connected" },
  ],
});

function mount(read?: HostClient["libraryComposioStatus"], tabKey?: string) {
  const client = createHostClient({
    baseUrl: "https://host.invalid",
    fetch: async () => new Response(null, { status: 404 }),
  });
  if (read) client.libraryComposioStatus = read;
  else Reflect.deleteProperty(client, "libraryComposioStatus");
  client.libraryMcpHealth = async () => [];
  const base = createHostStore(client, { treeCacheKey: null });
  const configs = [first, other, remote];
  const state: HostState = {
    ...base.getState(),
    connection: "live",
    host: local.host,
    hostSources: [local, paired],
    companions: configs.map((c) => toCompanionSummary(c)),
    primaryCompanionId: first.companionId,
    companionConfigs: Object.fromEntries(configs.map((c) => [c.companionId, c])),
  };
  const host = {
    ...base,
    getState: () => state,
    loadCompanionConfig: async (id: string) => state.companionConfigs?.[id] ?? null,
  };
  const ui = createUiStore(null);
  const select = (ref: CompanionRef) => act(() => ui.getState().set(() => ({ selectedCompanionRef: ref })));
  select(first);
  const close = vi.fn();
  const dialog = vi.fn(
    (
      _render: (close: () => void) => ReactElement<{
        scope: { companionId: string };
        onConnected: (status: ComposioStatus) => void;
        onBrowseApps: () => void;
      }>,
    ) => close,
  );
  const api = {
    host,
    ui,
    go: vi.fn(),
    overlays: { dialog },
    platform: { kind: "web" },
    dests: { workbench: { Single: true } },
  } as unknown as ShellApi;
  function Tab() {
    const ref = useUi((s) => s.selectedCompanionRef);
    return <CompanionCapabilitiesView companionRef={ref} />;
  }
  render(
    <I18nProvider i18n={createI18n("en")}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <ShellContext.Provider value={api}>
            <FormTierContext.Provider value="wide">
              {tabKey ? (
                <CompanionTabRender tabKey={tabKey} paneId="main" />
              ) : (
                <>
                  <Tab />
                  <CompanionPanel tab="capabilities" />
                </>
              )}
            </FormTierContext.Provider>
          </ShellContext.Provider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  return { select, dialog, close, client, ui, go: api.go };
}

function expectNoAccount() {
  expect(screen.queryByText("Private Mail")).toBeNull();
  expect(screen.queryByText(/linked via Composio/)).toBeNull();
  expect(screen.queryAllByText("Connected")).toHaveLength(0);
  expect(screen.queryAllByRole("button", { name: /Open Connectors|Connect with Composio/ })).toHaveLength(0);
}

it("opens the Skills Market from either surface even without a Composio client", async () => {
  const { ui, go, select } = mount();
  select(other);
  const buttons = await screen.findAllByRole("button", { name: "Add Skill" });
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    fireEvent.click(button);
    expect(go).toHaveBeenCalledWith("library");
    expect(ui.getState().marketReturnCompanionId).toBe(other.companionId);
    expect(ui.getState().filter).toMatchObject({ "library:sec": "market", "library:marketKind": "skills" });
  }
  expect(go).toHaveBeenCalledTimes(2);
});

it("offers apps in place without signing in or redirecting to the Companion directory", async () => {
  const read = vi.fn().mockResolvedValue(connected);
  const { dialog, client } = mount(read);
  const oauth = vi.spyOn(client, "libraryComposioConnectOAuth");
  const refresh = vi
    .spyOn(client, "libraryComposioAppRefresh")
    .mockResolvedValue({ ...connected, toolkits: [{ ...connected.toolkits[0]!, name: "Updated mail" }] });
  const openButtons = await screen.findAllByRole("button", { name: "Open Connectors" });
  expect(screen.getByText("1 app linked via Composio")).toBeTruthy();
  expect(screen.queryByText(connectorDescription)).toBeNull();
  fireEvent.click(openButtons[0]!);
  expect(screen.getByText("Private Mail")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to capabilities" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Open Connectors" })[0]!);
  expect(dialog).not.toHaveBeenCalled();
  expect(oauth).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));
  await screen.findByText("Updated mail");
  expect(refresh).toHaveBeenCalledWith({ companionId: first.companionId });
  fireEvent.click(screen.getByRole("button", { name: "Back to capabilities" }));
  expect(screen.getByText("Updated mail")).toBeTruthy();
});

it("shows the Composio mark and MCP service description in both capability views before connecting", async () => {
  mount(vi.fn().mockResolvedValue({ ...connected, connected: false, toolkits: [] }));
  const shortcut = await screen.findByRole("button", { name: "Open Connectors" });
  expect(shortcut.getAttribute("aria-description")).toBe(connectorDescription);
  expect(screen.getAllByText(connectorDescription)).toHaveLength(2);
  expect(screen.getAllByText("Composio Connectors")).toHaveLength(2);
  expect(document.querySelectorAll("svg.companion-composio-mark[aria-hidden=true]")).toHaveLength(2);
});

it("continues to apps from the successful first login", async () => {
  const { dialog, close } = mount(vi.fn().mockResolvedValue({ ...connected, connected: false, toolkits: [] }));
  fireEvent.click(await screen.findByRole("button", { name: "Choose Apps to Connect" }));
  expect(dialog).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Back to capabilities" }));
  fireEvent.click(await screen.findByRole("button", { name: "Connect with Composio" }));
  const wizard = dialog.mock.calls[0]![0](close);
  act(() => {
    wizard.props.onConnected(connected);
    wizard.props.onBrowseApps();
  });
  expect(screen.getByRole("button", { name: "Back to capabilities" })).toBeTruthy();
  expect(screen.getByText("Private Mail")).toBeTruthy();
  expect(dialog).toHaveBeenCalledOnce();
});
it("shares the local read and clears both surfaces and the login dialog on a switch to a paired administrator", async () => {
  const read = vi.fn().mockResolvedValue({ ...connected, connected: false, toolkits: [] });
  const { select, dialog, close } = mount(read);
  fireEvent.click(await screen.findByRole("button", { name: "Connect with Composio" }));
  expect(read).toHaveBeenCalledWith({ companionId: first.companionId, refresh: false, signal: expect.anything() });
  const wizard = dialog.mock.calls[0]![0](close);
  expect(wizard.props.scope.companionId).toBe(first.companionId);
  select(remote);
  expect(close).toHaveBeenCalledOnce();
  expectNoAccount();
  expect(screen.getAllByText("Local only")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "Add Skill" })).toBeNull();
  act(() => wizard.props.onConnected(connected));
  expectNoAccount();
  expect(read).toHaveBeenCalledOnce();
  select(first);
  expectNoAccount();
  await screen.findByRole("button", { name: "Connect with Composio" });
  expect(screen.queryByText("Private Mail")).toBeNull();
  expect(screen.queryByText(/linked via Composio/)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not open the primary Host's connectors for a stale capability tab", async () => {
  const read = vi.fn().mockResolvedValue(connected);
  mount(read, "companion-capabilities:removed~same-id");
  await screen.findByRole("heading", { name: "Create your companion" });
  expectNoAccount();
  expect(read).not.toHaveBeenCalled();
});

it("shows an unavailable state when the client has no operator status API", () => {
  mount();
  expectNoAccount();
  expect(screen.getAllByText("Unavailable")).toHaveLength(2);
  expect(screen.getAllByText(connectorDescription)).toHaveLength(2);
});

it("discards late status and never falls back to the primary for a missing or stale selection", async () => {
  let finish!: (status: ComposioStatus) => void;
  const read = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<ComposioStatus>((resolve) => {
        finish = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error("status unavailable"));
  const { select } = mount(read);
  select(other);
  expect(read.mock.calls[0]![0].signal.aborted).toBe(true);
  await waitFor(() => expect(screen.getAllByText("Unavailable")).toHaveLength(2));
  await act(async () => finish(connected));
  expectNoAccount();
  select({ ...remote, companionId: "missing~same-id", dataEpoch: "old" });
  expectNoAccount();
  expect(read).toHaveBeenCalledTimes(2);
});

it("withholds actions while loading or when the connector is disabled on this Host", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...connected, offHere: true })
    .mockResolvedValueOnce({ ...connected, disabled: true });
  const { select } = mount(read);
  expectNoAccount();
  expect(screen.queryAllByText(connectorDescription)).toHaveLength(0);
  await waitFor(() => expect(screen.getAllByText("Unavailable")).toHaveLength(2));
  expectNoAccount();
  select(other);
  await waitFor(() => expect(screen.getAllByText("Unavailable")).toHaveLength(2));
  expectNoAccount();
});
