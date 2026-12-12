// @vitest-environment happy-dom
import { createCloudClient, createHostStore, saveStoredCloudSession } from "@ramulus/client";
import type { CloudBindingStatus, CloudHostDirectoryEntry, CloudSessionTokens } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { RamulusAccountCard } from "./RamulusAccountCard.tsx";

afterEach(() => {
  cleanup();
  saveStoredCloudSession(null);
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeSession(): CloudSessionTokens {
  const now = Date.now();
  return {
    accessToken: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.access_payload.sig",
    refreshToken: "rmr_refresh_1234567890",
    expiresAt: now + 900_000,
    user: {
      id: "u_alice",
      email: "alice@ramulus.dev",
      emailVerified: true,
      displayName: "Alice",
      avatarUrl: null,
      plan: "pro",
      createdAt: now,
    },
    entitlements: {
      accountId: "u_alice",
      plan: "pro",
      relayTier: "pro",
      relayDailyFrameLimit: 1_000_000,
      maxOnlineHosts: 10,
      computerLiveRelay: true,
      largeMediaRelay: true,
      cloudSync: true,
      issuedAt: now,
      expiresAt: now + 86_400_000,
      offlineGraceMs: 7 * 86_400_000,
    },
    entitlementsJwt: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.entitlements_payload.sig",
  };
}

function Harness({
  platform,
  clientPatch,
  children,
}: {
  platform?: WorkbenchPlatform;
  clientPatch?: Partial<ReturnType<typeof createFixtureClient>>;
  children: React.ReactNode;
}) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const client = clientPatch ? Object.assign(rawClient, clientPatch) : rawClient;
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);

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
      platform: platform ?? { ...webPlatform(), kind: "web" },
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

describe("RamulusAccountCard", () => {
  it("renders GitHub, Google, and Email OTP login, completes Email 6-digit OTP sign-in, lists Hosts, and connects 1-click", async () => {
    const session = makeSession();
    const hostEntry: CloudHostDirectoryEntry = {
      hostId: "host_mac_studio",
      hostPublicKey: "MCowBQYDK2VwAyEAtest",
      dataEpoch: "epoch_1",
      name: "Mac Studio",
      platform: "darwin",
      version: "0.1.0",
      routes: [{ kind: "relay", origin: "wss://relay.ramulus.app", hostPublicKey: "pk", accessToken: "tok" }],
      relayEdge: "SIN",
      online: true,
      lastSeenAt: Date.now(),
      boundAt: Date.now(),
    };
    const pairCloudHost = vi.fn(async () => hostEntry.hostId);
    const onPaired = vi.fn();

    const cloudClient = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/auth/providers") {
          return new Response(
            JSON.stringify({
              controlPlaneUrl: "https://api.ramulus.app",
              relayUrl: "wss://relay.ramulus.app",
              providers: { github: true, google: true, email: true },
              legal: { privacyUrl: "https://ramulus.dev/privacy", termsUrl: "https://ramulus.dev/terms" },
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/auth/email/start") {
          return new Response(
            JSON.stringify({
              challengeId: "otp_1",
              email: "alice@ramulus.dev",
              expiresAt: Date.now() + 600_000,
              cooldownSec: 45,
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/auth/email/verify") {
          return new Response(JSON.stringify(session), { status: 200 });
        }
        if (url.pathname === "/v1/hosts") {
          return new Response(JSON.stringify({ hosts: [hostEntry] }), { status: 200 });
        }
        if (url.pathname === "/v1/account") {
          return new Response(JSON.stringify({ ok: true, deletedAccountId: session.user.id }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });

    const remotePlatform: WorkbenchPlatform = {
      ...webPlatform(),
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pairCloudHost,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    render(
      <Harness platform={remotePlatform}>
        <RamulusAccountCard cloudClient={cloudClient} onPaired={onPaired} />
      </Harness>,
    );

    expect(screen.getByText("Ramulus Account")).toBeTruthy();
    expect(screen.getByText("Optional")).toBeTruthy();
    expect(screen.getByText("Continue with GitHub")).toBeTruthy();
    expect(screen.getByText("Continue with Google")).toBeTruthy();

    // Expand Email OTP flow
    fireEvent.click(screen.getByText("Continue with Email"));
    fireEvent.change(screen.getByPlaceholderText("you@example.com"), { target: { value: "alice@ramulus.dev" } });
    fireEvent.click(screen.getByText("Send 6-digit code"));

    // Verify 6-digit code
    const otpInput = await screen.findByPlaceholderText("123456");
    fireEvent.change(otpInput, { target: { value: "654321" } });
    fireEvent.click(screen.getByText("Verify & sign in"));

    // Signed-in state shows user, Pro badge, and Layer 1 Host Directory with 1-click Connect!
    await waitFor(() => {
      expect(screen.getByText("Alice")).toBeTruthy();
      expect(screen.getAllByText("Pro").length).toBeGreaterThan(0);
      expect(screen.getByText("Mac Studio")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => {
      expect(pairCloudHost).toHaveBeenCalledWith(hostEntry, session.accessToken, expect.any(String));
      expect(onPaired).toHaveBeenCalledWith("host_mac_studio");
    });

    // App Store-compliant Delete Account requires exact "DELETE" confirmation
    fireEvent.click(screen.getByText("Delete account"));
    const delBtn = screen.getByText("Delete permanently") as HTMLButtonElement;
    expect(delBtn.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("Type DELETE"), { target: { value: "DELETE" } });
    expect(delBtn.disabled).toBe(false);
    fireEvent.click(delBtn);

    await waitFor(() => {
      expect(screen.getByText("Ramulus Account deleted")).toBeTruthy();
    });
  });

  it("renders air-gapped disabled notice cleanly when Host sets RAMULUS_CLOUD_URL=off", async () => {
    const disabledStatus: CloudBindingStatus = {
      enabled: false,
      controlPlaneUrl: null,
      bound: false,
      user: null,
      entitlements: null,
      entitlementsValid: false,
      entitlementsSource: "none",
      boundAt: null,
      lastHeartbeatAt: null,
      lastError: null,
    };

    render(
      <Harness
        platform={{ ...webPlatform(), kind: "desktop" }}
        clientPatch={{ getCloudAccount: async () => disabledStatus }}
      >
        <RamulusAccountCard />
      </Harness>,
    );

    await waitFor(() => {
      expect(screen.getByText(/RAMULUS_CLOUD_URL=off/i)).toBeTruthy();
    });
    expect(screen.queryByText("Continue with GitHub")).toBeNull();
  });
});
