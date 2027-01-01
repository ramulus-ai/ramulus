// @vitest-environment happy-dom
import { type ConnectionStatus, createHostDirectoryStore, saveStoredCloudSession } from "@ramulus/client";
import {
  type CloudHostDirectoryEntry,
  HostAccessRoutes,
  HostConnections,
  hostProofPayload,
  type RemoteHostBinding,
} from "@ramulus/core";
import { mountWorkbench } from "@ramulus/workbench-ui";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopBootstrapArgs } from "./boot.ts";
import { startDesktopWorkbench } from "./bootstrap.ts";

vi.mock("@ramulus/workbench-ui", () => ({
  mountWorkbench: vi.fn(),
  preloadSavedConversation: vi.fn(),
  readSavedPriorityHostKey: vi.fn(),
  setWindowInactive: vi.fn(),
}));
vi.mock("@ramulus/client", async (original) => ({
  ...(await original<typeof import("@ramulus/client")>()),
  createHostDirectoryStore: vi.fn(),
}));

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  saveStoredCloudSession(null);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const connection = { baseUrl: "http://127.0.0.1:4317", token: "synthetic-local" };
const unavailable = { ...connection, token: null };
type GetHost = DesktopBootstrapArgs["bridge"]["host"];

function boot(host: GetHost = async () => connection) {
  const replaceBindings = vi.fn(async (_rows: HostConnections["hosts"]) => {});
  let localConnection: ConnectionStatus = "connecting";
  const listeners = new Set<() => void>();
  vi.mocked(createHostDirectoryStore).mockImplementationOnce(
    (_client, _route, options) =>
      ({
        start: vi.fn(),
        getState: () => ({ hostSources: [{ local: true, connection: localConnection }] }),
        subscribeTree(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        directory: {
          replaceBindings,
          add: (binding: RemoteHostBinding, enabled: boolean) =>
            options!.saveBinding!(binding.hostId, { binding, enabled }),
        },
      }) as unknown as ReturnType<typeof createHostDirectoryStore>,
  );
  const bridge: Partial<DesktopBootstrapArgs["bridge"]> = {
    host,
    onWindowFullscreenChanged: () => () => {},
    getWindowFullscreen: async () => false,
  };
  startDesktopWorkbench({
    root: document.createElement("div"),
    bridge: bridge as DesktopBootstrapArgs["bridge"],
    connection,
    savedBindings: null,
    storageError: null,
  });
  return {
    initialBindings: vi.mocked(mountWorkbench).mock.calls.at(-1)![1].initialHostBindings!,
    publishLocal(status: ConnectionStatus) {
      localConnection = status;
      for (const listener of listeners) listener();
    },
    remoteHosts: vi.mocked(mountWorkbench).mock.calls.at(-1)![1].platform!.remoteHosts!,
    connect: vi.mocked(mountWorkbench).mock.calls.at(-1)![1].platform!.remoteHosts!.pairCloudHost!,
    reconcile: vi.mocked(createHostDirectoryStore).mock.calls.at(-1)![2]!.reconcileCloudClaims!,
    replaceBindings,
  };
}

function mockRegistry() {
  const read = vi.fn(async () => Response.json({ revision: 1, desktopImported: true, hosts: [], reviews: [] }));
  vi.stubGlobal("fetch", read);
  return read;
}

it("loads saved Hosts when the local Host becomes live after an unavailable startup", async () => {
  const read = mockRegistry();
  const app = boot(vi.fn<GetHost>().mockResolvedValueOnce(unavailable).mockResolvedValue(connection));
  await app.initialBindings;
  app.publishLocal("reconnecting");
  expect(read).not.toHaveBeenCalled();
  app.publishLocal("live");
  app.publishLocal("live");
  await vi.waitFor(() => expect(app.replaceBindings).toHaveBeenCalledExactlyOnceWith([]));
  expect(read).toHaveBeenCalledOnce();
});

it.each([true, false])("settles an overlapping startup read before retrying (available: %s)", async (available) => {
  const read = mockRegistry();
  const host = vi
    .fn<GetHost>()
    .mockResolvedValueOnce(available ? connection : unavailable)
    .mockResolvedValue(connection);
  const app = boot(host);
  app.publishLocal("live");
  app.publishLocal("live");
  await app.initialBindings;
  await vi.waitFor(() => expect(app.replaceBindings).toHaveBeenCalledExactlyOnceWith([]));
  expect(read).toHaveBeenCalledOnce();
  expect(host).toHaveBeenCalledTimes(available ? 1 : 2);
});

it("does not start a recovery read after the window closes", async () => {
  const read = mockRegistry();
  const app = boot(vi.fn<GetHost>().mockResolvedValueOnce(unavailable).mockResolvedValue(connection));
  app.publishLocal("live");
  window.dispatchEvent(new Event("pagehide"));
  await app.initialBindings;
  expect(read).not.toHaveBeenCalled();
});

it("never applies a stale resume or discard to a replacement review after refreshing the registry", async () => {
  const hostId = "remote";
  const id = "invite";
  const code = "A".repeat(43);
  const expiresAt = Date.now() + 60000;
  const review: HostConnections["reviews"][number] = {
    invitation: {
      id,
      hostId,
      code,
      expiresAt,
      dataEpoch: "epoch",
      publicKey: "K".repeat(43),
      routes: [{ kind: "lan", origin: "https://studio.local:4317" }],
    },
    input: {
      id,
      code,
      name: "Desktop",
      deviceToken: "T".repeat(43),
      devicePublicKey: "D".repeat(43),
      proof: "P".repeat(43),
    },
    preview: {
      id,
      hostId,
      name: "Studio",
      expiresAt,
      paths: ["lan"],
      capabilities: ["read"],
      workspaceIds: [],
      scope: "all_workspaces",
    },
  };
  let saved = HostConnections.parse({ revision: 1, desktopImported: true, hosts: [], reviews: [review] });
  const effects: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path !== HostAccessRoutes.connections || init?.method === "PUT") effects.push(path);
    return Response.json(saved);
  });
  const { remoteHosts } = boot();
  await vi.waitFor(() => expect(remoteHosts.pending()?.name).toBe("Studio"));
  const displayed = remoteHosts.pending();
  saved = { ...saved, revision: 2, reviews: [{ ...review, input: { ...review.input, deviceToken: "R".repeat(43) } }] };
  await expect(remoteHosts.resume(displayed)).rejects.toMatchObject({ code: "host_connections_changed" });
  await expect(remoteHosts.discardPending(displayed)).rejects.toMatchObject({ code: "host_connections_changed" });
  expect(effects).toEqual([]);
});

