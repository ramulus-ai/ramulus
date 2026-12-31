// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { RemoteAccessStatus } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { type WebAppInstallState, type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext, useShell } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import {
  HTTPS_PROMPT_DISMISSED_HINT,
  HttpsSetupBody,
  openHttpsSetupDialog,
  resolveHttpsAddress,
} from "./HttpsSetupDialog.tsx";
import { WebAppInstallSetting } from "./WebAppSettings.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeInsecurePlatform(state: WebAppInstallState = "insecure"): WorkbenchPlatform {
  return {
    ...webPlatform(),
    kind: "web",
    webApp: {
      getState: () => state,
      subscribe: () => () => {},
      prompt: async () => {},
    },
  };
}

function makeRemoteStatus(overrides?: Partial<RemoteAccessStatus>): RemoteAccessStatus {
  return {
    config: {
      lanEnabled: true,
      lanOrigin: null,
      tailscaleOrigin: null,
      relayMode: "off",
      relayUrl: null,
      relayConfigured: false,
      pushGatewayUrl: null,
      pushEnabled: false,
    },
    envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
    tailscale: {
      installed: false,
      running: false,
      dnsName: null,
      suggestedOrigin: null,
      httpsServeActive: false,
    },
    lan: {
      listenHost: "0.0.0.0",
      port: 4317,
      lanIps: ["192.168.1.22"],
      suggestedHttpUrls: ["http://192.168.1.22:4317"],
      lanActive: true,
    },
    ...overrides,
  };
}

