// @vitest-environment happy-dom
import {
  CloudClaimNotIssuedError,
  createHostClient,
  createHostDirectoryStore,
  encodeHostInvitation,
  encodeHostInvitationWebLink,
  type HostDirectory,
  parseHostInviteInput,
  saveStoredCloudSession,
} from "@ramulus/client";
import { HostAccessRoutes, type HostBindingsDocument, type HostInvitation, hostProofPayload } from "@ramulus/core";
import { preloadSavedConversation } from "@ramulus/workbench-ui";
import { describe, expect, it, vi } from "vitest";
import {
  createWebBindingsStorage,
  createWebRemoteHosts,
  detectBrowserNetworkType,
  resumePairedApp,
  watchLocalPairing,
} from "./remote-shell.ts";
import { detectWebRemoteMode } from "./web-launch.ts";

function sampleInvitation(): HostInvitation {
  return {
    id: "inv-web-1",
    code: "A".repeat(43),
    hostId: "host-mac-1",
    dataEpoch: "epoch-1",
    publicKey: "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    routes: [
      {
        kind: "relay",
        origin: "wss://relay.example.com",
        hostPublicKey: "K".repeat(43),
        accessToken: "T".repeat(43),
      },
    ],
    expiresAt: Date.now() + 600_000,
  };
}

