import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayHostStateSnapshot } from "@ramulus/relay-transport";
import * as relayTransport from "@ramulus/relay-transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonMediaRelayStatusNotify } from "../computer/ipc-client.ts";
import type { HostInstance } from "../host.ts";
import { RelayRegions, relayBudgetSignal, relayRequestMetered } from "./relay-regions.ts";
import { isRustRelayMuxEnabled, startConfiguredRelay } from "./relay-runtime.ts";

it("retires only that registration's full media allowance, including a missed downgrade and a generation change", () => {
  const regions = new RelayRegions(2);
  const up = { state: "connected", connected: true, error: null, tier: "self_hosted", generation: 1 } as const;
  const req = () => new Request("https://host.invalid/api/test", { headers: { "x-ramulus-relay-metered": "0" } });
  expect(relayBudgetSignal(req())).toBeUndefined();
  const initial = regions.bind(req(), 1);
  expect(relayBudgetSignal(initial)?.aborted).toBe(true);
  regions.update(0, up);
  regions.update(1, up);
  const a = regions.bind(req(), 0);
  const b = regions.bind(req(), 1);
  expect(relayBudgetSignal(initial)?.aborted).toBe(true);
  const changed = vi.fn();
  relayBudgetSignal(b)?.addEventListener("abort", changed);
  regions.update(1, { ...up, quotaState: "near_limit" });
  regions.update(1, up);
  expect(changed).toHaveBeenCalledOnce();
  expect([a, b].map(relayRequestMetered)).toEqual([false, true]);
  const fresh = regions.bind(req(), 1);
  expect(relayBudgetSignal(fresh)?.aborted).toBe(false);
  regions.update(1, { ...up, generation: 2 });
  expect([a, b, fresh].map(relayRequestMetered)).toEqual([false, true, true]);
  regions.close();
  expect(relayBudgetSignal(a)?.aborted).toBe(true);
  expect(relayBudgetSignal(regions.bind(req(), 0))?.aborted).toBe(true);
});

