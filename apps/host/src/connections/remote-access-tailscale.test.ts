import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../storage/db.ts";
import { createHostIdentity } from "./identity.ts";
import { detectTailscaleStatus, type RemoteAccessError, RemoteAccessService } from "./remote-access.ts";
import { verifyServeIdentity } from "./tailscale-proof.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-ts-serve-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Tailscale HTTPS Serve port recommendation & 1-click enable", () => {
  it("picks the first unused HTTPS port starting at 8443 and builds the exact serve command", async () => {
    const status = await detectTailscaleStatus({
      hostPort: 4317,
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "macbook-air.tailad9cfd.ts.net.", Online: true },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8444": { HTTPS: true }, "8445": { HTTPS: true } },
            Web: {
              "macbook-air.tailad9cfd.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8766" } } },
              "macbook-air.tailad9cfd.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8231" } } },
              "macbook-air.tailad9cfd.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } },
              "macbook-air.tailad9cfd.ts.net:8445": {
                Handlers: { "/": { Proxy: "https+insecure://127.0.0.1:47990" } },
              },
            },
          }),
          stderr: "",
        };
      },
    });

    expect(status).toEqual({
      installed: true,
      running: true,
      dnsName: "macbook-air.tailad9cfd.ts.net",
      suggestedOrigin: null,
      httpsServeActive: false,
      recommendedServePort: 8446,
      recommendedServeCommand: "tailscale serve --bg --https=8446 http://127.0.0.1:4317",
    });
  });

  it("persists tailscaleOrigin after 1-click enable, stays idempotent on repeat, and fails cleanly when missing or env-locked", async () => {
    const dataDir = makeTempDir();
    const db = openDb(join(dataDir, "host.db"));
    let serveActive = false;
    const calls: string[][] = [];
    const routesLog: string[][] = [];
    const svc = new RemoteAccessService({
      db,
      dataDir,
      hostId: "host-test-1",
      hostName: "Test Mac",
      hostVersion: "0.0.0",
      listenHost: "127.0.0.1",
      port: 4317,
      env: {},
      listLanIps: () => ["192.168.1.22"],
      detectTailscale: async () =>
        serveActive
          ? {
              installed: true,
              running: true,
              dnsName: "macbook-air.tailad9cfd.ts.net",
              suggestedOrigin: "https://macbook-air.tailad9cfd.ts.net:8446",
              httpsServeActive: true,
            }
          : {
              installed: true,
              running: true,
              dnsName: "macbook-air.tailad9cfd.ts.net",
              suggestedOrigin: null,
              httpsServeActive: false,
              recommendedServePort: 8446,
              recommendedServeCommand: "tailscale serve --bg --https=8446 http://127.0.0.1:4317",
            },
      execTailscale: async (_file, args) => {
        calls.push([...args]);
        serveActive = true;
        return { stdout: "Serve started", stderr: "" };
      },
      onRoutesChanged: (routes) => {
        routesLog.push(routes.map((r) => `${r.kind}:${r.origin}`));
      },
    });

    try {
      const enabled = await svc.enableTailscaleServe();
      expect(calls).toEqual([["serve", "--bg", "--https=8446", "http://127.0.0.1:4317"]]);
      expect(enabled.tailscale.httpsServeActive).toBe(true);
      expect(enabled.config.tailscaleOrigin).toBe("https://macbook-air.tailad9cfd.ts.net:8446");
      expect(routesLog.at(-1)).toContain("tailscale:https://macbook-air.tailad9cfd.ts.net:8446");

      // Idempotent when already active
      const again = await svc.enableTailscaleServe();
      expect(calls).toHaveLength(1);
      expect(again.config.tailscaleOrigin).toBe("https://macbook-air.tailad9cfd.ts.net:8446");
    } finally {
      svc.close();
      db.close();
    }

    // Env-locked refusal
    const lockedDir = makeTempDir();
    const lockedDb = openDb(join(lockedDir, "host.db"));
    const lockedSvc = new RemoteAccessService({
      db: lockedDb,
      dataDir: lockedDir,
      hostId: "host-test-2",
      hostName: "Locked Mac",
      hostVersion: "0.0.0",
      listenHost: "127.0.0.1",
      port: 4317,
      env: { RAMULUS_TAILSCALE_ORIGIN: "https://locked.ts.net:8443" },
      detectTailscale: async () => ({
        installed: true,
        running: true,
        dnsName: "locked.ts.net",
        suggestedOrigin: null,
        httpsServeActive: false,
      }),
    });
    try {
      await expect(lockedSvc.enableTailscaleServe()).rejects.toMatchObject({
        code: "env_locked",
        status: 409,
      } satisfies Partial<RemoteAccessError>);
    } finally {
      lockedSvc.close();
      lockedDb.close();
    }

    // Tailscale missing refusal
    const missingDir = makeTempDir();
    const missingDb = openDb(join(missingDir, "host.db"));
    const missingSvc = new RemoteAccessService({
      db: missingDb,
      dataDir: missingDir,
      hostId: "host-test-3",
      hostName: "No TS Mac",
      hostVersion: "0.0.0",
      listenHost: "127.0.0.1",
      port: 4317,
      env: {},
      detectTailscale: async () => ({
        installed: false,
        running: false,
        dnsName: null,
        suggestedOrigin: null,
        httpsServeActive: false,
      }),
    });
    try {
      await expect(missingSvc.enableTailscaleServe()).rejects.toMatchObject({
        code: "tailscale_not_installed",
        status: 400,
      } satisfies Partial<RemoteAccessError>);
    } finally {
      missingSvc.close();
      missingDb.close();
    }
  });
});

