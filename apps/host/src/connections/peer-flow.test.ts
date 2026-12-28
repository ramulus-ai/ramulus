import type { CompanionDelegation, HostConnections, PeerHostSummary } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { PeerHostManager, type PeerHostManagerOptions } from "./peers.ts";

const connection = vi.hoisted(() => vi.fn());
vi.mock("@ramulus/client", async (original) => ({
  ...(await original<typeof import("@ramulus/client")>()),
  createRemoteHostConnection: connection,
}));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture() {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const records = new Map<string, PeerHostSummary>();
  const calls: number[] = [];
  const grant = {
    id: "grant",
    capabilities: ["dispatch", "read", "operate"],
    expiresAt: Date.now() + 3600000,
    revokedAt: null,
    workspaceIds: [],
  };
  const route = vi.fn<typeof fetch>(async () => Response.json({ allowCrossHostDelegation: true }));
  const deviceGrant = vi.fn(async () => grant);
  const catalog = vi.fn(),
    online = vi.fn();
  const modes: Array<"event" | "quiet" | "timeout" | "burst"> = [];
  const observe = async function* (_since: number, signal: AbortSignal, open: () => void) {
    const mode = modes.shift();
    if (mode !== "timeout") open();
    if (mode === "event" || mode === "burst") {
      for (let i = 1; i <= (mode === "burst" ? 20 : 1); i++) yield { type: "companion.upserted", seq: i };
    } else if (mode) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 31000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      throw new Error("dropped");
    }
  };
  connection.mockImplementation(({ hostId }: { hostId: string }) => ({
    start: vi.fn(),
    stop: vi.fn(),
    path: () => null,
    subscribe: () => () => {},
    client: {
      deviceGrant,
      snapshot: async () => {
        if (hostId === "a") calls.push(Date.now());
        return { seq: 0, agents: [] };
      },
      observe,
    },
  }));
  const manager = new PeerHostManager({
    repo: {
      peerHosts: () => [...records.values()],
      write: (write: () => void) => write(),
      savePeerHost: (p: PeerHostSummary) => records.set(p.hostId, p),
      deletePeerHost: (id: string) => records.delete(id),
    },
    dataDir: "unused",
    routeFetch: () => route,
    hostId: "local",
    hostName: "Local",
    isAgentActive: () => false,
    onRemoteCompanionCatalogChanged: catalog,
    onPeerOnline: online,
  } as unknown as PeerHostManagerOptions);
  const sync = (...ids: string[]) =>
    manager.syncPairedConnections(
      ids.map((hostId) => ({
        enabled: true,
        binding: {
          hostId,
          name: hostId,
          grant,
          dataEpoch: "e",
          routes: [
            { kind: "lan", origin: "https://first.invalid" },
            { kind: "lan", origin: "https://second.invalid" },
          ],
        },
      })) as unknown as HostConnections["hosts"],
    );
  return { manager, calls, modes, sync, catalog, online, route, grant, deviceGrant };
}

