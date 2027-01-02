import {
  createHostStore,
  type HostClient,
  HostRequestError,
  type HostSourceSummary,
  type VaultClient,
} from "@ramulus/client";
import type { CloudHostDirectoryEntry, HostCredential, MagpieObservation } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { broadcastCloudAuthUpdated, setCloudDirectoryHostsSnapshot } from "../model/use-cloud-account.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { createUiStore, DESTS, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { MagpiePage, MagpieTopActions } from "./magpie/MagpieViews.tsx";
import { readMagpieOverview, remoteGateways } from "./magpie/magpie-bridge.ts";
import { magpieDestination } from "./magpie.tsx";

const i18n = createI18n("en");
const observation: MagpieObservation = {
  state: "healthy",
  version: "1.2.3",
  endpoint: "http://127.0.0.1:3425",
  sync: { state: "off", provider: null },
  canOpen: true,
};
const credential: HostCredential = {
  id: "cred",
  referenceVersion: "a".repeat(64),
  label: "Studio",
  kind: "custom_gateway",
  provider: "magpie",
  hint: "hidden",
  baseUrl: "https://studio.example/v1",
  region: null,
  headerNames: [],
  verifyStatus: "ok",
  lastVerifiedAt: 1,
  usedBy: [],
  createdAt: 1,
  updatedAt: 1,
};

function mount(hidden = false, embed = false, initial: MagpieObservation["state"] = "healthy", account = false) {
  const base = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(base, { treeCacheKey: null });
  const ui = createUiStore(null);
  const sources = ["office", "home"].map(
    (key, index): HostSourceSummary => ({
      host: null,
      path: null,
      paths: [],
      mode: "auto",
      observations: [],
      observedAt: null,
      authorization: index ? { device: "test", expiresAt: Date.now() + 600_000, scope: "full", workspaces: 1 } : null,
      error: null,
      key,
      reference: key,
      name: key,
      enabled: true,
      local: !index,
      connection: "live",
      capabilities: ["read", "admin"],
    }),
  );
  const homeStatus = vi.fn(
    async (): Promise<MagpieObservation> => ({ ...observation, canOpen: false, endpoint: null, state: "missing" }),
  );
  const officeStatus = vi.fn(async (): Promise<MagpieObservation> => ({ ...observation, canEmbed: embed }));
  officeStatus.mockResolvedValueOnce({ ...observation, canEmbed: embed, state: initial });
  const create = vi.fn(async () => credential);
  const verify = vi.fn<VaultClient["verify"]>(async () => ({
    status: "ok",
    ok: true,
    message: "",
    models: [],
    checkedAt: 0,
  }));
  const remove = vi.fn(async () => {});
  const open = vi.fn(async () => ({ state: "requested" as const, guide: null }));
  const officeCreate = vi.fn();
  const vault = { create, verify, remove } as unknown as VaultClient;
  const homeWeb = vi.fn(async () => ({ id: crypto.randomUUID(), bundle: "other", boot: "other" }));
  const homeRequest = vi.fn();
  const home = { ...base, magpie: { status: homeStatus, web: homeWeb, request: homeRequest }, vault };
  const web = vi.fn(async () => ({ id: crypto.randomUUID(), bundle: "bundle", boot: "boot" }));
  const request = vi.fn();
  const office = {
    ...base,
    magpie: { status: officeStatus, handoff: open, ...(embed && { web, request }) },
    vault: { ...vault, create: officeCreate },
  };
  const state = { ...store.getState(), hostSources: sources, connection: "live" as const, magpieHostKey: "office" };
  const remoteState = { ...state, vaultCredentials: [credential] };
  const directory = {
    clientForHost: (key: string) => (key === "office" ? office : key === "home" ? home : undefined),
    hostState: (key: string) => (key === "office" ? state : remoteState),
  };
  Object.assign(store, { directory, getState: () => state });
  const openSettings = vi.fn();
  const pairCloudHost = vi.fn(async (entry: CloudHostDirectoryEntry) => {
    const remote: HostSourceSummary = {
      ...sources[1]!,
      enabled: true,
      key: entry.hostId,
      name: entry.name,
      publicKey: entry.hostPublicKey,
      host: {
        id: entry.hostId,
        name: entry.name,
        dataEpoch: entry.dataEpoch,
        status: "online",
        version: "1",
        kind: "remote",
      },
    };
    sources.push(remote);
    return remote.key;
  });
  if (account) {
    sources[1]!.key = "elsewhere";
    sources[1]!.enabled = false;
  }

  function Inner() {
    const api = createShellApi({
      ui,
      host: store,
      overlays: useOverlays(),
      platform: {
        kind: "desktop",
        ...(account && {
          remoteHosts: {
            inspect: vi.fn(),
            pair: vi.fn(),
            pending: () => null,
            pendingRotation: () => null,
            resume: vi.fn(),
            discardPending: vi.fn(),
            rotate: vi.fn(),
            pairCloudHost,
          },
        }),
      },
      dests: { workbench: workbenchDest(), magpie: magpieDestination } as ShellApi["dests"],
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={{ ...api, openSettings }}>
        <TabVisibilityContext.Provider value={hidden}>
          <MagpieTopActions />
          <MagpiePage />
        </TabVisibilityContext.Provider>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  const pick = async (key: string) => {
    fireEvent.click(document.querySelector(".hostpick")!);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(key) }));
  };
  return {
    base,
    pairCloudHost,
    store,
    ui,
    officeStatus,
    web,
    request,
    homeStatus,
    homeWeb,
    homeRequest,
    create,
    officeCreate,
    open,
    openSettings,
    verify,
    remove,
    pick,
    sources,
  };
}