describe("relay-runtime RAMULUS_RUST_RELAY_MUX canary", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("configures Rust RelayMux via media.relay.configure, mirrors status notifications, and stops cleanly on close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-rust-relay-"));
    dirs.push(dir);

    const ipcEmitter = new EventEmitter();
    const configureCalls: Array<Record<string, unknown>> = [];
    const ipc = Object.assign(ipcEmitter, {
      isConnected: () => true,
      helloInfo: () => ({
        capabilities: {
          pointerShape: true,
          backgroundInput: true,
          media: {
            rustWebrtc: true,
            hevcWebrtc: true,
            opusAudio: true,
            directWs: true,
            browserMedia: true,
            inputFastPath: true,
            relayMux: true,
            relayMuxBridgeAuth: true,
            relayMuxProbe: true,
          },
        },
      }),
      mediaRelayStatus: vi.fn(async () => ({ connected: true })),
      mediaRelayProbe: vi.fn(async () => ({ acknowledged: true })),
      mediaRelayConfigure: vi.fn(async (params: Record<string, unknown>) => {
        configureCalls.push(params);
        return {
          enabled: Boolean(params.enabled),
          state: params.enabled ? "connecting" : "idle",
          connected: false,
          error: null,
          hostPublicKey: "pub",
          edgeRegion: null,
          edgeRttMs: null,
          tier: null,
          quotaState: null,
          quotaResetAt: null,
          webAppUrl: null,
          activeSessions: 0,
          activeStreams: 0,
          directMediaFramesForwarded: 0,
        } satisfies DaemonMediaRelayStatusNotify;
      }),
    });

    const statuses: Array<Record<string, unknown>> = [];
    const host = {
      hostId: "host-rust-relay-1",
      config: { dataDir: dir, port: 4812 },
      computer: { ipc },
      companion: { listPublicHooks: () => [] },
      repo: { subscribe: () => () => {} },
      cloudAccount: { getEntitlementsJwt: () => "jwt-test", notifyRoutesChanged: vi.fn() },
      remoteAccess: {
        getRelayRuntimeConfig: () => null,
        setRelayStatus: (s: Record<string, unknown>) => statuses.push(s),
      },
      setRelayRoute: vi.fn(),
    } as unknown as HostInstance;

    const env: NodeJS.ProcessEnv = {
      RAMULUS_RUST_RELAY_MUX: "1",
      RAMULUS_RELAY_URL: "wss://relay.example.com",
      RAMULUS_RELAY_REGISTRATION_TOKEN: "reg_token_012345678901234567890123456789",
      RAMULUS_RELAY_ACCESS_TOKEN: "acc_token_012345678901234567890123456789",
    };

    expect(isRustRelayMuxEnabled(host, env)).toBe(true);
    expect(isRustRelayMuxEnabled(host, { ...env, RAMULUS_RUST_RELAY_MUX: "0" })).toBe(false);

    const dispatched: Array<{ url: string; peerKey: string | null }> = [];
    const handle = await startConfiguredRelay(host, env, async (request, peer) => {
      expect(request.headers.has("x-ramulus-relay-bridge")).toBe(false);
      expect(request.headers.has("x-ramulus-relay-peer-key")).toBe(false);
      if (request.method === "POST") {
        expect(await request.text()).toBe("upload");
        expect(request.signal.aborted).toBe(false);
      }
      dispatched.push({ url: new URL(request.url).pathname, peerKey: peer?.key ?? null });
      return new Response("ok-bridge");
    });
    expect(handle).not.toBeNull();
    expect(configureCalls).toHaveLength(1);
    expect(configureCalls[0]).toMatchObject({
      enabled: true,
      relayUrl: "wss://relay.example.com",
      hostId: "host-rust-relay-1",
      entitlementsJwt: "jwt-test",
    });
    const bridgeOrigin = String(configureCalls[0]?.localHttpOrigin ?? "");
    expect(bridgeOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const token = String(configureCalls[0]?.bridgeToken);
    expect(token).toHaveLength(43);
    // Match the daemon's one-connection-per-request bridge. Disconnect
    // explicitly destroys every open socket, including idle keep-alives.
    const peer = { "x-ramulus-relay-peer-key": "peer-key-1", connection: "close" };
    for (const headers of [peer, { ...peer, "x-ramulus-relay-bridge": "x".repeat(43) }]) {
      const denied = await fetch(`${bridgeOrigin}/api/host/identity`, { headers });
      expect(denied.status).toBe(403);
    }
    expect(dispatched).toHaveLength(0);
    const bridgeRes = await fetch(`${bridgeOrigin}/api/host/identity?nonce=test`, {
      method: "POST",
      body: "upload",
      headers: { ...peer, "x-ramulus-relay-bridge": token },
    });
    expect(bridgeRes.status).toBe(200);
    expect(await bridgeRes.text()).toBe("ok-bridge");
    expect(dispatched).toEqual([{ url: "/api/host/identity", peerKey: "peer-key-1" }]);

    // Simulate Rust daemon reporting connected + edge metadata
    ipcEmitter.emit("media.relay.status", {
      enabled: true,
      state: "connected",
      connected: true,
      error: null,
      hostPublicKey: "pub",
      edgeRegion: "SJC",
      edgeRttMs: 18,
      tier: "pro",
      quotaState: "ok",
      quotaResetAt: null,
      webAppUrl: "https://app.ramulus.dev/invite",
      activeSessions: 1,
      activeStreams: 2,
      directMediaFramesForwarded: 120,
    } satisfies DaemonMediaRelayStatusNotify);

    expect(handle?.connected).toBe(true);
    expect(statuses.some((s) => s.connected === true && s.edgeRegion === "SJC" && s.edgeRttMs === 18)).toBe(true);
    expect(host.cloudAccount?.notifyRoutesChanged).toHaveBeenCalledTimes(2);

    expect(await handle?.probeNow()).toBe(true);
    expect(ipc.mediaRelayProbe).toHaveBeenCalledWith(3000, expect.any(AbortSignal));
    expect(ipc.mediaRelayStatus).not.toHaveBeenCalled();
    ipc.mediaRelayProbe.mockResolvedValueOnce({ acknowledged: false });
    expect(await handle?.probeNow(500)).toBe(false);
    expect(handle?.connected).toBe(true);
    const staleProbe = handle?.probeNow(500);
    ipcEmitter.emit("disconnected", null);
    expect(await staleProbe).toBe(false);
    ipcEmitter.emit("media.relay.status", { connected: true, state: "connected", edgeRegion: "stale" });
    expect(await handle?.probeNow()).toBe(false);
    expect(ipc.mediaRelayProbe).toHaveBeenCalledTimes(3);
    const staleRequest = await fetch(`${bridgeOrigin}/api/host/identity`, {
      headers: { ...peer, "x-ramulus-relay-bridge": token },
    });
    expect(staleRequest.status).toBe(403);
    expect(dispatched).toHaveLength(1);
    expect(handle?.connected).toBe(false);
    expect(statuses.at(-1)).toMatchObject({ connected: false, edgeRegion: null, tier: null });
    ipcEmitter.emit("connected", ipc.helloInfo());
    await vi.waitFor(() => expect(configureCalls).toHaveLength(2));
    await handle?.close();
    expect(statuses.at(-1)).toMatchObject({ state: "off", connected: false, hostPublicKey: null, regions: [] });
    expect(configureCalls).toHaveLength(3);
    expect(configureCalls[2]).toMatchObject({ enabled: false });
    expect(ipcEmitter.listenerCount("connected")).toBe(0);
    expect(ipcEmitter.listenerCount("disconnected")).toBe(0);
  });

  it("connects to additional regional Relays and publishes every verified route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-regional-relay-"));
    dirs.push(dir);
    const hostId = "regional-host";
    const registrationToken = "r".repeat(43);
    const accessToken = "a".repeat(43);
    const relayUrls = ["wss://relay-one.example.com", "wss://relay-two.example.com"];
    const setRelayRoutes = vi.fn();
    let releasePrimary!: (result: boolean) => void;
    const stalled = new Promise<boolean>((resolve) => {
      releasePrimary = resolve;
    });
    const primaryProbe = vi.fn(() => stalled);
    const secondaryProbe = vi.fn(async () => true);
    const relayStatuses: Array<(snapshot: RelayHostStateSnapshot) => void> = [];
    const startRelayHost = vi.spyOn(relayTransport, "startRelayHost").mockImplementation((options) => {
      relayStatuses.push(options.onStateChange ?? (() => {}));
      const primary = relayStatuses.length === 1;
      return {
        connected: !primary,
        state: primary ? "error" : "connected",
        lastError: primary ? "primary unavailable" : null,
        syncPublicHooks: vi.fn(),
        probeNow: primary ? primaryProbe : secondaryProbe,
        close: vi.fn(async () => {}),
      };
    });
    const host = {
      hostId,
      config: { dataDir: dir, port: 4317 },
      companion: { listPublicHooks: () => [] },
      repo: { subscribe: () => () => {} },
      cloudAccount: { getEntitlementsJwt: () => null, notifyRoutesChanged: vi.fn() },
      remoteAccess: {
        natTraversalSignal: new AbortController().signal,
        getRelayRuntimeConfig: () => null,
        setRelayStatus: vi.fn(),
      },
      devices: { check: () => null, watch: () => () => {} },
      identity: { identity: { instanceId: "instance-1" } },
      setRelayRoute: vi.fn(),
      setRelayRoutes,
    } as unknown as HostInstance;
    const env: NodeJS.ProcessEnv = {
      RAMULUS_RELAY_URL: relayUrls[0],
      RAMULUS_RELAY_ADDITIONAL_URLS: `${relayUrls[1]},wss://RELAY-one.example.com:443/,wss://relay-two.example.com:443`,
      RAMULUS_RELAY_PEER_UDP_ENDPOINT: "udp://203.0.113.1:4319",
      RAMULUS_RELAY_PEER_WEBRTC: "1",
      RAMULUS_RELAY_REGISTRATION_TOKEN: registrationToken,
      RAMULUS_RELAY_ACCESS_TOKEN: accessToken,
    };
    try {
      const requests: Request[] = [];
      const connector = await startConfiguredRelay(host, env, (request, peer) => {
        requests.push(request);
        return Response.json({
          udp: !!peer?.issuePeerRelay,
          ice: !!peer?.answerPeerIce,
        });
      });
      expect(connector).not.toBeNull();
      await vi.waitFor(() => expect(connector?.connected).toBe(true));
      expect(await connector?.probeNow(1000)).toBe(true);
      expect(primaryProbe).toHaveBeenCalledWith(1000);
      expect(secondaryProbe).toHaveBeenCalledWith(1000);
      releasePrimary(false);
      secondaryProbe.mockRejectedValueOnce(new Error("unavailable"));
      expect(await connector?.probeNow(1000)).toBe(false);
      const signals = await Promise.all(
        startRelayHost.mock.calls.map(async ([options]) => {
          const result = await options.fetch(
            new Request("https://host.invalid/api/host/identity"),
            "a".repeat(43),
            "b".repeat(43),
            vi.fn(),
          );
          return result.json();
        }),
      );
      expect(signals).toEqual([
        { udp: true, ice: true },
        { udp: false, ice: false },
      ]);
      expect(setRelayRoutes).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ origin: relayUrls[0] }),
          expect.objectContaining({ origin: relayUrls[1] }),
        ]),
      );
      relayStatuses[1]?.({
        state: "connected",
        connected: true,
        error: null,
        edgeRegion: "secondary",
        edgeRttMs: 12,
        tier: "self_hosted",
        quotaState: "ok",
        webAppUrl: null,
      });
      expect(host.remoteAccess.setRelayStatus).toHaveBeenCalledWith(
        expect.objectContaining({ connected: true, edgeRegion: "secondary" }),
      );
      expect(connector?.state).toBe("connected");
      expect(connector?.lastError).toBeNull();
      const [primary, secondary] = startRelayHost.mock.calls.map(([options]) => options);
      expect(secondary?.secondary).toBe(true);
      expect(secondary?.onPublicWebhook).toBeUndefined();
      expect(secondary?.publicHooks).toBeUndefined();
      expect(primary?.allowSmallUploadCredits?.()).toBe(false);
      expect(secondary?.allowSmallUploadCredits?.()).toBe(true);
      const up = { state: "connected", connected: true, error: null, generation: 2 } as const;
      const down = { state: "error", connected: false, error: "offline", generation: 2 } as const;
      relayStatuses[0]?.({
        ...up,
        tier: "free",
        edgeRegion: "primary",
        quotaState: "near_limit",
        quotaResetAt: 3456,
        webAppUrl: "https://primary.example.com/invite",
      });
      const forged = () =>
        new Request("https://host.invalid/api/test", { headers: { "x-ramulus-relay-metered": "0" } });
      expect(relayRequestMetered(forged())).toBeUndefined();
      await primary?.fetch(forged(), "a".repeat(43));
      await secondary?.fetch(forged(), "a".repeat(43));
      expect(requests.map(relayRequestMetered)).toEqual([true, true, true, false]);
      relayStatuses[0]?.(down);
      const calls = vi.mocked(host.cloudAccount!.notifyRoutesChanged).mock.calls.length;
      relayStatuses[0]?.({ ...up, generation: 1 });
      relayStatuses[0]?.(down);
      expect(host.cloudAccount?.notifyRoutesChanged).toHaveBeenCalledTimes(calls);
      expect(connector?.connected).toBe(true);
      expect(connector?.state).toBe("connected");
      expect(connector?.lastError).toBeNull();
      expect(host.remoteAccess.setRelayStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({
          edgeRegion: "secondary",
          quotaResetAt: null,
          tier: "self_hosted",
          error: null,
          webAppUrl: null,
        }),
      );
      relayStatuses[1]?.({ ...up, tier: "free", webAppUrl: "https://secondary.example.com/invite" });
      expect(relayRequestMetered(requests[3]!)).toBe(true);
      expect(secondary?.allowSmallUploadCredits?.()).toBe(false);
      relayStatuses[1]?.(down);
      expect(connector?.state).toBe("error");
      expect(connector?.lastError).toBe("offline");
      expect(host.remoteAccess.setRelayStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({
          connected: false,
          edgeRegion: null,
          edgeRttMs: null,
          tier: null,
          webAppUrl: null,
          quotaState: null,
        }),
      );
      relayStatuses[0]?.({ ...up, generation: 3, tier: "pro", webAppUrl: "https://primary.example.com/invite" });
      expect(primary?.allowSmallUploadCredits?.()).toBe(true);
      expect(relayRequestMetered(requests[2]!)).toBe(true);
      await primary?.fetch(forged(), "a".repeat(43));
      const original = requests.at(-1)!;
      expect(relayRequestMetered(original)).toBe(false);
      const stillUp = { ...up, generation: 3, tier: "pro", webAppUrl: "https://primary.example.com/invite" };
      relayStatuses[0]?.({ ...stillUp, quotaState: "near_limit" });
      relayStatuses[0]?.({ ...stillUp, quotaState: "ok" });
      expect(relayRequestMetered(original)).toBe(true);
      expect(primary?.allowSmallUploadCredits?.()).toBe(true);
      relayStatuses[1]?.({ ...down, generation: 4, superseded: true });
      expect(setRelayRoutes).toHaveBeenLastCalledWith([expect.objectContaining({ origin: relayUrls[0] })]);
      expect(connector?.connected).toBe(true);
      await connector?.close();
      expect(host.remoteAccess.setRelayStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({
          state: "off",
          connected: false,
          hostPublicKey: null,
          regions: [],
        }),
      );
      expect(host.setRelayRoute).toHaveBeenLastCalledWith(null);
      expect(await connector?.probeNow()).toBe(false);
      expect(primaryProbe).toHaveBeenCalledTimes(2);
      const statuses = vi.mocked(host.remoteAccess.setRelayStatus).mock.calls.length;
      relayStatuses[1]?.({ ...up, generation: 3 });
      expect(host.remoteAccess.setRelayStatus).toHaveBeenCalledTimes(statuses);
      expect(connector?.state).toBe("closed");
      expect(connector?.connected).toBe(false);
    } finally {
      startRelayHost.mockRestore();
    }
  });
});