describe("Tailscale Serve reconciliation", () => {
  const dns = "test.tail-example.ts.net";
  const origin = `https://${dns}:8444`;
  const address = `${dns}:8444`;
  const route = (port: number) => ({ Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } });
  it("checks the signed serving process and limits the challenge to the local Tailscale endpoint", async () => {
    const db = openDb(join(makeTempDir(), "host.db"));
    try {
      const host = createHostIdentity(db);
      const read = async (_url: URL, _ip: string, nonce: string) => host.prove(nonce);
      const ip = "100.80.20.1";
      expect(await verifyServeIdentity(origin, ip, host.identity, read)).toBe(true);
      expect(await verifyServeIdentity(origin, ip, createHostIdentity(db).identity, read)).toBe(false);
      expect(
        await verifyServeIdentity(origin, ip, host.identity, async (...args) => ({
          ...(await read(...args)),
          signature: "A".repeat(86),
        })),
      ).toBe(false);
      expect(await verifyServeIdentity(origin, "127.0.0.1", host.identity, read)).toBe(false);
      expect(await verifyServeIdentity("https://other.example.org", ip, host.identity, read)).toBe(false);
    } finally {
      db.close();
    }
  });

  const fixture = () => {
    const dataDir = makeTempDir();
    const db = openDb(join(dataDir, "host.db"));
    const tcp: Record<string, object> = { "8443": { HTTPS: true } };
    const web: Record<string, ReturnType<typeof route>> = {};
    const state = { failRead: false, ignoreWrite: false, node: "device-a", funnel: false, malformed: false };
    const foreground: Record<string, object> = {};
    const hooks: { beforeWrite?: () => void; beforeRead?: () => void } = {};
    const writes: string[][] = [];
    const exec = async (_file: string, args: readonly string[]) => {
      const reply = (data: unknown) => ({ stdout: JSON.stringify(data), stderr: "" });
      if (args[0] === "status")
        return reply({ BackendState: "Running", Self: { DNSName: dns, ID: state.node, Online: true } });
      if (args[1] === "status") {
        hooks.beforeRead?.();
        if (state.failRead) throw new Error("timeout");
        if (state.malformed) return reply({ TCP: false });
        return reply({
          TCP: tcp,
          Web: web,
          Foreground: foreground,
          AllowFunnel: state.funnel ? { [address]: true } : {},
        });
      }
      hooks.beforeWrite?.();
      writes.push([...args]);
      if (!state.ignoreWrite) {
        const port = args[2]?.split("=")[1];
        if (!port || !args[3]) throw new Error("missing target");
        tcp[port] = { HTTPS: true };
        web[`${dns}:${port}`] = route(Number(new URL(args[3]).port));
      }
      return reply({});
    };
    const start = (port = 24784, hostId = "host-a", env: NodeJS.ProcessEnv = {}) =>
      new RemoteAccessService({
        db,
        dataDir,
        hostId,
        hostName: "test",
        hostVersion: "0.0.0",
        port,
        listenHost: "127.0.0.1",
        env,
        listLanIps: () => [],
        execTailscale: exec,
      });
    return { db, state, start, tcp, web, writes, exec, foreground, hooks };
  };
  it("repairs only its own saved mapping after a restart and publishes it after read-back", async () => {
    const f = fixture();
    const first = f.start();
    try {
      await first.enableTailscaleServe();
      first.close();
      const next = f.start(24785);
      try {
        next.setBoundPort(24785);
        expect(next.effectiveDirectRoutes()).toEqual([]);
        await expect.poll(() => next.effectiveDirectRoutes()).toContainEqual({ kind: "tailscale", origin });
        expect(f.writes).toEqual(
          [24784, 24785].map((port) => ["serve", "--bg", "--https=8444", `http://127.0.0.1:${port}`]),
        );
        expect((await next.getStatus()).tailscale.httpsServeActive).toBe(true);
      } finally {
        next.close();
      }
    } finally {
      first.close();
      f.db.close();
    }
  });
  it.each(["manual", "managed"] as const)("handles a %s route before the listener port is known", async (kind) => {
    const f = fixture();
    const first = f.start();
    try {
      await first.enableTailscaleServe();
      if (kind === "manual") await first.update({ tailscaleOrigin: origin });
      first.close();
      const next = f.start(0);
      try {
        const route = { kind: "tailscale", origin };
        expect(next.effectiveDirectRoutes()).toEqual(kind === "manual" ? [route] : []);
        next.setBoundPort(24784);
        expect(next.effectiveDirectRoutes()).toEqual([]);
        await expect.poll(() => next.effectiveDirectRoutes()).toEqual([route]);
        expect(f.writes).toHaveLength(1);
      } finally {
        next.close();
      }
    } finally {
      first.close();
      f.db.close();
    }
  });

  it("recovers after daemon startup and cancels pending reads on close", async () => {
    const f = fixture();
    const svc = f.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await svc.enableTailscaleServe();
      f.state.failRead = true;
      svc.setBoundPort(24785);
      expect((await svc.getStatus()).tailscale.serveIssue).toBe("unknown");
      expect(svc.effectiveDirectRoutes()).toEqual([]);
      f.state.failRead = false;
      await vi.advanceTimersByTimeAsync(15_001);
      expect(svc.effectiveDirectRoutes()).toContainEqual({ kind: "tailscale", origin });
      expect(f.writes).toHaveLength(2);
      f.state.failRead = true;
      svc.refreshRuntimeOnPowerWake();
      await svc.getStatus({ fresh: true });
      svc.close();
      f.state.failRead = false;
      const read = vi.fn();
      f.hooks.beforeRead = read;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(read).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      svc.close();
      f.db.close();
    }
  });

  it.each(["failRead", "malformed"] as const)("never treats %s as an empty port inventory", async (mode) => {
    const f = fixture();
    const svc = f.start();
    try {
      f.state[mode] = true;
      const status = await detectTailscaleStatus({ exec: f.exec, hostPort: 24784 });
      expect(status.recommendedServePort).toBeUndefined();
      await expect(svc.enableTailscaleServe()).rejects.toMatchObject({ code: "tailscale_serve_unknown" });
      expect(f.writes).toEqual([]);
    } finally {
      svc.close();
      f.db.close();
    }
  });
  it("refuses busy explicit ports and an exhausted automatic range", async () => {
    const f = fixture();
    const svc = f.start();
    try {
      await expect(svc.enableTailscaleServe({ port: 8443 })).rejects.toMatchObject({ status: 409 });
      for (let i = 8443; i <= 8599; i++) f.tcp[i] = { HTTPS: true };
      await expect(svc.enableTailscaleServe()).rejects.toMatchObject({ status: 409 });
      expect(f.writes).toEqual([]);
    } finally {
      svc.close();
      f.db.close();
    }
  });
  it("does not persist a guess when the CLI succeeds without a matching route", async () => {
    const f = fixture();
    const svc = f.start();
    try {
      f.state.ignoreWrite = true;
      await expect(svc.enableTailscaleServe()).rejects.toMatchObject({ code: "tailscale_serve_unverified" });
      expect(svc.getConfig().tailscaleOrigin).toBeNull();
    } finally {
      svc.close();
      f.db.close();
    }
  });
  it("does not leak inventories, reserve Funnel ports or trust malformed port keys", async () => {
    const f = fixture();
    const svc = f.start();
    try {
      f.state.funnel = true;
      const status = await svc.getStatus();
      expect(status.tailscale.recommendedServePort).toBe(8445);
      expect(JSON.stringify(status)).not.toMatch(/device-a|inventory|AllowFunnel|managedServe/);
      f.tcp["8445broken"] = { HTTPS: true };
      await expect(svc.enableTailscaleServe()).rejects.toMatchObject({ code: "tailscale_serve_unknown" });
      expect(f.writes).toEqual([]);
    } finally {
      svc.close();
      f.db.close();
    }
  });
  it("rejects concurrent writers and does not save a new mapping on read-back timeout", async () => {
    const f = fixture();
    const svc = f.start();
    try {
      f.hooks.beforeWrite = () => {
        f.state.failRead = true;
      };
      const first = svc.enableTailscaleServe();
      await expect(svc.enableTailscaleServe()).rejects.toMatchObject({ code: "tailscale_busy" });
      await expect(first).rejects.toMatchObject({ code: "tailscale_serve_unverified" });
      expect(svc.getConfig().tailscaleOrigin).toBeNull();
      expect(f.writes).toHaveLength(1);
    } finally {
      svc.close();
      f.db.close();
    }
  });
  it("rechecks before repair and protects edits between discovery and the write", async () => {
    const f = fixture();
    const svc = f.start();
    try {
      await svc.enableTailscaleServe();
      let reads = 0;
      f.hooks.beforeRead = () => {
        if (++reads === 2) f.web[address] = route(7777);
      };
      svc.setBoundPort(24785);
      svc.refreshRuntimeOnPowerWake();
      await expect.poll(async () => (await svc.getStatus()).tailscale.serveIssue).toBe("mismatch");
      expect(f.writes).toHaveLength(1);
      expect(svc.effectiveDirectRoutes()).toEqual([]);
    } finally {
      svc.close();
      f.db.close();
    }
  });
  it("respects a locked alternative when a previously managed port changes", async () => {
    const f = fixture();
    const svc = f.start();
    try {
      await svc.enableTailscaleServe();
      svc.close();
      const locked = f.start(24785, "host-a", { RAMULUS_TAILSCALE_ORIGIN: "https://custom.example.org" });
      try {
        locked.setBoundPort(24785);
        await locked.getStatus({ fresh: true });
        expect(locked.effectiveDirectRoutes()).toContainEqual({
          kind: "tailscale",
          origin: "https://custom.example.org",
        });
        expect(f.writes).toHaveLength(1);
      } finally {
        locked.close();
      }
    } finally {
      svc.close();
      f.db.close();
    }
  });
  it.each([
    "edited",
    "funnel",
    "device",
    "host",
    "deleted",
    "manual",
    "extra path",
    "foreground",
    "legacy missing",
  ] as const)("leaves %s mappings alone", async (mode) => {
    const f = fixture();
    const svc = f.start();
    try {
      await svc.enableTailscaleServe();
      if (mode === "extra path") Object.assign(f.web[address]?.Handlers ?? {}, { "/files": { Path: "/tmp" } });
      if (mode === "foreground") f.foreground.session = { TCP: { "8444": { HTTPS: true } } };
      if (mode === "manual" || mode === "legacy missing") await svc.update({ tailscaleOrigin: origin });
      if (mode === "edited") f.web[address] = route(7777);
      if (mode === "device") f.state.node = "device-b";
      if (mode === "funnel") f.state.funnel = true;
      if (mode === "deleted" || mode === "legacy missing") {
        delete f.web[address];
        delete f.tcp["8444"];
      }
      svc.close();
      const next = f.start(24785, mode === "host" ? "host-b" : "host-a");
      try {
        next.setBoundPort(24785);
        const status = await next.getStatus({ fresh: true });
        expect(status.tailscale.httpsServeActive).toBe(false);
        expect(status.tailscale.serveIssue).toBe(
          mode === "deleted" || mode === "legacy missing" ? "missing" : "mismatch",
        );
        expect(status.tailscale.recommendedServePort).toBeUndefined();
        expect(next.effectiveDirectRoutes()).toEqual([]);
        expect(f.writes).toHaveLength(1);
        expect(next.getConfig().tailscaleOrigin).toBe(origin);
      } finally {
        next.close();
      }
    } finally {
      svc.close();
      f.db.close();
    }
  });
});