afterEach(cleanup);

async function attachSyncFrame() {
  const frame = (await screen.findByTitle("Magpie")) as HTMLIFrameElement;
  const channel = frame.getAttribute("srcdoc")?.match(/data-channel="([^"]+)"/)?.[1];
  const postMessage = vi.fn();
  const port = { postMessage, close: vi.fn() } as unknown as MessagePort;
  window.dispatchEvent(
    new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: channel, ports: [port] }),
  );
  await waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
  const send = (data: unknown) => port.onmessage?.(new MessageEvent("message", { data }));
  send({ loaded: true });
  const setup = await screen.findByRole("button", { name: "Set up sync" });
  postMessage.mockClear();
  return { postMessage, setup, send, frame };
}

const synced: MagpieObservation = { ...observation, canEmbed: true, sync: { state: "synced", provider: "WebDAV" } };
const sealed = { status: 200, base64: btoa(JSON.stringify({ text: "magpie-sync:demo_only" })) };

function publishDirectory(online = true, owner = "test-user") {
  const now = Date.now();
  const entry: CloudHostDirectoryEntry = {
    hostId: "home",
    hostPublicKey: "K".repeat(43),
    dataEpoch: "test-epoch",
    name: "Studio Mac",
    platform: "darwin",
    version: "1.0.0",
    online,
    boundAt: now,
    lastSeenAt: now,
    relayEdge: null,
    routes: [{ kind: "lan", origin: "http://192.168.1.5:14317" }],
  };
  broadcastCloudAuthUpdated({
    session: {
      accessToken: "test-access-token",
      refreshToken: "test-refresh-token",
      expiresAt: now + 3600000,
      user: {
        id: "test-user",
        email: "test@example.com",
        emailVerified: true,
        displayName: "Test",
        avatarUrl: null,
        plan: "pro",
        createdAt: now,
      },
      entitlementsJwt: "test.payload.signature",
      entitlements: {
        accountId: "test-user",
        plan: "pro",
        relayTier: "pro",
        relayDailyFrameLimit: 1000,
        maxOnlineHosts: 5,
        computerLiveRelay: true,
        largeMediaRelay: true,
        cloudSync: true,
        hostedSandbox: true,
        maxCloudSandboxes: 1,
        issuedAt: now,
        expiresAt: now + 86400000,
        offlineGraceMs: 86400000,
      },
    },
  });
  setCloudDirectoryHostsSnapshot(
    [entry, { ...entry, hostId: "office", name: "Local" }, { ...entry, hostId: "elsewhere", name: "Disabled" }],
    null,
    owner,
  );
  return entry;
}

