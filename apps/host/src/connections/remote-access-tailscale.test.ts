import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../storage/db.ts";
import { detectTailscaleStatus, type RemoteAccessError, RemoteAccessService } from "./remote-access.ts";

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
