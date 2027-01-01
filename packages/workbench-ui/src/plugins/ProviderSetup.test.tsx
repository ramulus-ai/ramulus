import type { PluginInstallation } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import type { PluginTarget } from "./connection.ts";
import { ConnectProvider, createProviderAccount } from "./ProviderSetup.tsx";

afterEach(cleanup);

const baseUrl = "https://gateway.example.com/v1";
const item: PluginInstallation = {
  title: "Example",
  installationId: "provider",
  generation: 3,
  installedGeneration: 2,
  workspaceId: "w",
  digest: "a".repeat(64),
  origin: "private",
  status: "active",
  actions: ["open"],
  provider: { protocol: "openai", baseUrl, models: ["example-model"] },
};
function setup(current: PluginInstallation = item) {
  const create = vi.fn(async () => ({}));
  const verify = vi.fn();
  const details = vi.fn(async () => ({ installation: current }));
  const session = new AbortController();
  const target = {
    workspaceId: "w",
    address: "w",
    online: true,
    operator: true,
    session: session.signal,
    editingSession: new AbortController().signal,
    client: { baseUrl: "fixture://synthetic", vault: { create, verify } },
    api: { details, capabilities: async () => ({ features: ["provider-reviews"] }) },
  } as unknown as PluginTarget;
  return { target, create, verify, details, session };
}

it("requires explicit trust before accepting a dedicated key and never probes the provider on save", async () => {
  const { target, create, verify, details } = setup();
  const api = {
    platform: { kind: "desktop" },
    host: { getState: () => ({ host: { kind: "local" } }) },
  } as unknown as ShellApi;
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={api}>
        <OverlayProvider>
          <ConnectProvider item={item} target={target} disabled={false} />
          <OverlayLayer />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: "Add account · Example" }));
  expect(await view.findByText(baseUrl)).toBeTruthy();
  expect(view.queryByLabelText("API Key / Token")).toBeNull();
  expect(details).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("switch", { name: "I trust this service address" }));
  fireEvent.change(view.getByLabelText("API Key / Token"), { target: { value: "synthetic-key" } });
  fireEvent.click(view.getByRole("button", { name: "Add account" }));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(details).toHaveBeenCalledWith("w", "provider", expect.anything());
  expect(create).toHaveBeenCalledWith({
    label: "Example",
    kind: "custom_gateway",
    provider: "openai-compatible",
    baseUrl,
    secrets: { apiKey: "synthetic-key" },
    metadata: {
      pluginProviderId: "provider",
      pluginProviderGeneration: "2",
      pluginProviderUrl: baseUrl,
      pluginProviderProtocol: "openai",
    },
  });
  expect(verify).not.toHaveBeenCalled();
});

it("refuses stale or replaced plugin destinations before creating a Host account", async () => {
  for (const changes of [
    { status: "disabled" as const },
    { generation: 4 },
    { installedGeneration: 3 },
    { provider: { protocol: "openai" as const, baseUrl: "https://other.example.com" } },
    { provider: { protocol: "gemini" as const, baseUrl } },
  ]) {
    const { target, create } = setup({ ...item, ...changes });
    expect(await createProviderAccount({ item, target }, "Example", "synthetic-key")).toBe(false);
    expect(create).not.toHaveBeenCalled();
  }
  const { target, create, session } = setup();
  const pending = createProviderAccount({ item, target }, "Example", "synthetic-key");
  session.abort();
  expect(await pending).toBe(false);
  expect(create).not.toHaveBeenCalled();
});