describe("Ramulus Account in Magpie", () => {
  afterEach(() => broadcastCloudAuthUpdated({ session: null }));

  it("connects with the account before offering the independently confirmed setup", async () => {
    const entry = publishDirectory();
    const h = mount(false, true, "healthy", true);
    try {
      h.homeStatus.mockResolvedValue(synced);
      h.homeRequest.mockResolvedValue(sealed);
      const { setup, postMessage } = await attachSyncFrame();
      fireEvent.click(setup);
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getAllByRole("radio")).toHaveLength(1);
      expect(dialog.getByRole("radio", { name: /Studio Mac/ }).getAttribute("aria-checked")).toBe("true");
      expect(dialog.getByText(translate(i18n, "magpie.connectHint"))).toBeTruthy();
      expect(h.pairCloudHost).not.toHaveBeenCalled();
      expect(h.homeStatus).not.toHaveBeenCalled();
      fireEvent.click(dialog.getByText("Connect"));
      await dialog.findByText("WebDAV · Synced");
      expect(dialog.queryByText("Disabled")).toBeNull();
      expect(h.pairCloudHost).toHaveBeenCalledWith(entry, "test-access-token", expect.any(String));
      expect(h.homeRequest).not.toHaveBeenCalled();
      fireEvent.click(dialog.getByText("Use setup"));
      await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ openSync: true, setup: "magpie-sync:demo_only" }));
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("only offers a recheck when offline and withdraws the account listing at sign-out", async () => {
    publishDirectory(false);
    const h = mount(false, true, "healthy", true);
    try {
      fireEvent.click((await attachSyncFrame()).setup);
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByText("Check again")).toBeTruthy();
      expect(dialog.queryByText("Connect")).toBeNull();
      act(() => broadcastCloudAuthUpdated({ session: null }));
      expect(dialog.queryByText("Studio Mac")).toBeNull();
      expect(dialog.getByText(translate(i18n, "cloudLifecycle.changed"))).toBeTruthy();
      expect(h.pairCloudHost).not.toHaveBeenCalled();
      expect(h.homeStatus).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("discards setup if the account changes during export", async () => {
    publishDirectory();
    const h = mount(false, true, "healthy", true);
    try {
      h.homeStatus.mockResolvedValue(synced);
      h.homeRequest.mockImplementationOnce(async () => {
        broadcastCloudAuthUpdated({ session: null });
        return sealed;
      });
      const { setup, postMessage } = await attachSyncFrame();
      fireEvent.click(setup);
      const dialog = within(await screen.findByRole("dialog"));
      fireEvent.click(dialog.getByText("Connect"));
      await dialog.findByText("WebDAV · Synced");
      fireEvent.click(dialog.getByText("Use setup"));
      await dialog.findByText(translate(i18n, "cloudLifecycle.changed"));
      expect(h.homeRequest).toHaveBeenCalledOnce();
      expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ openSync: true }));
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("ignores another account's directory", async () => {
    publishDirectory(true, "someone-else");
    const h = mount(false, true, "healthy", true);
    try {
      const { setup, postMessage } = await attachSyncFrame();
      fireEvent.click(setup);
      expect(postMessage).toHaveBeenCalledWith({ openSync: true });
      expect(h.pairCloudHost).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });
});

const automatic: MagpieObservation = {
  ...synced,
  sync: { ...synced.sync, automatic: true },
  background: { role: "web", login: "off", service: "absent" },
};

describe("Native background sync", () => {
  it("keeps startup in Connections after the prompt is dismissed and never adds a second toolbar", async () => {
    const h = mount(false, true);
    try {
      const { setup, send, frame } = await attachSyncFrame();
      expect(setup.closest(".magpie-tools")).toBeTruthy();
      h.officeStatus.mockResolvedValue(automatic);
      h.request.mockResolvedValue({ status: 200, headers: {}, base64: "" });
      send({ id: 1, request: { method: "POST", path: "api/davsync/save", body: "{}" } });
      const offer = await screen.findByRole("button", { name: "Start at login" });
      const toast = offer.closest<HTMLElement>(".toast")!;
      fireEvent.click(within(toast).getByRole("button", { name: "Close" }));
      expect(frame.parentElement?.children).toHaveLength(1);
      const tools = within(document.querySelector<HTMLElement>(".magpie-tools")!);
      expect(tools.getByRole("button", { name: "Sync and backup" })).toBeTruthy();
      expect(tools.getAllByRole("button", { name: "Open desktop app" })).toHaveLength(1);
      expect(h.officeStatus).toHaveBeenCalledTimes(2);
      fireEvent.click(tools.getByRole("button", { name: "Connections" }));
      const panel = within(await screen.findByRole("dialog"));
      const enable = await panel.findByRole("button", { name: "Start at login" });
      h.request.mockImplementationOnce(async () => {
        h.officeStatus.mockResolvedValue({
          ...automatic,
          background: { role: "web", login: "on", service: "absent" },
        });
        return { status: 200, headers: {}, base64: "" };
      });
      fireEvent.click(enable);
      await panel.findByText(translate(i18n, "magpie.loginNext"));
      expect(screen.getAllByText(translate(i18n, "magpie.loginNext"))).toHaveLength(1);
      expect(panel.queryByRole("button", { name: "Start at login" })).toBeNull();
      expect(h.request).toHaveBeenCalledTimes(2);
      expect(screen.getByTitle("Magpie")).toBe(frame);
      expect(h.web).toHaveBeenCalledOnce();
      expect(h.open).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("ignores a previous Host's startup prompt after switching the toolbar", async () => {
    const h = mount(false, true);
    try {
      const { send } = await attachSyncFrame();
      h.officeStatus.mockResolvedValue(automatic);
      h.request.mockResolvedValue({ status: 200, headers: {}, base64: "" });
      send({ id: 1, request: { method: "POST", path: "api/davsync/save", body: "{}" } });
      const offer = await screen.findByRole("button", { name: "Start at login" });
      await h.pick("home");
      await screen.findByText("Not found");
      await waitFor(() => expect(screen.queryByRole("button", { name: "Start at login" })).toBeNull());
      fireEvent.click(offer);
      expect(h.officeStatus).toHaveBeenCalledTimes(2);
      expect(h.request).toHaveBeenCalledOnce();
      expect(h.homeRequest).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Sync and backup" })).toBeNull();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it.each(["enabled", "lost", "approval", "competing"] as const)(
    "rechecks the OS after explicit login startup (%s)",
    async (outcome) => {
      const h = mount(false, true);
      try {
        const { send } = await attachSyncFrame();
        h.officeStatus.mockResolvedValue(automatic);
        h.request.mockResolvedValue({ status: 200, headers: {}, base64: "" });
        send({ id: 42, request: { method: "POST", path: "api/davsync/save", body: "{}" } });
        const start = await screen.findByRole("button", { name: "Start at login" });
        expect(h.request).toHaveBeenCalledOnce();
        h.request.mockClear();
        if (outcome === "competing") {
          h.officeStatus.mockResolvedValue({
            ...automatic,
            background: { role: "serve", login: "off", service: "enabled" },
          });
        } else {
          h.request.mockImplementationOnce(async () => {
            h.officeStatus.mockResolvedValue({
              ...automatic,
              background: { role: "web", service: "absent", login: outcome === "approval" ? "approval" : "on" },
            });
            if (outcome === "lost") throw new Error("private");
            return { status: 200, headers: {}, base64: "" };
          });
        }
        fireEvent.click(start);
        await waitFor(() => expect(screen.queryByRole("button", { name: "Start at login" })).toBeNull());
        if (outcome === "competing") {
          expect(h.request).not.toHaveBeenCalled();
        } else {
          expect(h.request).toHaveBeenCalledOnce();
          expect(h.request).toHaveBeenCalledWith(
            { id: expect.any(String), path: "api/settings/login", method: "POST", body: '{"on":true}' },
            expect.any(AbortSignal),
          );
          await screen.findByText(
            translate(i18n, outcome === "approval" ? "magpie.loginApproval" : "magpie.loginNext"),
          );
        }
        expect(h.web).toHaveBeenCalledOnce();
        expect(h.open).not.toHaveBeenCalled();
      } finally {
        h.store.stop();
        h.base.dispose();
      }
    },
  );

  it("stops promoting startup as soon as automatic sync is turned off", async () => {
    const h = mount(false, true);
    try {
      const { send } = await attachSyncFrame();
      h.officeStatus.mockResolvedValue(automatic);
      h.request.mockResolvedValue({ status: 200, headers: {}, base64: "" });
      send({ id: 1, request: { method: "POST", path: "api/davsync/save", body: "{}" } });
      await screen.findByText("Start at login");
      h.officeStatus.mockResolvedValue({ ...synced, sync: { ...synced.sync, automatic: false } });
      send({ id: 2, request: { method: "POST", path: "api/davsync/auto", body: "{}" } });
      await waitFor(() => expect(screen.queryByText("Start at login")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Connections" }));
      await screen.findByText(translate(i18n, "magpie.syncManualOnly"));
      expect(screen.queryByText("magpie daemon install")).toBeNull();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });
});

describe("Magpie native Sync", () => {
  it("explains why a configured gateway needs to run without starting it automatically", async () => {
    const h = mount(false, true, "stopped");
    try {
      await screen.findByText("Stopped");
      h.officeStatus.mockResolvedValue({ ...synced, state: "stopped" });
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      const hint = translate(i18n, "magpie.syncBackground");
      await screen.findByText(hint);
      fireEvent.click(screen.getByRole("button", { name: "Connections" }));
      const panel = within(await screen.findByRole("dialog"));
      expect(await panel.findByText(hint)).toBeTruthy();
      expect(await panel.findByText("WebDAV · Paused")).toBeTruthy();
      expect(panel.queryByText("WebDAV · Synced")).toBeNull();
      expect(h.web).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("hands only the selected source's sealed setup to the active page, then observes the native save", async () => {
    const h = mount(false, true);
    try {
      h.homeStatus.mockResolvedValue(synced);
      h.homeRequest.mockResolvedValue(sealed);
      const { postMessage, setup, send, frame } = await attachSyncFrame();
      fireEvent.click(setup);
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByRole("radio", { name: /home/ }).getAttribute("aria-checked")).toBe("true");
      await dialog.findByText("WebDAV · Synced");
      expect(h.homeWeb).not.toHaveBeenCalled();
      fireEvent.click(dialog.getByText("Use setup"));
      await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ openSync: true, setup: "magpie-sync:demo_only" }));
      expect(h.homeRequest).toHaveBeenCalledWith(
        { id: expect.any(String), path: "api/davsync/setup-text", method: "POST", body: "{}" },
        expect.any(AbortSignal),
      );
      expect(h.request).not.toHaveBeenCalled();
      expect(JSON.stringify(h.ui.getState())).not.toContain("demo_only");
      h.officeStatus.mockResolvedValue(synced);
      h.request.mockResolvedValue({ status: 200, headers: {}, base64: "" });
      send({ id: 42, request: { method: "POST", path: "api/davsync/save", body: "{}" } });
      const manage = await screen.findByRole("button", { name: "Sync and backup" });
      expect(screen.getByTitle("Magpie")).toBe(frame);
      expect(h.web).toHaveBeenCalledOnce();
      postMessage.mockClear();
      fireEvent.click(manage);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(postMessage).toHaveBeenCalledWith({ openSync: true });
      expect(h.homeRequest).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole("button", { name: "Connections" }));
      const panel = within(await screen.findByRole("dialog"));
      expect(await panel.findByText(translate(i18n, "magpie.syncBackground"))).toBeTruthy();
      expect(panel.getByText("WebDAV · Synced")).toBeTruthy();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("does not start a stopped source and keeps manual setup available in Connections", async () => {
    const h = mount(false, true);
    try {
      h.homeStatus.mockResolvedValue({ ...synced, state: "stopped" });
      const { postMessage } = await attachSyncFrame();
      fireEvent.click(screen.getByRole("button", { name: "Connections" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByText("Set up sync"));
      await screen.findByText(translate(i18n, "magpie.syncSourceNotReady"));
      expect(screen.queryByText("Use setup")).toBeNull();
      h.homeStatus.mockResolvedValue(synced);
      fireEvent.click(screen.getByText("Check again"));
      await screen.findByText("WebDAV · Synced");
      expect(screen.getByText("Use setup")).toBeTruthy();
      expect(h.homeWeb).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Set up manually"));
      expect(postMessage).toHaveBeenCalledWith({ openSync: true });
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it.each(["read-only", "expired", "scoped", "offline", "missing grant"])(
    "opens native setup without polling or exporting from an ineligible peer (%s)",
    async (reason) => {
      const h = mount(false, true);
      try {
        const peer = h.sources[1]!;
        peer.authorization = {
          device: "test",
          expiresAt: Date.now() + (reason === "expired" ? -1 : 60_000),
          scope: reason === "scoped" ? "selected_workspaces" : "full",
          workspaces: 1,
        };
        if (reason === "read-only") peer.capabilities = ["read"];
        if (reason === "missing grant") peer.authorization = null;
        if (reason === "offline") peer.enabled = false;
        const { setup, postMessage } = await attachSyncFrame();
        fireEvent.click(setup);
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(postMessage).toHaveBeenCalledWith({ openSync: true });
        expect(h.homeStatus).not.toHaveBeenCalled();
        expect(h.homeWeb).not.toHaveBeenCalled();
      } finally {
        h.store.stop();
        h.base.dispose();
      }
    },
  );

  it("does not export if the target has already enabled sync elsewhere", async () => {
    const h = mount(false, true);
    try {
      h.homeStatus.mockResolvedValue(synced);
      const { setup, postMessage } = await attachSyncFrame();
      fireEvent.click(setup);
      await screen.findByText("WebDAV · Synced");
      h.officeStatus.mockResolvedValue(synced);
      fireEvent.click(screen.getByText("Use setup"));
      await screen.findByText(translate(i18n, "magpie.syncUnavailable"));
      expect(h.homeWeb).not.toHaveBeenCalled();
      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it.each(["cancel", "revoke", "changed", "malformed"])("discards late or unsafe setup on %s", async (reason) => {
    const h = mount(false, true);
    try {
      const { postMessage, setup } = await attachSyncFrame();
      h.homeStatus.mockResolvedValue(synced);
      let finish!: (value: typeof sealed) => void;
      const pending = new Promise<typeof sealed>((resolve) => {
        finish = resolve;
      });
      h.homeRequest.mockReturnValue(pending);
      fireEvent.click(setup);
      fireEvent.click(await screen.findByText("Use setup"));
      await waitFor(() => expect(h.homeRequest).toHaveBeenCalledOnce());
      if (reason === "cancel") fireEvent.click(screen.getByText("Cancel"));
      if (reason === "revoke") h.sources[1]!.capabilities = ["read"];
      if (reason === "changed") h.sources[0]!.reference = "other";
      finish(reason === "malformed" ? { status: 200, base64: btoa('{"text":"plain"}') } : sealed);
      if (reason === "cancel") await waitFor(() => expect(h.homeRequest.mock.calls[0]?.[1].aborted).toBe(true));
      else await screen.findByText(translate(i18n, "magpie.syncUnavailable"));
      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });
});

describe("Magpie destination", () => {
  it("offers embedded, desktop and gateway actions in the empty state", async () => {
    const h = mount(false, true, "stopped");
    try {
      await screen.findByText("Stopped");
      expect(magpieDestination.icon).toBe("magpie");
      expect(document.querySelector('.magpie-art [data-ic="magpie"]')).toBeTruthy();
      expect(document.querySelector(".magpie-direct")).toBeNull();
      expect(screen.queryByText(/1\.2\.3/)).toBeNull();
      const actions = within(document.querySelector<HTMLElement>(".magpie-intro .magpie-actions")!);
      expect(actions.getAllByRole("button").map((button) => button.textContent)).toEqual([
        "Start in Ramulus",
        "Open desktop app",
        "Connect a gateway",
      ]);
      h.officeStatus.mockResolvedValueOnce({ ...observation, state: "stopped", canEmbed: true });
      fireEvent.click(screen.getByRole("button", { name: "Connections" }));
      const panel = within(await screen.findByRole("dialog"));
      expect(await panel.findByText(/1\.2\.3/)).toBeTruthy();
      expect(panel.getByText("Accounts and bindings")).toBeTruthy();
      expect(h.web).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("shares one desktop launch across the empty state and toolbar, then keeps the toolbar after connection", async () => {
    const h = mount(false, true, "stopped");
    try {
      await screen.findByText("Start in Ramulus");
      const launcher = (selector: string) =>
        within(document.querySelector<HTMLElement>(selector)!).getByRole("button", { name: "Open desktop app" });
      const app = launcher(".magpie-tools");
      const inline = launcher(".magpie-intro");
      fireEvent.click(inline);
      expect(inline.hasAttribute("disabled")).toBe(true);
      expect(app.hasAttribute("disabled")).toBe(true);
      fireEvent.click(app);
      await waitFor(() => expect(app.hasAttribute("disabled")).toBe(false));
      expect(h.open).toHaveBeenCalledOnce();
      expect(h.open).toHaveBeenCalledWith("magpie");
      expect(h.web).not.toHaveBeenCalled();
      expect(screen.queryByTitle("Magpie")).toBeNull();
      expect(h.officeStatus).toHaveBeenCalledOnce();
      fireEvent(window, new Event("focus"));
      const frame = await screen.findByTitle("Magpie");
      expect(screen.queryByText("Start in Ramulus")).toBeNull();
      expect(inline.isConnected).toBe(false);
      expect(screen.getByRole("button", { name: "Open desktop app" })).toBe(app);
      fireEvent.click(app);
      await waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
      expect(screen.getByTitle("Magpie")).toBe(frame);
      expect(h.officeStatus).toHaveBeenCalledTimes(2);
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("removes both launchers when the local Host no longer has a desktop", async () => {
    const h = mount(false, true, "stopped");
    try {
      await screen.findByText("Stopped");
      h.officeStatus.mockResolvedValueOnce({ ...observation, state: "stopped", canEmbed: true, canOpen: false });
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Open desktop app" })).toBeNull());
      expect(screen.getByRole("button", { name: "Start in Ramulus" })).toBeTruthy();
      expect(h.open).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("offers the local app on automatic connection without launching it or probing again", async () => {
    const h = mount(false, true);
    try {
      const frame = await screen.findByTitle("Magpie");
      const app = screen.getByRole("button", { name: "Open desktop app" });
      expect(h.open).not.toHaveBeenCalled();
      h.open.mockRejectedValueOnce(new Error("private"));
      fireEvent.click(app);
      await screen.findByText(translate(i18n, "magpie.openFailed"));
      expect(document.body.textContent).not.toContain("private");
      expect(screen.getByTitle("Magpie")).toBe(frame);
      expect(h.officeStatus).toHaveBeenCalledOnce();
      await h.pick("home");
      await screen.findByText("Not found");
      expect(screen.queryByRole("button", { name: "Open desktop app" })).toBeNull();
      expect(h.open).toHaveBeenCalledOnce();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("attaches the native page when a running gateway requires a model key", async () => {
    const h = mount(false, true, "unauthorized");
    try {
      expect(await screen.findByTitle("Magpie")).toBeTruthy();
      expect(screen.queryByText("Start in Ramulus")).toBeNull();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("waits for an explicit start and rechecks the gateway when Connections opens", async () => {
    const h = mount(false, true, "stopped");
    try {
      const start = await screen.findByText("Start in Ramulus");
      expect(screen.queryByTitle("Magpie")).toBeNull();
      fireEvent.click(start);
      const frame = await screen.findByTitle("Magpie");
      let finish!: (value: MagpieObservation) => void;
      h.officeStatus.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      fireEvent.click(screen.getByText("Connections"));
      await screen.findByText(translate(i18n, "magpie.loading"));
      expect(screen.queryByText("Stopped")).toBeNull();
      finish({ ...observation, canEmbed: true });
      await screen.findByText("Running");
      expect(h.officeStatus).toHaveBeenCalledTimes(2);
      expect(h.open).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByTitle("Magpie")).toBe(frame);
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("mounts the native UI in an opaque frame and removes it on Host switch", async () => {
    const h = mount(false, true);
    try {
      const frame = await screen.findByTitle("Magpie");
      expect(frame.tagName).toBe("IFRAME");
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
      expect(frame.getAttribute("srcdoc")).not.toMatch(/127\.0\.0\.1|[?]k=|Ramulus-Host/);
      expect(h.open).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Connections"));
      await screen.findByRole("dialog");
      expect(frame.closest("[hidden]")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByTitle("Magpie")).toBe(frame);
      fireEvent.click(screen.getByText("Connections"));
      await screen.findByRole("dialog");
      await h.pick("home");
      await screen.findByText("Not found");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(frame.isConnected).toBe(false);
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it.each(["unreachable", "unknown", "missing"] as const)(
    "does not start an unconfirmed %s installation on its own",
    async (state) => {
      const h = mount(false, true, state);
      try {
        await screen.findByText(state === "missing" ? "Get Magpie" : "Start in Ramulus");
        if (state === "missing") expect(screen.queryByText("Open desktop app")).toBeNull();
        expect(screen.queryByTitle("Magpie")).toBeNull();
        expect(h.web).not.toHaveBeenCalled();
        expect(h.open).not.toHaveBeenCalled();
        fireEvent(window, new Event("focus"));
        await screen.findByTitle("Magpie");
        expect(h.officeStatus).toHaveBeenCalledTimes(2);
      } finally {
        h.store.stop();
        h.base.dispose();
      }
    },
  );

  it("keeps the native page when the user opens Connections and dismisses it with Escape", async () => {
    const h = mount(false, true, "unauthorized");
    try {
      const frame = await screen.findByTitle("Magpie");
      fireEvent(window, new Event("focus"));
      expect(h.officeStatus).toHaveBeenCalledOnce();
      const trigger = screen.getByRole("button", { name: "Connections" });
      fireEvent.click(trigger);
      const panel = await screen.findByRole("dialog");
      await within(panel).findByText("Running");
      expect(within(panel).getByText("Remote Magpie")).toBeTruthy();
      expect(within(panel).getByText("Sync and backup")).toBeTruthy();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(h.officeStatus).toHaveBeenCalledTimes(2);
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.getByTitle("Magpie")).toBe(frame);
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("does not flash the old stopped state when returning after a manual start", async () => {
    const h = mount(false, true, "stopped");
    try {
      fireEvent.click(await screen.findByText("Start in Ramulus"));
      await screen.findByTitle("Magpie");
      await h.pick("home");
      await screen.findByText("Not found");
      let resolveStatus!: (value: MagpieObservation) => void;
      h.officeStatus.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
      );
      await h.pick("office");
      await waitFor(() => expect(h.officeStatus).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("Start in Ramulus")).toBeNull();
      expect(screen.queryByTitle("Magpie")).toBeNull();
      resolveStatus({ ...observation, state: "healthy", canEmbed: true });
      await screen.findByTitle("Magpie");
      expect(h.open).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("checks a cached running gateway before opening it after a Host switch", async () => {
    const h = mount(false, true);
    try {
      const first = await screen.findByTitle("Magpie");
      await h.pick("home");
      await screen.findByText("Not found");
      expect(first.isConnected).toBe(false);
      let resolveStatus!: (value: MagpieObservation) => void;
      const stopped = new Promise<MagpieObservation>((resolve) => {
        resolveStatus = resolve;
      });
      h.officeStatus.mockReturnValueOnce(stopped);
      await h.pick("office");
      await waitFor(() => expect(h.officeStatus).toHaveBeenCalledTimes(2));
      expect(screen.queryByTitle("Magpie")).toBeNull();
      expect(screen.queryByText("Open desktop app")).toBeNull();
      resolveStatus({ ...observation, state: "stopped", canEmbed: true });
      await screen.findByText("Start in Ramulus");
      expect(screen.queryByTitle("Magpie")).toBeNull();
      expect(h.web).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("keeps the selected Host on access loss and exposes Host settings when it is disabled", async () => {
    const h = mount(false, true);
    try {
      const frame = await screen.findByTitle("Magpie");
      h.sources[1]!.enabled = false;
      await h.pick("home");
      expect(frame.isConnected).toBe(false);
      await screen.findByText("Disconnected");
      expect(screen.queryByText("Connections")).toBeNull();
      fireEvent.click(screen.getByText("Open Host Settings"));
      expect(h.openSettings).toHaveBeenCalledWith("host", "home");
      expect(h.homeStatus).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("offers retry and connection details when the native session cannot load", async () => {
    const h = mount(false, true);
    try {
      h.web.mockRejectedValueOnce(new Error("private"));
      const frame = (await screen.findByTitle("Magpie")) as HTMLIFrameElement;
      const channel = frame.getAttribute("srcdoc")?.match(/data-channel="([^"]+)"/)?.[1];
      const port = { close: vi.fn() } as unknown as MessagePort;
      window.dispatchEvent(
        new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: channel, ports: [port] }),
      );
      const error = within(await screen.findByRole("alert"));
      fireEvent.click(error.getByText("Connections"));
      await screen.findByRole("dialog");
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.click(error.getByText("Retry"));
      expect(await screen.findByTitle("Magpie")).not.toBe(frame);
      expect(h.web).toHaveBeenCalledOnce();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("does not probe either Host when the destination is hidden", () => {
    const h = mount(true);
    try {
      expect(h.officeStatus).not.toHaveBeenCalled();
      expect(h.homeStatus).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("updates the same frame during loading and on palette changes without writing Magpie settings", async () => {
    const root = document.documentElement;
    const { appearance, theme } = root.dataset;
    const button = root.style.getPropertyValue("--button");
    root.dataset.appearance = "light";
    root.dataset.theme = "paper";
    root.style.setProperty("--button", "#8b5328");
    const h = mount(false, true);
    const postMessage = vi.fn();
    const port = { postMessage, close: vi.fn() } as unknown as MessagePort;
    try {
      const frame = (await screen.findByTitle("Magpie")) as HTMLIFrameElement;
      const source = frame.getAttribute("srcdoc");
      const channel = source?.match(/data-channel="([^"]+)"/)?.[1];
      expect(channel).toBeTruthy();
      window.dispatchEvent(
        new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: channel, ports: [port] }),
      );
      await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
      expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
        bundle: "bundle",
        theme: { appearance: "light", colors: { "--accent": "#8b5328" } },
      });
      root.dataset.appearance = "dark";
      await waitFor(() => expect(postMessage.mock.lastCall?.[0].theme.appearance).toBe("dark"));
      port.onmessage?.(new MessageEvent("message", { data: { loaded: true } }));
      await waitFor(() => expect(frame.getAttribute("aria-busy")).toBe("false"));
      root.style.setProperty("--button", "#84cfa8");
      root.dataset.theme = "ramulus";
      await waitFor(() => expect(postMessage.mock.lastCall?.[0].theme.colors["--accent"]).toBe("#84cfa8"));
      expect(postMessage.mock.lastCall?.[0]).not.toHaveProperty("bundle");
      expect(screen.getByTitle("Magpie")).toBe(frame);
      expect(frame.getAttribute("srcdoc")).toBe(source);
      expect(h.web).toHaveBeenCalledTimes(1);
      expect(h.request).not.toHaveBeenCalled();
    } finally {
      cleanup();
      if (appearance === undefined) delete root.dataset.appearance;
      else root.dataset.appearance = appearance;
      if (theme === undefined) delete root.dataset.theme;
      else root.dataset.theme = theme;
      root.style.setProperty("--button", button);
      h.store.stop();
      h.base.dispose();
    }
  });

  it("forwards configured destination shortcuts from the opaque frame and exposes outer settings", async () => {
    const h = mount(false, true);
    try {
      h.ui.setState({ dest: "magpie", onboarding: false });
      const frame = (await screen.findByTitle("Magpie")) as HTMLIFrameElement;
      const channel = frame.getAttribute("srcdoc")?.match(/data-channel="([^"]+)"/)?.[1];
      const postMessage = vi.fn();
      const port = { postMessage, close: vi.fn() } as unknown as MessagePort;
      window.dispatchEvent(
        new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: channel, ports: [port] }),
      );
      await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
      const initial = postMessage.mock.calls[0]?.[0];
      const mod = initial.shortcuts.mac ? "⌘" : "⌃";
      expect(initial.shortcuts.chords).toContain(`${mod}1`);
      expect(initial.shortcuts.chords).toContain(`${mod}8`);
      expect(initial.shortcuts.chords).not.toContain(`${mod}K`);
      const send = (data: unknown) => port.onmessage?.(new MessageEvent("message", { data }));
      send({ loaded: true });
      await waitFor(() => expect(frame.getAttribute("aria-busy")).toBe("false"));
      send({ shortcut: `${mod}1` });
      expect(h.ui.getState().dest).toBe("magpie");
      frame.focus();
      send({ shortcut: `${mod}K` });
      send({ shortcut: "workbench" });
      expect(h.ui.getState().dest).toBe("magpie");
      send({ shortcut: `${mod},` });
      expect(h.openSettings).toHaveBeenCalledWith("general");
      h.ui.setState({ settings: "appearance" });
      send({ shortcut: `${mod}1` });
      expect(h.ui.getState().dest).toBe("magpie");
      h.ui.setState({ settings: null });
      const prefs = h.ui.getState().prefs;
      h.ui.setState({ prefs: { ...prefs, shortcuts: { ...prefs.shortcuts, bindings: { "go-workbench": ["⌘9"] } } } });
      await waitFor(() => expect(postMessage.mock.lastCall?.[0].shortcuts.chords).toContain(`${mod}9`));
      expect(h.web).toHaveBeenCalledTimes(1);
      send({ shortcut: `${mod}1` });
      expect(h.ui.getState().dest).toBe("magpie");
      send({ shortcut: `${mod}9` });
      await waitFor(() => expect(h.ui.getState().dest).toBe("workbench"));

      const more = screen.getByRole("button", { name: translate(i18n, "common.more") });
      fireEvent.click(more);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Appearance follows Ramulus" }));
      expect(h.openSettings).toHaveBeenCalledWith("appearance");
      fireEvent.click(more);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Keyboard shortcuts" }));
      expect(h.openSettings).toHaveBeenCalledWith("keys", "keys.go-magpie");
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("is a top-level destination and projects only remote origins, omitting loopback, keys and private paths", () => {
    expect(DESTS).toContain(magpieDestination.id);
    const rows = remoteGateways([
      credential,
      { ...credential, baseUrl: null },
      { ...credential, baseUrl: observation.endpoint },
      { ...credential, provider: "ollama" },
      { ...credential, id: "other", baseUrl: "https://other.example/path?secret=private" },
    ]);
    expect(rows.map((row) => row.origin)).toEqual(["https://studio.example", "https://other.example"]);
    expect(JSON.stringify(rows)).not.toContain("private");
  });

  it("falls back only on old routes and never probes again after a permission denial", async () => {
    const signal = new AbortController().signal;
    const status = vi
      .fn()
      .mockRejectedValueOnce(new HostRequestError(404, "not_found", "older"))
      .mockRejectedValueOnce(new HostRequestError(403, "denied", "denied"));
    const fallback = vi.fn(async () => ({
      localServices: [{ kind: "magpie", healthy: true, baseUrl: "http://127.0.0.1:3425/v1" }],
    }));
    const client = { magpie: { status }, vault: { status: fallback } } as unknown as HostClient;
    expect(await readMagpieOverview(client, signal)).toMatchObject({
      state: "healthy",
      endpoint: observation.endpoint,
      canOpen: false,
      sync: { state: "unknown" },
    });
    await expect(readMagpieOverview(client, signal)).rejects.toMatchObject({ status: 403 });
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("keeps gateway status, cache, native actions and account navigation scoped to the selected Host", async () => {
    const h = mount();
    try {
      await screen.findByText("Running");
      fireEvent.click(screen.getByRole("button", { name: "Open desktop app" }));
      await waitFor(() => expect(h.open).toHaveBeenCalledWith("magpie"));
      await h.pick("home");
      await screen.findByText("Studio");
      await screen.findByText("Not found");
      expect(screen.queryByText(observation.endpoint!)).toBeNull();
      expect(screen.queryByText("Open desktop app")).toBeNull();
      fireEvent.click(screen.getByText("Accounts and bindings"));
      expect(h.openSettings).toHaveBeenCalledWith("providers", "host:home");
      await h.pick("office");
      expect(await screen.findByText("Running")).toBeTruthy();
      expect(screen.queryByText("Studio")).toBeNull();
      expect(h.officeStatus).toHaveBeenCalledOnce();
      h.officeStatus.mockRejectedValueOnce(new Error("private"));
      fireEvent.click(screen.getByText("Check again"));
      expect((await screen.findByRole("alert")).textContent).not.toContain("private");
      fireEvent.click(screen.getByText("Check again"));
      await screen.findByText("Running");
      expect(h.officeStatus).toHaveBeenCalledTimes(3);
      expect(h.homeStatus).toHaveBeenCalledOnce();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("refuses a stale dialog after removing the selected Host", async () => {
    const h = mount();
    try {
      await h.pick("home");
      await screen.findByText("Not found");
      fireEvent.click(screen.getByText("Connect a gateway"));
      await vi.dynamicImportSettled();
      const dialog = within(await screen.findByRole("dialog"));
      fireEvent.change(dialog.getByLabelText("Gateway address"), { target: { value: "https://other.example" } });
      fireEvent.change(dialog.getByLabelText("Gateway key"), { target: { value: "fixture-key" } });
      h.sources.pop();
      fireEvent.click(dialog.getByRole("button", { name: "Save & Test" }));
      expect((await dialog.findByRole("alert")).textContent).toContain(translate(i18n, "host.disconnected"));
      expect(h.create).not.toHaveBeenCalled();
      expect(h.officeCreate).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });

  it("requires a separate gateway key, normalizes the address and writes only to the chosen Host", async () => {
    const h = mount();
    try {
      await h.pick("home");
      await screen.findByText("Not found");
      fireEvent.click(screen.getByText("Connect a gateway"));
      await vi.dynamicImportSettled();
      const dialog = within(await screen.findByRole("dialog"));
      expect(screen.getByText("Direct connections · home")).toBeTruthy();
      const url = dialog.getByLabelText("Gateway address") as HTMLInputElement;
      const secret = dialog.getByLabelText("Gateway key");
      const submit = dialog.getByRole("button", { name: "Save & Test" }) as HTMLButtonElement;
      expect(url.value).toBe("");
      fireEvent.change(url, { target: { value: "http://other.example" } });
      expect(submit.disabled).toBe(true);
      expect(dialog.getByText(/HTTP sends/)).toBeTruthy();
      fireEvent.change(secret, { target: { value: "local-no-key" } });
      expect(submit.disabled).toBe(true);
      fireEvent.change(secret, { target: { value: "fixture-key" } });
      fireEvent.change(url, { target: { value: "https://other.example/?key=private" } });
      expect(submit.disabled).toBe(true);
      fireEvent.change(url, { target: { value: "https://other.example/" } });
      h.verify.mockResolvedValueOnce({
        status: "invalid",
        ok: false,
        message: "sensitive upstream error",
        models: [],
        checkedAt: 0,
      });
      fireEvent.click(submit);
      expect((await dialog.findByRole("alert")).textContent).toBe("Auth failed");
      expect(h.remove).toHaveBeenCalledWith("cred", { referenceVersion: credential.referenceVersion });
      fireEvent.change(secret, { target: { value: "fixture-key-2" } });
      fireEvent.click(submit);
      await waitFor(() => expect(h.verify).toHaveBeenCalledTimes(2));
      expect(h.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "magpie",
          kind: "custom_gateway",
          baseUrl: "https://other.example/v1",
          secrets: { apiKey: "fixture-key-2" },
        }),
      );
      expect(h.officeCreate).not.toHaveBeenCalled();
    } finally {
      h.store.stop();
      h.base.dispose();
    }
  });
});