it("backs off for ten early EOFs and resets on a valid event or a stable quiet stream", async () => {
  const { manager, calls, modes, sync } = fixture();
  try {
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000]) {
      const start = calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(calls).toHaveLength(start);
      if (start === 10) modes.push("event");
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(start + 1);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(12);
    modes.push("timeout", "quiet");
    await vi.advanceTimersByTimeAsync(2000 + 31000 + 3999);
    expect(calls).toHaveLength(13);
    await vi.advanceTimersByTimeAsync(1 + 31000 + 1000);
    expect(calls).toHaveLength(15);
  } finally {
    manager.close();
  }
  expect(vi.getTimerCount()).toBe(0);
});
it("isolates manual peer reconnection and separates 20 catalog updates from coming online", async () => {
  const { manager, calls, modes, sync, catalog, online } = fixture();
  try {
    modes.push("burst");
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(online).toHaveBeenCalledOnce();
    expect(catalog).toHaveBeenCalledTimes(20);
    await vi.advanceTimersByTimeAsync(1000);
    sync("a", "b");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    expect(online).toHaveBeenCalledWith("b");
    sync("b");
    sync("a", "b");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(4);
  } finally {
    manager.close();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("rechecks the grant and recipient policy and never reuses the directory scope after re-pairing", async () => {
  const { manager, sync, route, grant, deviceGrant } = fixture();
  const signal = new AbortController().signal;
  try {
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    const first = manager.companionCatalogScope("a", "e");
    expect(first).toBeTruthy();
    expect(await manager.checkCompanionDelivery("a", "e", signal)).toBe(first);
    expect(route).toHaveBeenCalledWith(
      "https://first.invalid/api/companions/defaults",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    route.mockResolvedValueOnce(Response.json({ allowCrossHostDelegation: false }));
    await expect(manager.checkCompanionDelivery("a", "e", signal)).rejects.toMatchObject({ code: "forbidden" });
    sync();
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.companionCatalogScope("a", "e")).not.toBe(first);
    expect(manager.companionCatalogScope("a", "other")).toBeNull();
    deviceGrant.mockResolvedValueOnce({ ...grant, capabilities: ["read", "dispatch"] });
    await expect(manager.checkCompanionDelivery("a", "e", signal)).rejects.toMatchObject({ code: "forbidden" });
    expect(manager.companionCatalogScope("a", "e")).toBeNull();
    expect(route).toHaveBeenCalledTimes(2);
  } finally {
    manager.close();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps receipt scope across disabled management discovery but replaces it on a real grant change", async () => {
  const { manager, sync, grant, deviceGrant } = fixture();
  const signal = new AbortController().signal;
  try {
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    const first = manager.companionCatalogScope("a", "e");
    expect(first).toBeTruthy();
    const advertised = { management: null, ...grant };
    deviceGrant.mockResolvedValueOnce(advertised);
    expect(await manager.checkCompanionDelivery("a", "e", signal)).toBe(first);
    expect(await manager.checkCompanionDelivery("a", "e", signal)).toBe(first);
    deviceGrant.mockResolvedValueOnce({ ...grant, expiresAt: grant.expiresAt - 1 });
    expect(await manager.checkCompanionDelivery("a", "e", signal)).not.toBe(first);
  } finally {
    manager.close();
  }
});

it("does not repeat a POST on a second route when a reply might have been lost", async () => {
  const { manager, sync, route } = fixture();
  try {
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    route.mockRejectedValueOnce(new Error("lost"));
    await expect(
      manager.relayCompanionDelegation("a", { delegation: { delegationId: "id" } as CompanionDelegation }),
    ).rejects.toThrow("lost");
    expect(route).toHaveBeenCalledTimes(1);
  } finally {
    manager.close();
  }
});

it("requires an explicit missing receipt before allowing redelivery", async () => {
  const { manager, sync, route } = fixture();
  try {
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    for (const [status, code, expected] of [
      [403, "not_found", "forbidden"],
      [404, "route_missing", "peer_unavailable"],
      [500, "not_found", "peer_unavailable"],
      [404, "not_found", "not_found"],
    ] as const) {
      route.mockResolvedValueOnce(Response.json({ error: { code } }, { status }));
      await expect(manager.getPeerDelegationStatus("a", "id")).rejects.toMatchObject({ code: expected });
    }
  } finally {
    manager.close();
  }
});

it("sends once on the route where the current policy was confirmed after a failed read", async () => {
  const { manager, sync, route } = fixture();
  try {
    sync("a");
    await vi.advanceTimersByTimeAsync(0);
    route.mockRejectedValueOnce(new Error("route down"));
    await manager.checkCompanionDelivery("a", "e", new AbortController().signal);
    await manager.relayCompanionDelegation("a", { delegation: { delegationId: "id" } as CompanionDelegation });
    expect(route).toHaveBeenCalledTimes(3);
    expect(route).toHaveBeenLastCalledWith(
      "https://second.invalid/api/companions/relay/delegations",
      expect.objectContaining({ method: "POST" }),
    );
  } finally {
    manager.close();
  }
});
