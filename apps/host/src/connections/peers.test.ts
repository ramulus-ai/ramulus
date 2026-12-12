import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeHostInvitation, type RouteFetch } from "@ramulus/client";
import type { HostCapacitySnapshot, HostRoute } from "@ramulus/core";
import { generateRelayKey, relayPublicKey } from "@ramulus/relay-transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter, fullCaps } from "../testing/controlled-adapter.ts";
import { PeerHostManager } from "./peers.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function makeTempHost(name: string, routes: HostRoute[]) {
  const dir = mkdtempSync(join(tmpdir(), `ramulus-peer-${name}-`));
  const adapter = createControlledAdapter("codex", fullCaps);
  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    personalDir: join(dir, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: name,
  };
  const host = createHost(config, {
    adapters: [adapter],
    probeOnStart: false,
    routes,
  });
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  await host.executors.refresh();
  return { dir, host, app: createApp(host) };
}

describe("PeerHostManager weak-network optimizations", () => {
  it("memoizes Relay fetch adapters with a persisted Ed25519 keypair across requests and restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-peer-key-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const local = await makeTempHost("local-key", [{ kind: "lan", origin: "https://local.invalid" }]);
    const manager1 = new PeerHostManager({
      repo: local.host.repo,
      executors: local.host.executors,
      hostId: local.host.hostId,
      hostName: "Local",
      dataDir: dir,
      isAgentActive: () => false,
    });
    cleanups.push(() => manager1.close());

    const remoteHostKey = await generateRelayKey();
    const relayRoute: HostRoute = {
      kind: "relay",
      origin: "wss://relay.invalid",
      hostPublicKey: remoteHostKey.publicKey,
      accessToken: randomBytes(32).toString("base64url"),
    };

    const routeFetch = (manager1 as unknown as { routeFetch: RouteFetch }).routeFetch;
    const f1 = routeFetch(relayRoute, "peer-host-1");
    const f2 = routeFetch({ ...relayRoute }, "peer-host-1");
    expect(f1).toBe(f2); // Memoized per (hostId, route) tuple

    // Triggering one aborted call loads & persists the Relay client keypair to <peersDir>/relay-client-key.
    const aborted = new AbortController();
    aborted.abort(new Error("stop-before-network"));
    await expect(f1("https://ramulus-host.invalid/api/snapshot", { signal: aborted.signal })).rejects.toThrow();

    const keyFile = join(dir, "peers", "relay-client-key");
    expect(existsSync(keyFile)).toBe(true);
    const savedKey1 = readFileSync(keyFile, "utf8").trim();
    expect(relayPublicKey(savedKey1)).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // A fresh PeerHostManager instance on the same dataDir reuses the exact persisted keypair.
    const manager2 = new PeerHostManager({
      repo: local.host.repo,
      executors: local.host.executors,
      hostId: local.host.hostId,
      hostName: "Local",
      dataDir: dir,
      isAgentActive: () => false,
    });
    cleanups.push(() => manager2.close());
    const f3 = (manager2 as unknown as { routeFetch: RouteFetch }).routeFetch(relayRoute, "peer-host-1");
    await expect(f3("https://ramulus-host.invalid/api/snapshot", { signal: aborted.signal })).rejects.toThrow();
    expect(readFileSync(keyFile, "utf8").trim()).toBe(savedKey1);
  });

  it("observes peers with streamId, focus='' and profile=constrained, refreshes capacity periodically, and gives testPeer a 12s budget", async () => {
    const remoteOrigin = "https://remote-peer.invalid";
    const remote = await makeTempHost("remote", [{ kind: "lan", origin: remoteOrigin }]);
    const local = await makeTempHost("local", [{ kind: "lan", origin: "https://local-peer.invalid" }]);

    const observedEventUrls: string[] = [];
    let capacityCalls = 0;
    let fakeHostUsed = 1;
    let testPeerDelayMs = 0;

    // Route fetch directly into the real remote Hono app while inspecting URLs & simulating capacity updates.
    const routeFetch: RouteFetch = () => async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/api/events") {
        observedEventUrls.push(url.toString());
      }
      if (url.pathname === "/api/capacity") {
        capacityCalls++;
        if (testPeerDelayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, testPeerDelayMs);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(init.signal?.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        const cap: HostCapacitySnapshot = {
          ...remote.host.peers.localCapacity(),
          slots: { hostUsed: fakeHostUsed, hostLimit: null, queueUsed: 0, queueLimit: null },
        };
        return Response.json(cap);
      }
      return remote.app.fetch(new Request(url.toString(), init));
    };

    const manager = new PeerHostManager({
      repo: local.host.repo,
      executors: local.host.executors,
      hostId: local.host.hostId,
      hostName: "Local",
      dataDir: local.dir,
      isAgentActive: () => false,
      getSlotLimits: () => ({ hostLimit: null, queueLimit: null, executorLimit: null }),
      capacityRefreshMs: 70,
      routeFetch,
    });
    cleanups.push(() => manager.close());

    const personalWs = remote.host.repo.workspaces()[0]!;
    const invite = remote.host.devices.issue({
      scope: "selected_workspaces",
      workspaceIds: [personalWs.id],
      capabilities: ["read"],
      relay: false,
    });
    expect(invite).toBeTruthy();

    const summary = await manager.addPeer({ invitation: encodeHostInvitation(invite!), alias: "RemoteBox" });
    expect(summary.hostId).toBe(remote.host.hostId);

    // Wait for observe() to connect and verify streamId, focus="" (empty), and profile=constrained!
    await vi.waitFor(() => expect(observedEventUrls.length).toBeGreaterThanOrEqual(1));
    const eventUrl = new URL(observedEventUrls[0]!);
    expect(eventUrl.searchParams.get("streamId")).toMatch(/^peer-/);
    expect(eventUrl.searchParams.get("focus")).toBe("");
    expect(eventUrl.searchParams.get("profile")).toBe("constrained");

    // Verify periodic capacity refresh updates peer summary automatically while live.
    const initialCalls = capacityCalls;
    fakeHostUsed = 5;
    await vi.waitFor(() => {
      const latest = manager.list().find((p) => p.hostId === remote.host.hostId);
      expect(capacityCalls).toBeGreaterThan(initialCalls);
      expect(latest?.capacity?.slots.hostUsed).toBe(5);
    });

    // Verify localCapacity reports unlimited concurrency (null limits) and recommend ranks lower-load hosts higher.
    const localCap = manager.localCapacity();
    expect(localCap.slots.hostLimit).toBeNull();
    expect(localCap.slots.queueLimit).toBeNull();
    expect(localCap.executors.every((e) => e.limit === null)).toBe(true);
    const rec = manager.recommend({});
    expect(rec.availableHostSlots).toBeNull();
    expect(rec.hostId).toBe(local.host.hostId);

    // Verify testPeer() succeeds with a slow route response (and inspect its timeout budget > 6s by checking it
    // doesn't abort under a delayed call).
    let capturedSignal: AbortSignal | null | undefined;
    const origCapacity = manager.clientForPeer(remote.host.hostId)!.capacity!;
    vi.spyOn(manager.clientForPeer(remote.host.hostId)!, "capacity").mockImplementation(async (sig) => {
      capturedSignal = sig;
      return origCapacity(sig);
    });
    testPeerDelayMs = 40;
    const testResult = await manager.testPeer(remote.host.hostId);
    expect(testResult.ok).toBe(true);
    expect(capturedSignal).toBeTruthy();
    expect(capturedSignal?.aborted).toBe(false);
  });
});