describe("Web/H5 zero-install Remote Relay shell", () => {
  it("distinguishes a connectivity change from a new bandwidth estimate", () => {
    const connection = { effectiveType: "3g", type: "" };
    vi.stubGlobal("navigator", { onLine: true, connection });
    try {
      expect(detectBrowserNetworkType()).toBe("unknown");
      connection.effectiveType = "4g";
      expect(detectBrowserNetworkType()).toBe("unknown");
      connection.type = "cellular";
      expect(detectBrowserNetworkType()).toBe("cellular");
      connection.type = "wifi";
      expect(detectBrowserNetworkType()).toBe("wifi");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function sampleBinding(source: HostInvitation) {
    return {
      ...source,
      name: "This computer",
      routes: [{ kind: "lan" as const, origin: "http://127.0.0.1:15417" }],
      mode: "auto" as const,
      token: "T".repeat(43),
      grant: {
        id: "grant-1",
        devicePublicKey: "D".repeat(43),
        name: "Test browser",
        expiresAt: source.expiresAt,
        scope: "all_workspaces" as const,
        capabilities: ["read" as const],
        paths: ["lan" as const],
        workspaceIds: [],
        revokedAt: null,
      },
    };
  }

  it("merges hidden-tab tree writes without reverting additions, revocations or credential rotation", async () => {
    const storage = createWebBindingsStorage("ramulus.test.merge");
    const replaceBindings = vi.fn(async () => {});
    const directory = { replaceBindings } as unknown as HostDirectory;
    const row = (hostId: string) => ({ enabled: true, binding: sampleBinding({ ...sampleInvitation(), hostId }) });
    const locks = { request: async (_key: string, write: () => void) => write() };
    vi.stubGlobal("navigator", { locks });
    try {
      storage.save({ hosts: [row("kept"), row("rotated"), row("revoked")], pending: null });
      const initial = storage.load();
      const old = createWebRemoteHosts(directory, storage, { initialBindings: initial });
      const active = createWebRemoteHosts(directory, storage, { initialBindings: storage.load() });
      const rotated = initial.hosts.find((item) => item.binding.hostId === "rotated")!;
      await active.saveBinding("new", row("new"));
      await active.saveBinding("revoked");
      await active.saveBinding("rotated", { ...rotated, binding: { ...rotated.binding, token: "R".repeat(43) } });
      for (const { binding } of initial.hosts) {
        old.saveTree(binding, {
          grantId: binding.grant.id,
          observedAt: 10,
          tree: {
            host: { id: binding.hostId, name: "Cached", kind: "remote", status: "online", version: "1" },
            executors: [],
            projects: [],
            workspaces: [],
            agents: [],
          },
        });
      }
      old.flushTrees();
      await expect(old.saveBinding("rotated", rotated)).rejects.toMatchObject({ code: "host_connections_changed" });
      await expect(old.saveBinding("revoked", row("revoked"))).rejects.toMatchObject({
        code: "host_connections_changed",
      });
      const saved = storage.load();
      expect(saved.hosts.map((r) => r.binding.hostId).sort()).toEqual(["kept", "new", "rotated"]);
      expect(saved.hosts.find((r) => r.binding.hostId === "rotated")?.binding.token).toBe("R".repeat(43));
      expect(saved.hosts.filter((r) => r.cached).map((r) => r.binding.hostId)).toEqual(["kept"]);
      expect(replaceBindings).not.toHaveBeenCalled();
      await old.refresh();
      expect(replaceBindings).toHaveBeenCalledWith(saved.hosts);
      await old.saveBinding("rotated");
      expect(
        storage
          .load()
          .hosts.map((r) => r.binding.hostId)
          .sort(),
      ).toEqual(["kept", "new"]);
    } finally {
      storage.clear();
      vi.unstubAllGlobals();
    }
  });

  it.each(["discard", "replace", "proof", "response", "persist", "complete"])(
    "commits only the reviewed device across two tabs (%s)",
    async (step) => {
      const storage = createWebBindingsStorage(`ramulus.test.pairing.${step}`);
      const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
      const { routes, grant, token } = sampleBinding(sampleInvitation());
      const encode = (value: ArrayBuffer) => Buffer.from(value).toString("base64url");
      const invitation = {
        ...sampleInvitation(),
        routes,
        publicKey: encode(await crypto.subtle.exportKey("spki", keys.publicKey)),
      };
      const { hostId, dataEpoch, publicKey, id, code } = invitation;
      const input = {
        id,
        code,
        name: grant.name,
        deviceToken: token,
        devicePublicKey: grant.devicePublicKey,
        proof: "P".repeat(43),
      };
      const pending = { invitation, name: "Studio", input };
      const replacement = { ...pending, name: "Another registration" };
      const seen: string[] = [];
      let published = false;
      vi.stubGlobal("navigator", { locks: { request: async (_key: string, write: () => void) => write() } });
      try {
        storage.save({ hosts: [], pending });
        const other = createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
        const discard = () => other.remoteHosts.discardPending();
        const send: typeof fetch = async (request) => {
          const url = new URL(String(request));
          seen.push(url.pathname);
          if (url.pathname === HostAccessRoutes.proof) {
            if (step === "proof") await discard();
            const identity = { hostId, dataEpoch, publicKey, instanceId: "instance" };
            const nonce = url.searchParams.get("nonce")!;
            const signature = await crypto.subtle.sign("Ed25519", keys.privateKey, hostProofPayload(identity, nonce));
            return Response.json({ ...identity, nonce, signature: encode(signature) });
          }
          if (step === "response") await discard();
          return Response.json(grant);
        };
        const directory = {
          async add(binding, enabled = true): Promise<void> {
            if (step === "persist") await discard();
            await controller.saveBinding(hostId, { binding, enabled });
            expect(storage.load().pending).toBeNull();
            published = true;
          },
        } as HostDirectory;
        const controller = createWebRemoteHosts(directory, storage, {
          initialBindings: storage.load(),
          fetchRoute: () => send,
        });
        if (step === "discard") await discard();
        if (step === "replace") {
          storage.save({ hosts: [], pending: replacement });
          await controller.saveBinding("unused");
          expect(controller.remoteHosts.pending()).toEqual(pending);
          await expect(controller.remoteHosts.discardPending()).rejects.toMatchObject({
            code: "host_connections_changed",
          });
        }
        if (step === "complete") await expect(controller.remoteHosts.resume()).resolves.toBe(hostId);
        else await expect(controller.remoteHosts.resume()).rejects.toMatchObject({ code: "host_connections_changed" });
        expect(published).toBe(step === "complete");
        expect(storage.load().hosts).toHaveLength(step === "complete" ? 1 : 0);
        expect(storage.load().pending).toEqual(step === "replace" ? replacement : null);
        expect(seen).toEqual(
          step === "discard" || step === "replace"
            ? []
            : step === "proof"
              ? [HostAccessRoutes.proof]
              : [HostAccessRoutes.proof, HostAccessRoutes.redeem],
        );
      } finally {
        storage.clear();
        vi.unstubAllGlobals();
      }
    },
  );

  function browserSession() {
    const accessToken = "synthetic-browser-session";
    return {
      accessToken,
      controlPlaneUrl: "https://example.invalid",
      refreshToken: "r".repeat(32),
      entitlementsJwt: "e".repeat(32),
      expiresAt: Date.now() + 120_000,
      user: {
        id: "owner",
        email: null,
        emailVerified: false,
        displayName: "Owner",
        avatarUrl: null,
        plan: "free",
        createdAt: 1,
      },
      entitlements: {
        accountId: "owner",
        plan: "free",
        relayTier: "free",
        relayDailyFrameLimit: 0,
        maxOnlineHosts: 1,
        computerLiveRelay: false,
        largeMediaRelay: false,
        cloudSync: false,
        issuedAt: 1,
        expiresAt: 2,
        offlineGraceMs: 0,
      },
    } as const;
  }

  it("finishes a failed last Cloud write on directory refresh after restart without issuing again", async () => {
    const storage = createWebBindingsStorage("ramulus.test.cloud-cleanup");
    const session = browserSession();
    const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const { hostId, dataEpoch, grant, routes } = sampleBinding(sampleInvitation());
    const encode = (bytes: ArrayBuffer) =>
      btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
    const publicKey = encode(await crypto.subtle.exportKey("spki", keys.publicKey));
    const identity = { hostId, dataEpoch, publicKey, instanceId: "instance" };
    const entry = {
      hostId,
      dataEpoch,
      hostPublicKey: publicKey,
      name: "Studio",
      platform: null,
      version: null,
      routes,
      relayEdge: null,
      online: true,
      lastSeenAt: 1,
      boundAt: 1,
    };
    const requests: string[] = [];
    const send: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === HostAccessRoutes.proof) {
        const nonce = url.searchParams.get("nonce")!;
        const signature = await crypto.subtle.sign("Ed25519", keys.privateKey, hostProofPayload(identity, nonce));
        return Response.json({ ...identity, nonce, signature: encode(signature) });
      }
      expect(url.pathname).toBe(HostAccessRoutes.cloudClaim);
      const { devicePublicKey } = JSON.parse(String(init?.body));
      return Response.json({ ...grant, origin: "cloud", devicePublicKey });
    };
    const save = storage.save;
    let failed = false;
    storage.save = (doc) => {
      if (!failed && doc.hosts.length && doc.pendingCloudClaims?.length === 0) {
        failed = true;
        throw new Error("quota exceeded");
      }
      save(doc);
    };
    vi.stubGlobal("navigator", { locks: { request: async (_key: string, write: () => void) => write() } });
    try {
      saveStoredCloudSession(session);
      const directory = {
        add: (binding, enabled = true): Promise<void> => first.saveBinding(hostId, { binding, enabled }),
      } as HostDirectory;
      const first = createWebRemoteHosts(directory, storage, { fetchRoute: () => send });
      await expect(first.remoteHosts.pairCloudHost!(entry, session.accessToken, grant.name)).rejects.toMatchObject({
        code: "cloud_claim_pending",
      });
      expect(failed).toBe(true);
      const initialBindings = storage.load();
      const claim = initialBindings.pendingCloudClaims![0]!;
      expect(initialBindings.hosts[0]?.binding.token).toBe(claim.deviceToken);
      const local = createHostClient({ baseUrl: "https://unused.invalid", fetch: send });
      const store = createHostDirectoryStore(local, () => send, {
        initialHosts: initialBindings.hosts,
        remoteOnly: true,
        reconcileCloudClaims: (hosts, current): Promise<void> => restored.reconcileCloudClaims(hosts, current),
      });
      const restored = createWebRemoteHosts(store.directory, storage, { initialBindings, fetchRoute: () => send });
      try {
        const refresh = (host = entry) => store.directory.reconcileCloudHostRoutes!([host], () => true);
        await refresh({ ...entry, boundAt: 2 });
        await refresh({ ...entry, dataEpoch: "changed" });
        await refresh({ ...entry, hostPublicKey: "X".repeat(43) });
        saveStoredCloudSession({ ...session, controlPlaneUrl: "https://other.invalid" });
        await refresh();
        saveStoredCloudSession({ ...session, user: { ...session.user, id: "other" } });
        await refresh();
        expect(storage.load()).toEqual(initialBindings);
        saveStoredCloudSession(session);
        const newer = { ...claim, operationId: "replacement" };
        storage.save({ ...initialBindings, pendingCloudClaims: [newer] });
        await refresh();
        expect(storage.load().pendingCloudClaims).toEqual([newer]);
        const other = { ...claim, hostId: "other", operationId: "unresolved" };
        storage.save({ ...initialBindings, pendingCloudClaims: [claim, other] });
        expect(await refresh()).toBe(0);
        expect(storage.load()).toEqual({ ...initialBindings, pendingCloudClaims: [other] });
        expect(requests).toEqual([HostAccessRoutes.proof, HostAccessRoutes.cloudClaim]);
      } finally {
        store.dispose?.();
      }
    } finally {
      storage.clear();
      saveStoredCloudSession(null);
      vi.unstubAllGlobals();
    }
  });

  it("ends only the reviewed Cloud preparation after restart and leaves newer tab submissions intact", async () => {
    const storage = createWebBindingsStorage("ramulus.test.cloud-pending");
    const { hostId, dataEpoch, publicKey } = sampleInvitation();
    const entry = {
      hostId,
      dataEpoch,
      hostPublicKey: publicKey,
      name: "Studio",
      platform: null,
      version: null,
      routes: [],
      relayEdge: null,
      online: false,
      lastSeenAt: 1,
      boundAt: 1,
    };
    const claim = {
      operationId: "pending-operation",
      phase: "prepared" as const,
      hostId,
      dataEpoch,
      publicKey,
      accountId: "owner",
      controlPlaneUrl: "https://example.invalid",
      boundAt: 1,
      name: "Test browser",
      devicePublicKey: "D".repeat(43),
      deviceToken: "T".repeat(43),
    };
    const session = browserSession();
    const { accessToken } = session;
    const fetchRoute = vi.fn(() => {
      throw new Error("unexpected route probe");
    });
    const reopen = () =>
      createWebRemoteHosts({} as HostDirectory, storage, {
        initialBindings: storage.load(),
        fetchRoute,
      }).remoteHosts;
    const check = async () => {
      try {
        await reopen().pairCloudHost!(entry, accessToken, "Test browser");
      } catch (error) {
        if (error instanceof CloudClaimNotIssuedError) return error;
        throw error;
      }
      throw new Error("Expected to review the original pairing");
    };
    vi.stubGlobal("navigator", { locks: { request: async (_key: string, write: () => void) => write() } });
    try {
      saveStoredCloudSession(session);
      storage.save({ pending: null, hosts: [], pendingCloudClaims: [claim] });
      await reopen().discardPending();
      expect(storage.load().pendingCloudClaims).toEqual([claim]);
      const original = await check();
      saveStoredCloudSession(session); // Same user, different login.
      await expect(original.end()).rejects.toMatchObject({ code: "cloud_session_changed" });
      const stale = await check();
      const submitted = { ...claim, phase: "submitted" as const };
      storage.save({ ...storage.load(), pendingCloudClaims: [submitted] });
      await expect(stale.end()).rejects.toMatchObject({ code: "cloud_claim_changed" });
      expect(storage.load().pendingCloudClaims).toEqual([submitted]);
      const other = { ...submitted, hostId: "other", operationId: "other-operation" };
      storage.save({ ...storage.load(), pendingCloudClaims: [claim, other] });
      await (await check()).end();
      expect(storage.load().pendingCloudClaims).toEqual([other]);
      expect(fetchRoute).not.toHaveBeenCalled();
    } finally {
      storage.clear();
      saveStoredCloudSession(null);
      vi.unstubAllGlobals();
    }
  });

  it("opens the installed app at a paired workspace without suppressing browser or recovery flows", () => {
    const binding = sampleBinding(sampleInvitation());
    const doc: HostBindingsDocument = { hosts: [{ binding, enabled: true }], pending: null };
    expect(resumePairedApp(doc, "installed")).toBe(true);
    expect(resumePairedApp(doc, "ready")).toBe(false);
    expect(resumePairedApp(doc, "manual")).toBe(false);
    expect(resumePairedApp(doc, undefined)).toBe(false);
    expect(resumePairedApp({ ...doc, hosts: [] }, "installed")).toBe(false);
    expect(resumePairedApp({ ...doc, hosts: [{ binding, enabled: false }] }, "installed")).toBe(false);
    expect(
      resumePairedApp(
        { ...doc, pendingRotation: { hostId: binding.hostId, grantId: binding.grant.id, token: "U".repeat(43) } },
        "installed",
      ),
    ).toBe(false);
    for (const change of [{ expiresAt: Date.now() - 1 }, { revokedAt: Date.now() }]) {
      const invalid = { ...binding, grant: { ...binding.grant, ...change } };
      expect(resumePairedApp({ ...doc, hosts: [{ binding: invalid, enabled: true }] }, "installed")).toBe(false);
    }
  });

  it("resumes only once for a committed, active local grant and stops watching on cleanup", () => {
    const source = sampleInvitation();
    const binding = sampleBinding(source);
    const row = { binding, enabled: true };
    const storage = createWebBindingsStorage("ramulus.test.handoff");
    const resume = vi.fn();
    const stop = watchLocalPairing(storage, resume);
    const signal = (hosts: HostBindingsDocument["hosts"], key = "ramulus.web.remoteBindings.v1") => {
      storage.save({ hosts, pending: null });
      window.dispatchEvent(new StorageEvent("storage", { key }));
    };
    try {
      signal([]);
      signal([row], "other-key");
      signal([{ ...row, enabled: false }]);
      signal([{ ...row, binding: { ...binding, routes: source.routes } }]);
      storage.save({
        hosts: [row],
        pending: {
          invitation: source,
          name: binding.name,
          input: {
            id: source.id,
            code: source.code,
            name: binding.name,
            devicePublicKey: binding.grant.devicePublicKey,
            deviceToken: binding.token,
            proof: "P".repeat(43),
          },
        },
      });
      window.dispatchEvent(new Event("pageshow"));
      storage.save({
        hosts: [row],
        pending: null,
        pendingRotation: { hostId: source.hostId, grantId: binding.grant.id, token: "U".repeat(43) },
      });
      window.dispatchEvent(new Event("pageshow"));
      signal([{ ...row, binding: { ...binding, grant: { ...binding.grant, revokedAt: Date.now() } } }]);
      expect(resume).not.toHaveBeenCalled();
      signal([{ ...row, binding: { ...binding, grant: { ...binding.grant, expiresAt: Date.now() - 1 } } }]);
      signal([row, { ...row, binding: { ...binding, hostId: "other" } }]);
      expect(resume).not.toHaveBeenCalled();
      signal([row]);
      signal([row]);
      expect(resume).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledWith(storage.load());
      watchLocalPairing(storage, resume)();
      signal([row]);
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      stop();
      storage.clear();
    }
  });

  it("stops observing after the invitation window and tolerates unreadable browser storage", () => {
    vi.useFakeTimers();
    const load = vi.fn(() => {
      throw new Error("storage unavailable");
    });
    const resume = vi.fn();
    const stop = watchLocalPairing({ load, save: vi.fn(), clear: vi.fn() }, resume);
    try {
      window.dispatchEvent(new Event("pageshow"));
      expect(load).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(10 * 60_000);
      window.dispatchEvent(new Event("pageshow"));
      expect(load).toHaveBeenCalledOnce();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("encodes and detects universal /invite#<payload> URLs without leaking payloads to server paths", () => {
    const inv = sampleInvitation();
    const webUrl = encodeHostInvitationWebLink(inv, "https://relay.example.com");
    expect(webUrl).toMatch(/^https:\/\/relay\.example\.com\/invite#[A-Za-z0-9_-]+$/);

    // Universal URL parses identically in client SDK (used by both Mobile App and Web Remote shell)
    const parsed = parseHostInviteInput(webUrl);
    expect(parsed.kind).toBe("invitation");
    if (parsed.kind === "invitation") {
      expect(parsed.invitation.hostId).toBe("host-mac-1");
      expect(parsed.invitation.routes[0]?.kind).toBe("relay");
    }

    const url = new URL(webUrl);
    const detected = detectWebRemoteMode(
      { href: url.href, pathname: url.pathname, search: url.search, hash: url.hash },
      { querySelector: () => null },
      undefined,
    );
    expect(detected.remote).toBe(true);
    expect(detected.initialInvite).toBe(encodeHostInvitation(inv));
  });

  it("stays in same-origin mode for normal Host root and /pair#<code> URLs, and activates remote mode on Relay meta tag", () => {
    const localNormal = detectWebRemoteMode(
      { href: "http://192.168.1.42:4317/", pathname: "/", search: "", hash: "" },
      { querySelector: () => null },
      undefined,
    );
    expect(localNormal).toEqual({ remote: false, initialInvite: null });

    const localPair = detectWebRemoteMode(
      {
        href: "http://192.168.1.42:4317/pair#AbCdEf1234567890",
        pathname: "/pair",
        search: "",
        hash: "#AbCdEf1234567890",
      },
      { querySelector: () => null },
      undefined,
    );
    expect(localPair).toEqual({ remote: false, initialInvite: null });

    const relayHosted = detectWebRemoteMode(
      { href: "https://relay.example.com/", pathname: "/", search: "", hash: "" },
      {
        querySelector: (selector: string) =>
          selector.includes("ramulus-web-mode") ? ({ getAttribute: () => "remote" } as unknown as Element) : null,
      },
      undefined,
    );
    expect(relayHosted).toEqual({ remote: true, initialInvite: null });
  });

  it("persists and clears remote Host bindings in localStorage safely", () => {
    const key = `ramulus.test.web.bindings.${Date.now()}`;
    const storage = createWebBindingsStorage(key);
    expect(storage.load()).toEqual({ hosts: [], pending: null });

    storage.save({
      hosts: [],
      pending: null,
    });
    expect(storage.load()).toEqual({ hosts: [], pending: null });
    storage.clear();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("reads the active saved agent tab ID from Workbench UI state for parallel cold-boot prefetch", () => {
    const key = `ramulus.test.ui.${Date.now()}`;
    const loadConversation = vi.fn(async () => {});
    const loadCompanionMessages = vi.fn(async () => {});
    const preload = () => preloadSavedConversation({ loadConversation, loadCompanionMessages }, key);
    preload();
    expect(loadConversation).not.toHaveBeenCalled();
    // The active workspace can be behind another workspace and a legacy group.
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          dest: "workbench",
          ws: "ws-1",
          groups: {
            workbench: { focus: "p1", root: { kind: "pane", id: "p1", tabs: ["agent:old"], act: 0 } },
            "workbench@ws-2": { focus: "p1", root: { kind: "pane", id: "p1", tabs: ["agent:other"], act: 0 } },
            "workbench@ws-1": {
              focus: "p2",
              root: {
                kind: "split",
                id: "s1",
                dir: "row",
                ratio: 0.5,
                a: { kind: "pane", id: "p1", tabs: ["file:ws-1:README.md"], act: 0 },
                b: { kind: "pane", id: "p2", tabs: ["file:ws-1:a.ts", "agent:a-real-persisted"], act: 1 },
              },
            },
          },
        },
        version: 1,
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-real-persisted", { silent: true });

    localStorage.setItem(
      key,
      JSON.stringify({
        active: "agent:a-prefetched-1",
        tabs: ["agent:a-prefetched-1", "file:ws-1:README.md"],
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-prefetched-1", { silent: true });

    localStorage.setItem(
      key,
      JSON.stringify({
        groups: {
          activePaneId: "p-2",
          panes: {
            "p-1": { active: "file:ws-1:a.ts" },
            "p-2": { active: "agent:a-from-pane-2" },
          },
        },
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-from-pane-2", { silent: true });

    // Companion destination active tab unwrapping (`dest: "companion"` + `companion@<id>` scoped group)
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          dest: "companion",
          groups: {
            "companion@companion-01": {
              focus: "p-companion",
              root: { kind: "pane", id: "p-companion", tabs: ["companion:companion-01:talk"], act: 0 },
            },
          },
        },
        version: 1,
      }),
    );
    preload();
    expect(loadCompanionMessages).toHaveBeenCalledWith("companion-01", { silent: true });
    localStorage.removeItem(key);
  });

  it("preloads one selected Companion chat and ignores unrelated, empty or malformed saved tabs", () => {
    const key = "ramulus.test.saved-target";
    const store = { loadConversation: vi.fn(async () => {}), loadCompanionMessages: vi.fn(async () => {}) };
    const pane = (tab: string) => ({ focus: "p", root: { kind: "pane", id: "p", tabs: [tab], act: 0 } });
    const groups = {
      "companion@one": pane("companion-talk:one"),
      // The old creation race could save the default Companion's Talk tab in the new scope.
      "companion@two": pane("companion-talk:one"),
      "workbench@w": pane("file:w:notes"),
      workbench: pane("agent:old"),
    };
    const load = (state: object) => {
      localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
      preloadSavedConversation(store, key);
    };
    load({ dest: "companion", groups, selectedCompanionRef: { companionId: "two" } });
    load({ dest: "companion", groups });
    load({ dest: "workbench", ws: "w", groups, active: "agent:unrelated" });
    load({ dest: "workbench", ws: "other", groups });
    load({ dest: "plans", groups });
    load({ groups: { "workbench@-": { focus: "p", root: { kind: "split" } } } });
    localStorage.setItem(key, "{");
    preloadSavedConversation(store, key);
    localStorage.removeItem(key);
    expect(store.loadCompanionMessages).toHaveBeenCalledExactlyOnceWith("two", { silent: true });
    expect(store.loadConversation).not.toHaveBeenCalled();
  });

  it("uses Stale-While-Revalidate navigation in sw.js, injects HTML early preloader, and omits bulky i18n/Onboarding chunks from SW install precache", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const sw = readFileSync(resolve(import.meta.dirname, "../public/sw.js"), "utf8");
    const viteCfg = readFileSync(resolve(import.meta.dirname, "../vite.config.ts"), "utf8");

    expect(sw).toContain('if (request.mode === "navigate")');
    expect(sw).toContain("if (cached)");
    expect(sw).toContain("event.waitUntil(revalidate)");
    expect(sw).toContain("self.registration.update()");
    expect(viteCfg).not.toContain('chunk.name.startsWith("i18n-")');
    expect(viteCfg).not.toContain('endsWith("/onboarding/Onboarding.tsx")');
    expect(viteCfg).toMatch(/setHeader\("authorization",\s*`Ramulus-Host \$\{token\}`\)/);
  });
});
