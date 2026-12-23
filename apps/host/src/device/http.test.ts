import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createHostClient } from "@ramulus/client";
import { afterEach, expect, it, vi } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { deviceHttpRoutes } from "./http.ts";
import { DeviceService } from "./service.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it("only gives the local operator ADB access and propagates action failures without replay", async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-adb-"));
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "ADB fixture",
    },
    { adapters: [createControlledAdapter()], probeOnStart: false, env: { HOME: home, PATH: "" } },
  );
  try {
    const list = vi
      .spyOn(DeviceService.prototype, "listDevices")
      .mockResolvedValue({ adbAvailable: true, devices: [] });
    const action = vi
      .spyOn(DeviceService.prototype, "performAction")
      .mockResolvedValue({ ok: false, error: "Device offline" });
    const app = createApp(host);
    const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const baseUrl = "http://127.0.0.1";
    const request = (path: string, init: RequestInit) => app.fetch(new Request(`${baseUrl}${path}`, init), loopback);
    for (const authorization of ["Ramulus-Device fixture", "Ramulus-Agent fixture", `Bearer ${host.token}`]) {
      const headers = { authorization };
      expect((await request("/api/adb", { headers })).status).toBe(403);
      expect(
        (await request("/api/adb/demo/action", { headers, method: "POST", body: JSON.stringify({ type: "rotate" }) }))
          .status,
      ).toBe(403);
    }
    expect(list).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    const client = createHostClient({
      baseUrl,
      token: host.token,
      fetch: async (input, init) => app.fetch(new Request(input, init), loopback),
    });
    if (!client.adb) throw new Error("Operator missing ADB client");
    expect(await client.adb.list()).toEqual({ adbAvailable: true, devices: [] });
    await expect(client.adb.action("demo", { type: "tap", x: 2, y: 0 })).rejects.toMatchObject({ status: 400 });
    expect(action).not.toHaveBeenCalled();
    await expect(client.adb.action("demo", { type: "key", keycode: 3 })).rejects.toMatchObject({
      status: 502,
      code: "adb_action_failed",
    });
    expect(action).toHaveBeenCalledTimes(1);
  } finally {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("stops screenrecord when the viewer cancels an idle response", async () => {
  const service = new DeviceService();
  const stdout = new PassThrough();
  const kill = vi.fn(() => stdout.end());
  const proc = Object.assign(new EventEmitter(), { stdout, kill, exitCode: null, killed: false });
  vi.spyOn(service, "openH264Stream").mockResolvedValue({
    proc: proc as unknown as Awaited<ReturnType<DeviceService["openH264Stream"]>>["proc"],
    size: { width: 720, height: 1280 },
  });
  const app = deviceHttpRoutes(
    { fail: (c, status, code, message) => c.json({ error: { code, message } }, status) },
    service,
  );
  const response = await app.request("/demo/h264");
  expect(response.status).toBe(200);
  await response.body?.cancel();
  expect(kill).toHaveBeenCalledOnce();
});
