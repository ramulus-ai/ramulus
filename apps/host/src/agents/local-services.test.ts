import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverLocalServices, magpieBaseUrlFromEnv } from "./local-services.ts";

describe("local Magpie discovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["127.0.0.1:63732", "http://127.0.0.1:63732/v1"],
    ["http://localhost:63732/", "http://localhost:63732/v1"],
    ["http://[::1]:63732/v1", "http://[::1]:63732/v1"],
  ])("normalizes the Host Magpie address %s", (raw, expected) => {
    expect(magpieBaseUrlFromEnv(raw)).toBe(expected);
  });

  it.each([
    "https://example.com:63732",
    "http://127.0.0.1:63732/?key=secret",
    "127.0.0.1:63732/admin",
    "http://user@localhost:3425",
    "localhost:3425/other/../v1",
    "localhost:3425/#",
    "localhost:0",
  ])("rejects an unsafe Host Magpie address %s", (raw) => {
    expect(magpieBaseUrlFromEnv(raw)).toBeNull();
  });

  it("probes the Host-selected loopback gateway alongside the default", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-local-services-"));
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    try {
      const env = {
        HOME: home,
        USERPROFILE: home,
        VITEST: "true",
        RAMULUS_ENABLE_LOCAL_DISCOVERY: "1",
        MAGPIE_ADDR: "127.0.0.1:63732",
      };
      const services = await discoverLocalServices(env, { forceRefresh: true });
      expect(services.filter((item) => item.kind === "magpie").map((item) => item.baseUrl)).toEqual([
        "http://127.0.0.1:63732/v1",
        "http://127.0.0.1:3425/v1",
      ]);
      expect(fetch).toHaveBeenCalledWith(
        "http://127.0.0.1:63732/v1/models",
        expect.objectContaining({ redirect: "error", headers: { Accept: "application/json" } }),
      );
      const [local, other] = await Promise.all([
        discoverLocalServices({ ...env, MAGPIE_ADDR: "localhost:3425" }),
        discoverLocalServices({ ...env, MAGPIE_ADDR: "localhost:4321" }),
      ]);
      expect(local.filter((s) => s.kind === "magpie").map((s) => s.baseUrl)).toEqual(["http://localhost:3425/v1"]);
      expect(other[0]?.baseUrl).toBe("http://localhost:4321/v1");
      expect((await discoverLocalServices(env))[0]?.baseUrl).toBe("http://127.0.0.1:63732/v1");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