it("recovers a failed Cloud pairing cleanup from the Host registry after renderer restart without issuing again", async () => {
  const accessToken = "synthetic-desktop";
  saveStoredCloudSession({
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
  });
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url");
  const identity = { hostId: "host_alpha", dataEpoch: "epoch_1", publicKey, instanceId: "instance" };
  const entry: CloudHostDirectoryEntry = {
    hostId: identity.hostId,
    dataEpoch: identity.dataEpoch,
    hostPublicKey: publicKey,
    name: "Studio",
    platform: null,
    version: null,
    routes: [{ kind: "lan", origin: "https://studio.local:4317" }],
    relayEdge: null,
    online: true,
    lastSeenAt: 1,
    boundAt: 1,
  };
  let saved: HostConnections = { revision: 1, desktopImported: true, hosts: [], reviews: [] };
  let failed = false;
  const remote: string[] = [];
  const send: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === HostAccessRoutes.connections) {
      if (init?.method === "PUT") {
        const next = HostConnections.parse(JSON.parse(String(init.body)));
        expect(next.revision).toBe(saved.revision);
        if (!failed && next.hosts.length && !next.pendingCloudClaims?.length) {
          failed = true;
          throw new Error("registry storage unavailable");
        }
        saved = { ...next, revision: saved.revision + 1 };
      }
      return Response.json(saved);
    }
    remote.push(url.pathname);
    if (url.pathname === HostAccessRoutes.proof) {
      const nonce = url.searchParams.get("nonce")!;
      const signature = await crypto.subtle.sign("Ed25519", keys.privateKey, hostProofPayload(identity, nonce));
      return Response.json({ ...identity, nonce, signature: Buffer.from(signature).toString("base64url") });
    }
    expect(url.pathname).toBe(HostAccessRoutes.cloudClaim);
    const { devicePublicKey } = JSON.parse(String(init?.body));
    expect(saved.pendingCloudClaims?.[0]).toMatchObject({ phase: "submitted", devicePublicKey });
    return Response.json({
      id: "grant_1",
      origin: "cloud",
      name: "Desktop",
      devicePublicKey,
      expiresAt: Date.now() + 86400000,
      revokedAt: null,
      paths: ["lan"],
      workspaceIds: ["ws_1"],
      scope: "selected_workspaces",
      capabilities: ["read", "operate"],
    });
  };
  vi.stubGlobal("fetch", send);
  const first = boot();
  await expect(first.connect(entry, accessToken, "Desktop")).rejects.toMatchObject({ code: "cloud_claim_pending" });
  expect(failed).toBe(true);
  const row = saved.hosts[0]!;
  expect(saved.pendingCloudClaims?.[0]?.deviceToken).toBe(row.binding.token);
  window.dispatchEvent(new Event("pagehide"));
  const restored = boot();
  await vi.waitFor(() => expect(restored.replaceBindings).toHaveBeenCalledWith([row]));
  await restored.reconcile([entry], () => false);
  expect(saved.pendingCloudClaims).toHaveLength(1);
  // A second window saves an unrelated connection after this renderer loaded.
  const peer = { ...row, binding: { ...row.binding, hostId: "other", token: "b".repeat(43) } };
  saved = { ...saved, revision: saved.revision + 1, hosts: [row, peer] };
  await restored.reconcile([entry], () => true);
  expect(saved.pendingCloudClaims).toEqual([]);
  expect(saved.hosts).toEqual([row, peer]);
  await vi.waitFor(() => expect(restored.replaceBindings).toHaveBeenLastCalledWith([row, peer]));
  expect(remote).toEqual([HostAccessRoutes.proof, HostAccessRoutes.cloudClaim]);
});
