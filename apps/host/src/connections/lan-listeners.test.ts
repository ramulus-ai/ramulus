import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLanListeners } from "./lan-listeners.ts";

const cleanup: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture() {
  const published = new EventEmitter();
  const publish = vi.fn((ips?: string[]) => {
    published.emit("routes", ips);
  });
  const servers = new Map<string, Server>();
  const ports = new Map<string, number>();
  const listIps = vi.fn(() => ["wifi", "vpn"]);
  const detach = vi.fn();
  const listen = vi.fn((ip: string) => {
    const server = createServer().listen(ports.get(ip) ?? 0, "127.0.0.1");
    servers.set(ip, server);
    return server;
  });
  const manager = createLanListeners({
    port: 1234,
    enabled: () => true,
    listIps,
    listen,
    attach: () => detach,
    publish,
  });
  cleanup.push(manager.close);
  async function tick(ms: number) {
    const next = once(published, "routes");
    await vi.advanceTimersByTimeAsync(ms);
    await next;
  }
  return { ...manager, servers, ports, listIps, listen, detach, publish, tick };
}

describe("secondary LAN listeners", () => {
  it("recovers a late port release without an interface change or interrupting a healthy listener", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = fixture();
    const blocker = createServer().listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP port");
    f.ports.set("vpn", address.port);
    try {
      await f.sync(true);
      for (const delay of [2_000, 10_000, 60_000, 60_000]) {
        expect(f.publish).toHaveBeenLastCalledWith(["wifi"]);
        await f.tick(delay);
      }
      expect(warning).toHaveBeenCalledTimes(4);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
    await vi.advanceTimersByTimeAsync(59_999);
    expect(f.publish).toHaveBeenLastCalledWith(["wifi"]);
    await f.tick(1);
    expect(f.publish).toHaveBeenLastCalledWith(["wifi", "vpn"]);
    expect(f.listen.mock.calls.flat().filter((ip) => ip === "wifi")).toHaveLength(1);
    expect(f.detach).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("withdraws a closed listener and ignores late events from its previous socket", async () => {
    const f = fixture();
    await Promise.all([f.sync(true), f.sync(true)]);
    expect(f.listen).toHaveBeenCalledTimes(2);
    const old = f.servers.get("vpn")!;
    await new Promise<void>((resolve) => old.close(() => resolve()));
    expect(f.publish).toHaveBeenLastCalledWith(["wifi"]);
    await f.tick(2_000);
    expect(f.publish).toHaveBeenLastCalledWith(["wifi", "vpn"]);
    old.emit("error", Object.assign(new Error(), { syscall: "accept", code: "EBADF" }));
    expect(f.detach).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("replaces an invalid accept socket and leaves transient errors alone", async () => {
    const f = fixture();
    await f.sync(true);
    const vpn = f.servers.get("vpn")!;
    vpn.emit("error", Object.assign(new Error(), { syscall: "accept", code: "ECONNABORTED" }));
    expect(f.detach).not.toHaveBeenCalled();
    vpn.emit("error", Object.assign(new Error(), { syscall: "accept", code: "EINVAL" }));
    expect(vpn.listening).toBe(false);
    expect(f.publish).toHaveBeenLastCalledWith(["wifi"]);
    await f.tick(2_000);
    expect(f.servers.get("vpn")).not.toBe(vpn);
    expect(f.publish).toHaveBeenLastCalledWith(["wifi", "vpn"]);
    expect(f.detach).toHaveBeenCalledOnce();
  });

  it("handles interface loss and return, then cancels retries on disable and shutdown", async () => {
    const f = fixture();
    await f.sync(true);
    const wifi = f.servers.get("wifi");
    f.listIps.mockReturnValueOnce(["wifi"]);
    await f.sync(true);
    expect(f.publish).toHaveBeenLastCalledWith(["wifi"]);
    expect(vi.getTimerCount()).toBe(0);
    await f.sync(true);
    expect(f.servers.get("wifi")).toBe(wifi);
    expect(f.publish).toHaveBeenLastCalledWith(["wifi", "vpn"]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    f.listIps.mockImplementation(() => {
      throw new Error("interfaces unavailable");
    });
    await f.sync(true);
    expect(vi.getTimerCount()).toBe(1);
    await f.sync(false);
    expect(f.publish).toHaveBeenLastCalledWith();
    expect(vi.getTimerCount()).toBe(0);
    await f.sync(true);
    expect(vi.getTimerCount()).toBe(1);
    await f.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.listen).toHaveBeenCalledTimes(3);
  });
});
