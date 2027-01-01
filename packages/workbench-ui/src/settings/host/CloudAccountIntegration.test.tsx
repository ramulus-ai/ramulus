// @vitest-environment happy-dom
import {
  CloudClaimNotIssuedError,
  createCloudClient,
  createHostStore,
  type HostClient,
  loadStoredCloudSession,
  saveLocalSyncState,
  saveStoredCloudSession,
  saveStoredSyncKey,
} from "@ramulus/client";
import type { CloudBindingStatus, CloudHostDirectoryEntry, CloudSessionTokens } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import {
  bindLocalHostToCloudOnce,
  broadcastCloudAuthUpdated,
  captureCloudTarget,
  cloudDeletePending,
  deleteConfirmedCloudAccount,
  ensureFreshCloudSession,
  freshDirectorySession,
  getCloudAccountSnapshot,
  refreshCloudDirectoryAndHeal,
  resetCloudAccountStateForTest,
  setCloudDirectoryHostsSnapshot,
  setCloudHostStatusSnapshot,
  setCloudSyncSnapshot,
  signOutCloudAccount,
  useCloudDirectoryRouteHealing,
} from "../../model/use-cloud-account.ts";
import { type WorkbenchPlatform, webPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { Workbench } from "../../Workbench.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { AccountPage } from "../AccountPage.tsx";
import { DataPage } from "../DataPage.tsx";
import { CloudHostFleetBanner, RamulusAccountCard } from "./RamulusAccountCard.tsx";

const TEST_UID = "u_int_alice";

beforeEach(() => {
  // happy-dom has no Web Locks or IndexedDB. Model serialized synchronous
  // storage publication without opening a real database.
  vi.spyOn(navigator, "locks", "get").mockReturnValue({
    request: async (_key: string, write: () => unknown) => write(),
  } as unknown as LockManager);
  // The tested account client is injected. Background hooks must stay offline.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
});

afterEach(() => {
  cleanup();
  saveStoredCloudSession(null);
  saveStoredSyncKey(TEST_UID, null);
  saveLocalSyncState(TEST_UID, null);
  resetCloudAccountStateForTest();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeSession(overrides: Partial<CloudSessionTokens["user"]> = {}): CloudSessionTokens {
  const now = Date.now();
  return {
    accessToken: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.int_access.sig",
    refreshToken: "rmr_int_refresh_1234567890",
    expiresAt: now + 900_000,
    user: {
      id: TEST_UID,
      email: "alice@ramulus.dev",
      emailVerified: true,
      displayName: "Alice Lin",
      avatarUrl: null,
      plan: "pro",
      createdAt: now,
      ...overrides,
    },
    entitlements: {
      accountId: TEST_UID,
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
    entitlementsJwt: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.int_ent.sig",
  };
}

function Harness({
  platform,
  children,
  host,
}: {
  platform?: WorkbenchPlatform;
  children: React.ReactNode;
  host?: Pick<HostClient, "getCloudAccount" | "unbindCloudAccount">;
}) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(host ? { ...rawClient, ...host } : rawClient, { reconnectDelayMs: 10 });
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
      platform: platform ?? { ...webPlatform(), kind: "desktop" },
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

describe("Cloud Account Shell, Avatar, Host Fleet Banner & Sync integration", () => {
  const service = "https://example.invalid";
  function login() {
    const session = { ...makeSession(), sessionId: "original", controlPlaneUrl: service };
    broadcastCloudAuthUpdated({ session });
    return session;
  }
  function bound(revision: string, accountId = TEST_UID): CloudBindingStatus {
    const session = makeSession({ id: accountId });
    return {
      enabled: true,
      bound: true,
      controlPlaneUrl: service,
      user: session.user,
      binding: { revision, accountId, hostId: "studio", dataEpoch: "data", controlPlaneUrl: service },
      entitlements: session.entitlements,
      entitlementsValid: true,
      entitlementsSource: "verified",
      lastError: null,
      lastHeartbeatAt: null,
      boundAt: 1,
    };
  }

  it.each(["switch", "relogin", "service", "logout", "refresh", "preflight", "binding"])(
    "makes zero delete requests after a %s change before submission",
    async (change) => {
      const original = login();
      const cloud = createCloudClient({ controlPlaneUrl: service });
      const status = bound("a");
      setCloudHostStatusSnapshot(status);
      const next = { ...original, sessionId: "another" };
      const remove = vi.spyOn(cloud, "deleteAccount").mockRejectedValue(new Error("must not be sent"));
      const originalLogin = loadStoredCloudSession();
      const target = captureCloudTarget(cloud, status, originalLogin);
      if (change === "switch") saveStoredCloudSession({ ...original, user: { ...original.user, id: "other" } });
      if (change === "relogin") saveStoredCloudSession(original);
      if (change === "service") saveStoredCloudSession({ ...original, controlPlaneUrl: "https://other.invalid" });
      if (change === "logout") saveStoredCloudSession(null);
      if (change === "binding") setCloudHostStatusSnapshot(bound("b"));
      if (change === "refresh" && originalLogin) {
        saveStoredCloudSession({ ...originalLogin, expiresAt: Date.now() });
        vi.spyOn(cloud, "refreshSession").mockImplementation(async () => {
          saveStoredCloudSession(next);
          return original;
        });
      }
      vi.spyOn(cloud, "getAccount").mockImplementation(async () => {
        if (change === "preflight") saveStoredCloudSession(next);
        return { ...original, identities: [], hostsCount: 0 };
      });
      expect((await deleteConfirmedCloudAccount(target, cloud)).cloud).toBe("changed");
      expect(remove).not.toHaveBeenCalled();
    },
  );

  it.each(["lost", "wrong", "negative", "confirmed", "switched"])(
    "checks the original deletion receipt and never replays a %s result",
    async (outcome) => {
      const original = login();
      const cloud = createCloudClient({ controlPlaneUrl: service });
      const status = bound("original");
      setCloudHostStatusSnapshot(status);
      const target = captureCloudTarget(cloud, status, loadStoredCloudSession());
      const unbindCloudAccount = vi.fn(async () => ({
        ...status,
        bound: false,
        user: null,
        binding: { ...status.binding!, revision: "done", accountId: null },
      }));
      vi.spyOn(cloud, "getAccount").mockResolvedValue({ ...original, identities: [], hostsCount: 1 });
      const remove = vi.spyOn(cloud, "deleteAccount").mockImplementation(async () => {
        if (outcome === "lost") throw new Error("response lost");
        if (outcome === "switched") saveStoredCloudSession({ ...original, sessionId: "different" });
        return { ok: outcome !== "negative", deletedAccountId: outcome === "wrong" ? "other" : original.user.id };
      });
      const result = await deleteConfirmedCloudAccount(target, cloud, {
        unbindCloudAccount,
        getCloudAccount: async () => status,
      });
      expect(remove).toHaveBeenCalledWith(original.accessToken, undefined, original.user.id);
      expect(result.cloud).toBe(["switched", "confirmed"].includes(outcome) ? "confirmed" : "unknown");
      if (outcome === "confirmed") {
        expect(result).toMatchObject({ local: "confirmed", host: "confirmed", directory: "skipped" });
        expect(loadStoredCloudSession()).toBeNull();
        expect(unbindCloudAccount).toHaveBeenCalledWith({ expectedBinding: status.binding, revokeRemote: false });
      } else {
        expect(unbindCloudAccount).not.toHaveBeenCalled();
        expect(loadStoredCloudSession()?.sessionId).toBe(outcome === "switched" ? "different" : "original");
        expect(cloudDeletePending(target)).toBe(outcome !== "switched");
      }
      await deleteConfirmedCloudAccount(target, cloud);
      expect(remove).toHaveBeenCalledTimes(1);
      localStorage.removeItem(`ramulus.cloud.delete.pending:${target.login}`);
    },
  );

  it.each(["directory", "cloud", "rebound", "switched"] as const)(
    "shows independent sign-out results only for the original account (%s)",
    async (change) => {
      login();
      let status = bound("original");
      const original = status.binding;
      setCloudHostStatusSnapshot(status);
      const cloud = createCloudClient({ controlPlaneUrl: service });
      let resume!: () => void;
      const waiting = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const logout = vi.spyOn(cloud, "logout").mockImplementation(async () => {
        await waiting;
        if (change === "cloud") throw new Error("response unavailable");
      });
      const unbindCloudAccount = vi.fn(async () => {
        status = {
          ...status,
          bound: false,
          user: null,
          binding: { ...status.binding!, revision: "done", accountId: null },
          remoteRevocation: change === "directory" ? "unknown" : "confirmed",
        };
        return status;
      });
      const view = render(
        <Harness host={{ getCloudAccount: async () => status, unbindCloudAccount }}>
          <RamulusAccountCard cloudClient={cloud} />
        </Harness>,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
      await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
      expect(loadStoredCloudSession()).toBeNull();
      await act(async () => {
        if (change === "switched" || change === "rebound") {
          status = bound("replacement", "other");
          setCloudHostStatusSnapshot(status);
          if (change === "switched") {
            broadcastCloudAuthUpdated({
              session: {
                ...makeSession({ id: "other", displayName: "Second account" }),
                sessionId: "replacement",
                controlPlaneUrl: service,
              },
            });
          }
        }
        resume();
        await waiting;
      });
      const notice = () => view.container.querySelector(".rm-acct-notice[role=status]")?.textContent;
      if (change === "switched" || change === "rebound") {
        expect(unbindCloudAccount).not.toHaveBeenCalled();
        expect(getCloudAccountSnapshot().hostStatus?.binding?.revision).toBe("replacement");
        if (change === "switched") {
          expect(loadStoredCloudSession()?.user.id).toBe("other");
          expect(notice()).toBeUndefined();
          return;
        }
        expect(notice()).toBe(
          "This device signed out · Host unchanged · Cloud confirmed · Directory no removal requested",
        );
        return;
      }
      expect(unbindCloudAccount).toHaveBeenCalledExactlyOnceWith({ expectedBinding: original, revokeRemote: true });
      expect(notice()).toBe(
        change === "directory"
          ? "This device signed out · Host unbound · Cloud confirmed · Directory needs a check"
          : "This device signed out · Host unbound · Cloud needs a check · Directory removed",
      );
    },
  );

  it("drops a late directory snapshot if another window replaced the login before publication", () => {
    const session = login();
    saveStoredCloudSession({ ...session, sessionId: "replacement" });
    setCloudDirectoryHostsSnapshot([{ hostId: "previous-host" } as CloudHostDirectoryEntry]);
    const state = getCloudAccountSnapshot();
    expect(state.session?.sessionId).toBe("replacement");
    expect(state.hosts).toEqual([]);
    expect(state.loadingHosts).toBe(false);
  });

  it("rejects a stale Connect on same-account reauthentication even with identical session data", async () => {
    const session = login();
    const entry = {
      hostId: "studio",
      hostPublicKey: "fixture",
      dataEpoch: "data",
      boundAt: 123,
    } as CloudHostDirectoryEntry;
    setCloudDirectoryHostsSnapshot([entry]);
    const snapshot = getCloudAccountSnapshot();
    expect((await freshDirectorySession(snapshot, entry))?.user.id).toBe(TEST_UID);
    saveStoredCloudSession(session);
    expect(await freshDirectorySession(snapshot, entry)).toBeNull();
  });

  it("never delegates Web refresh ownership, falls back to another owner, or unbinds a replacement Host", async () => {
    const session = login();
    const cloud = createCloudClient({ controlPlaneUrl: service });
    const status = bound("first");
    setCloudHostStatusSnapshot(status);
    const bindCloudAccount = vi.fn(async () => status);
    expect(await bindLocalHostToCloudOnce({ bindCloudAccount }, session, service)).toBeNull();
    expect(bindCloudAccount).not.toHaveBeenCalled();
    expect(loadStoredCloudSession()?.hostManaged).toBeUndefined();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const listCloudAccountHosts = vi.fn(async () => [] as CloudHostDirectoryEntry[]);
    const store = createHostStore(Object.assign(client, { listCloudAccountHosts }), {});
    const replacement = bound("second", "other");
    try {
      saveStoredCloudSession({ ...session, expiresAt: Date.now(), hostManaged: true });
      setCloudHostStatusSnapshot(replacement);
      expect(await refreshCloudDirectoryAndHeal(store, { cloudClient: cloud })).toEqual([]);
      expect(listCloudAccountHosts).not.toHaveBeenCalled();
      setCloudHostStatusSnapshot(status);
      listCloudAccountHosts.mockImplementationOnce(async () => {
        setCloudHostStatusSnapshot(replacement);
        return [{ hostId: "stale" } as CloudHostDirectoryEntry];
      });
      expect(await refreshCloudDirectoryAndHeal(store, { cloudClient: cloud })).toEqual([]);
      expect(listCloudAccountHosts).toHaveBeenCalledWith(undefined, status.binding);
      expect(getCloudAccountSnapshot().hosts).toEqual([]);
      setCloudHostStatusSnapshot(status);
      const unbindCloudAccount = vi.fn(async () => status);
      vi.spyOn(cloud, "logout").mockImplementation(async () => {
        await refreshCloudDirectoryAndHeal(store, { cloudClient: cloud });
        setCloudHostStatusSnapshot(replacement);
        throw new Error("offline");
      });
      expect(await signOutCloudAccount({ unbindCloudAccount }, { cloudClient: cloud })).toMatchObject({
        cloud: "unknown",
        host: "skipped",
        local: "confirmed",
      });
      expect(unbindCloudAccount).not.toHaveBeenCalled();
      expect(getCloudAccountSnapshot().hostStatus?.binding).toEqual(replacement.binding);
      expect(listCloudAccountHosts).toHaveBeenCalledTimes(1);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renews the bound Desktop login via the Host and never retries an uncertain rotation in Cloud", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const cur = {
      ...makeSession(),
      controlPlaneUrl: "https://example.invalid",
      sessionId: "desktop-1",
      expiresAt: Date.now() - 1000,
    };
    saveStoredCloudSession(cur);
    const localCloudAccess = vi.fn(async () => ({
      ...cur,
      accessToken: "new-access-credential",
      expiresAt: Date.now() + 3600000,
    }));
    const store = createHostStore(Object.assign(client, { localCloudAccess }), {});
    function Mounted() {
      useCloudDirectoryRouteHealing(store, false);
      return null;
    }
    const ui = render(<Mounted />);
    const cloud = createCloudClient({ controlPlaneUrl: "https://example.invalid" });
    const rotate = vi.spyOn(cloud, "refreshSession");
    try {
      expect((await ensureFreshCloudSession(cloud))?.accessToken).toBe("new-access-credential");
      expect(loadStoredCloudSession()?.refreshToken).toBe(cur.refreshToken);
      expect(localCloudAccess).toHaveBeenCalledTimes(1);
      const managed = loadStoredCloudSession();
      expect(managed?.hostManaged).toBe(true);
      saveStoredCloudSession({ ...cur, hostManaged: true });
      localCloudAccess.mockRejectedValueOnce(new TypeError("Host unavailable"));
      expect(await ensureFreshCloudSession(cloud)).toBeNull();
      expect(rotate).not.toHaveBeenCalled();
      ui.unmount();
      expect(await ensureFreshCloudSession(cloud)).toBeNull();
      expect(rotate).not.toHaveBeenCalled();
      saveStoredCloudSession({ ...cur, sessionId: "separate-browser-login" });
      rotate.mockResolvedValueOnce({
        ...cur,
        sessionId: "separate-browser-login",
        accessToken: "browser-access-credential",
        expiresAt: Date.now() + 3600000,
      });
      expect((await ensureFreshCloudSession(cloud))?.accessToken).toBe("browser-access-credential");
      expect(rotate).toHaveBeenCalledTimes(1);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("shows optional 1-click GitHub/Google/Email sign-in in AvatarMenu when signed out, and profile initials when signed in", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Signed out: calm avatar button opens AvatarMenu with direct 1-click GitHub / Google / Email buttons
      const avatarBtn = screen.getByRole("button", { name: /账户与设置|Account & settings/i });
      expect(avatarBtn.querySelector(".dot")).toBeNull();
      fireEvent.click(avatarBtn);
      expect(document.querySelector(".avatar-menu .who .dot")).toBeNull();
      expect(screen.getByRole("button", { name: "GitHub" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Google" })).toBeTruthy();
      const emailBtn = screen.getByRole("button", { name: /邮箱|Email/i });
      expect(emailBtn).toBeTruthy();

      // Clicking Email opens the direct Ramulus Account sign-in modal with local-only dismiss
      fireEvent.click(emailBtn);
      // The email dialog module loads on first use.
      expect(await screen.findByRole("dialog")).toBeTruthy();
      const dismissBtn = screen.getByRole("button", { name: /继续仅本地使用|Continue local only/i });
      expect(dismissBtn).toBeTruthy();
      fireEvent.click(dismissBtn);

      // Sign in reactively -> Avatar button immediately reflects real initials ("AL") with no host dot
      broadcastCloudAuthUpdated({ session: makeSession() });
      await waitFor(() => {
        expect(screen.getByText("AL")).toBeTruthy();
      });
      const signedInAvatarBtn = screen.getByRole("button", { name: /Alice Lin/i });
      expect(signedInAvatarBtn.querySelector(".dot")).toBeNull();
      fireEvent.click(signedInAvatarBtn);
      expect(document.querySelector(".avatar-menu .who .dot")).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders CloudHostFleetBanner with 1-click Connect for unconnected Cloud Hosts", async () => {
    const session = makeSession();
    broadcastCloudAuthUpdated({ session });
    const entry: CloudHostDirectoryEntry = {
      hostId: "host_studio_99",
      hostPublicKey: "MCowBQYDK2VwAyEAstudio",
      dataEpoch: "epoch_studio",
      name: "Studio Mac",
      platform: "darwin",
      version: "0.1.0",
      routes: [{ kind: "relay", origin: "wss://relay.ramulus.app", hostPublicKey: "pk", accessToken: "tok" }],
      relayEdge: "SIN",
      online: true,
      lastSeenAt: Date.now(),
      boundAt: Date.now(),
    };
    setCloudDirectoryHostsSnapshot([entry, { ...entry, name: "Headless Linux", hostId: "linux", routes: [] }]);

    const end = vi.fn(async () => {});
    const pairCloudHost = vi
      .fn(async () => entry.hostId)
      .mockRejectedValueOnce(new CloudClaimNotIssuedError("not_issued", end));
    const onPaired = vi.fn();

    render(
      <Harness
        platform={{
          ...webPlatform(),
          kind: "web",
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
        }}
      >
        <CloudHostFleetBanner onPaired={onPaired} />
      </Harness>,
    );

    expect(screen.getByText("Studio Mac")).toBeTruthy();
    expect(screen.getByText("Headless Linux")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    expect(screen.queryByText(/Connect all/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(await screen.findByRole("button", { name: "End pairing" }));
    await waitFor(() => expect(end).toHaveBeenCalledOnce());
    await screen.findByText("Pairing ended. Choose Connect to start a new pairing.");
    expect(pairCloudHost).toHaveBeenCalledOnce();
    expect(onPaired).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => {
      expect(pairCloudHost).toHaveBeenCalledTimes(2);
      expect(pairCloudHost).toHaveBeenCalledWith(entry, session.accessToken, expect.any(String));
      expect(onPaired).toHaveBeenCalledWith("host_studio_99");
    });
  });

  it("yields legacy Host Preference Sync cleanly in DataPage when E2EE Cloud Sync is unlocked and managing preferences", () => {
    const session = makeSession();
    saveStoredSyncKey(TEST_UID, {
      rawKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      kdfSalt: "c2FsdA==",
      kdfIterations: 310_000,
      keyCheck: "check",
      vaultVersion: 1,
      unlockedAt: Date.now(),
    });
    saveLocalSyncState(TEST_UID, {
      cursor: 1,
      vaultVersion: 1,
      pendingConflicts: [],
      namespaceCursors: {},
      syncEnabled: true,
      pushEnabled: true,
      lastSyncedAt: Date.now(),
      enabledNamespaces: {
        preferences: true,
        host_aliases: true,
        library: true,
        workspace_blueprints: true,
        companion_personas: true,
        prompt_templates: false,
      },
      versions: {},
      digests: {},
      tombstones: {},
      lastError: null,
    });
    broadcastCloudAuthUpdated({ session });
    setCloudSyncSnapshot({ vaultConfigured: true, syncError: null });

    render(
      <Harness>
        <DataPage />
      </Harness>,
    );

    expect(screen.getByText("Currently synced automatically by zero-knowledge E2EE Cloud Sync above.")).toBeTruthy();
  });

  it("renders dedicated AccountPage with optional local-first messaging when signed out", () => {
    render(
      <Harness>
        <AccountPage />
      </Harness>,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Ramulus Account" })).toBeTruthy();
    expect(screen.getByText("Optional")).toBeTruthy();
  });
});