function SettingsHarness({
  platform,
  clientPatch,
  storageKey = null,
  children,
}: {
  platform: WorkbenchPlatform;
  clientPatch?: Partial<ReturnType<typeof createFixtureClient>>;
  storageKey?: string | null;
  children: React.ReactNode;
}) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const client = clientPatch ? Object.assign(rawClient, clientPatch) : rawClient;
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  const ui = createUiStore(storageKey);

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      rawClient.dispose();
    };
  }, [rawClient, store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform,
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <div className="set-stage">{children}</div>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("HttpsSetupDialog & one-time per-device Web HTTPS prompt", () => {
  it("auto-prompts once on insecure HTTP Web, stays suppressed permanently after decline, and reopens only on manual trigger", async () => {
    const i18n = createI18n("zh-CN");
    const storageKey = "ramulus.test.https-prompt.v1";
    const status = makeRemoteStatus();
    const client1 = Object.assign(createFixtureClient({ latencyMs: 0, script: false }), {
      getRemoteAccess: vi.fn(async () => status),
      getStepUpStatus: vi.fn(async () => ({ elevated: false, expiresAt: null, loopback: false })),
    });
    const store1 = createHostStore(client1, { reconnectDelayMs: 10 });
    const platform = makeInsecurePlatform("insecure");

    const { unmount } = render(
      <Workbench store={store1} platform={platform} i18n={i18n} storageKey={storageKey} autoOnboard={false} />,
    );

    // 1. Auto-prompts once when live on insecure HTTP Web
    const declineBtn = await screen.findByRole("button", { name: "暂不需要（不再提示）" });
    expect(await screen.findByText(/Host 默认端口（:4317）仅提供明文 HTTP/)).toBeTruthy();
    // Tailscale not installed -> defaults to LAN HTTP option and never auto-opens Tailscale download
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /继续使用局域网 HTTP/ }).getAttribute("aria-checked")).toBe("true"),
    );

    // 2. Rejecting persists the device-local dismissal flag immediately on flush/unmount
    fireEvent.click(declineBtn);
    await waitFor(() => expect(screen.queryByRole("button", { name: "暂不需要（不再提示）" })).toBeNull());
    unmount();
    client1.dispose();

    const savedRaw = localStorage.getItem(storageKey);
    expect(savedRaw).toBeTruthy();
    expect(JSON.parse(savedRaw!).state.seenHints[HTTPS_PROMPT_DISMISSED_HINT]).toBe(true);

    // 3. Reloading / remounting on the same device MUST NOT auto-prompt again
    const client2 = Object.assign(createFixtureClient({ latencyMs: 0, script: false }), {
      getRemoteAccess: vi.fn(async () => status),
      getStepUpStatus: vi.fn(async () => ({ elevated: false, expiresAt: null, loopback: false })),
    });
    const store2 = createHostStore(client2, { reconnectDelayMs: 10 });
    render(
      <Workbench
        store={store2}
        platform={platform}
        i18n={createI18n("zh-CN")}
        storageKey={storageKey}
        autoOnboard={false}
      />,
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(screen.queryByRole("button", { name: "暂不需要（不再提示）" })).toBeNull();
    expect(screen.queryByText(/Host 默认端口（:4317）仅提供明文 HTTP/)).toBeNull();
    cleanup();
    client2.dispose();

    // 4. Manual trigger from Settings › General › Install Ramulus STILL opens the dialog even after dismissal
    render(
      <SettingsHarness
        platform={platform}
        storageKey={storageKey}
        clientPatch={{
          getRemoteAccess: vi.fn(async () => status),
          getStepUpStatus: vi.fn(async () => ({ elevated: false, expiresAt: null, loopback: false })),
        }}
      >
        <WebAppInstallSetting />
      </SettingsHarness>,
    );
    const manualBtn = await screen.findByRole("button", { name: "Set up HTTPS" });
    fireEvent.click(manualBtn);
    expect(await screen.findByText(/The Host port \(:4317\) serves plain HTTP only/i)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Close" }).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("button", { name: "Not now (don't ask again)" })).toBeNull();
  });

  it("also suppresses future auto-prompts when dismissed via Escape key", async () => {
    const storageKey = "ramulus.test.https-prompt-esc.v1";
    const status = makeRemoteStatus();
    const client = Object.assign(createFixtureClient({ latencyMs: 0, script: false }), {
      getRemoteAccess: vi.fn(async () => status),
      getStepUpStatus: vi.fn(async () => ({ elevated: false, expiresAt: null, loopback: false })),
    });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    const platform = makeInsecurePlatform("insecure");

    const { unmount } = render(
      <Workbench
        store={store}
        platform={platform}
        i18n={createI18n("zh-CN")}
        storageKey={storageKey}
        autoOnboard={false}
      />,
    );

    await screen.findByRole("button", { name: "暂不需要（不再提示）" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "暂不需要（不再提示）" })).toBeNull());
    unmount();
    client.dispose();

    const saved = JSON.parse(localStorage.getItem(storageKey)!);
    expect(saved.state.seenHints[HTTPS_PROMPT_DISMISSED_HINT]).toBe(true);
  });

  it("never auto-prompts when already on HTTPS (secure context)", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    render(
      <Workbench
        store={store}
        platform={makeInsecurePlatform("manual")}
        i18n={createI18n("zh-CN")}
        storageKey={null}
        autoOnboard={false}
      />,
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(screen.queryByRole("button", { name: "暂不需要（不再提示）" })).toBeNull();
    cleanup();
    client.dispose();
  });

  it("withdraws a broken saved address, keeps alternate HTTPS and supports older Hosts", () => {
    const status = makeRemoteStatus();
    status.config.tailscaleOrigin = "https://mac.tail-example.ts.net:8444";
    expect(resolveHttpsAddress(status)).toBe(status.config.tailscaleOrigin);
    for (const issue of ["missing", "mismatch", "repairable", "unknown"] as const) {
      status.tailscale.serveIssue = issue;
      expect(resolveHttpsAddress(status)).toBeNull();
    }
    status.config.lanOrigin = "https://local.example.org";
    expect(resolveHttpsAddress(status)).toBe(status.config.lanOrigin);
    status.config.tailscaleOrigin = "https://custom.example.org";
    expect(resolveHttpsAddress(status)).toBe(status.config.tailscaleOrigin);
  });

  it("does not guess a port and rechecks before offering repair of the original HTTPS address", async () => {
    const status = makeRemoteStatus();
    const origin = "https://mac.tail-example.ts.net:8444";
    status.config.tailscaleOrigin = origin;
    status.tailscale = {
      installed: true,
      running: true,
      dnsName: "mac.tail-example.ts.net",
      suggestedOrigin: null,
      httpsServeActive: false,
      serveIssue: "unknown",
    };
    const read = vi.fn(async () => status);
    const enable = vi.fn(async () => ({
      ...status,
      tailscale: {
        installed: true,
        running: true,
        dnsName: status.tailscale.dnsName,
        suggestedOrigin: origin,
        httpsServeActive: true,
      },
    }));
    render(
      <SettingsHarness
        platform={{ ...webPlatform(), kind: "desktop" }}
        clientPatch={{ getRemoteAccess: read, enableTailscaleServe: enable }}
      >
        <HttpsSetupBody initialStatus={status} close={() => {}} />
      </SettingsHarness>,
    );
    expect(await screen.findByText(/Couldn’t check HTTPS forwarding/)).toBeTruthy();
    expect(screen.queryByText(/--https=8443/)).toBeNull();
    expect(screen.queryByText(origin)).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable Tailscale HTTPS" })).toBeNull();
    const retry = screen.getByRole("button", { name: "Refresh" });
    await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
    read.mockResolvedValue({
      ...status,
      tailscale: { ...status.tailscale, serveIssue: "repairable", previousHostPort: 4316 },
    });
    fireEvent.click(retry);
    const repair = await screen.findByRole("button", { name: "Repair HTTPS" });
    expect(screen.getByText(/port 4316.*4317/)).toBeTruthy();
    fireEvent.click(repair);
    expect(await screen.findByText("HTTPS address ready")).toBeTruthy();
    expect(enable).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith(undefined, { fresh: true });
  });

  it("supports 1-click Tailscale HTTPS Serve activation and displays ready URL inside the dialog", async () => {
    let currentStatus = makeRemoteStatus({
      tailscale: {
        installed: true,
        running: true,
        dnsName: "macbook-air.tailad9cfd.ts.net",
        suggestedOrigin: null,
        httpsServeActive: false,
        recommendedServePort: 8449,
        recommendedServeCommand: "tailscale serve --bg --https=8449 http://127.0.0.1:4317",
      },
    });
    const enableServeSpy = vi.fn(async () => {
      currentStatus = {
        ...currentStatus,
        config: { ...currentStatus.config, tailscaleOrigin: "https://macbook-air.tailad9cfd.ts.net:8449" },
        tailscale: {
          installed: true,
          running: true,
          dnsName: "macbook-air.tailad9cfd.ts.net",
          suggestedOrigin: "https://macbook-air.tailad9cfd.ts.net:8449",
          httpsServeActive: true,
        },
      };
      return currentStatus;
    });

    function ManualTrigger() {
      const api = useShell();
      return (
        <button type="button" onClick={() => openHttpsSetupDialog(api)}>
          Trigger HTTPS
        </button>
      );
    }

    render(
      <SettingsHarness
        platform={{ ...webPlatform(), kind: "desktop" }}
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          enableTailscaleServe: enableServeSpy,
        }}
      >
        <ManualTrigger />
      </SettingsHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Trigger HTTPS" }));
    expect(await screen.findByText("tailscale serve --bg --https=8449 http://127.0.0.1:4317")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Enable Tailscale HTTPS" }));
    await waitFor(() => expect(enableServeSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("HTTPS address ready")).toBeTruthy();
    expect(screen.getAllByText("https://macbook-air.tailad9cfd.ts.net:8449").length).toBeGreaterThan(0);
  });

  it("embeds inline Step-Up unlock for non-elevated Web sessions and hides Open Host settings when opened from Host settings", async () => {
    const status = makeRemoteStatus();
    function TriggerFromHost() {
      const api = useShell();
      return (
        <button type="button" onClick={() => openHttpsSetupDialog(api, { fromHostSettings: true })}>
          Open From Host
        </button>
      );
    }

    render(
      <SettingsHarness
        platform={makeInsecurePlatform("insecure")}
        clientPatch={{
          getRemoteAccess: vi.fn(async () => status),
          getStepUpStatus: vi.fn(async () => ({ elevated: false, expiresAt: null, loopback: false })),
          startStepUp: vi.fn(async () => ({ challengeId: "ch-1", expiresAt: Date.now() + 300_000, code: "123456" })),
          verifyStepUp: vi.fn(async () => ({ elevated: true, expiresAt: Date.now() + 3600_000, loopback: false })),
        }}
      >
        <TriggerFromHost />
      </SettingsHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open From Host" }));
    expect(await screen.findByText("Admin controls are locked in this browser")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open Host settings" })).toBeNull();
  });
});
