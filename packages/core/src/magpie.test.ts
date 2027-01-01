import { describe, expect, it } from "vitest";
import {
  MagpieHandoffRequest,
  MagpieObservation,
  MagpieWebRequest,
  magpieOrigin,
  remoteMagpieBaseUrl,
} from "./magpie.ts";

describe("Magpie gateway boundaries", () => {
  it("limits the sandbox to native resources and keeps the session out of the path", () => {
    const id = crypto.randomUUID();
    const get = { id, method: "GET" };
    for (const path of ["api/settings", "api/providers?key=a%2Fb", "icons/openai.svg", "words.js?l=fr"]) {
      expect(MagpieWebRequest.safeParse({ ...get, path }).success).toBe(true);
    }
    for (const path of ["app.js?v=abc123", "plugins/library/client.js?v=def456", "app.css?v=abc123"]) {
      expect(MagpieWebRequest.safeParse({ ...get, path, asset: true }).success).toBe(true);
      expect(MagpieWebRequest.safeParse({ ...get, path }).success).toBe(false);
    }
    for (const path of [
      "https://outside",
      "//outside",
      "api/../../v1",
      "api/%2e%2e/x",
      "api/foo\\..\\bar",
      "api/foo?%6b=key",
      "/api/session",
      "boot.js",
      "v1/responses",
    ]) {
      expect(MagpieWebRequest.safeParse({ ...get, path }).success).toBe(false);
    }
    for (const path of [
      "../app.js",
      "plugins/../app.js",
      "app.js?k=secret",
      "api/settings",
      "https://outside/a.js",
      "../x.css",
      "file.html",
    ]) {
      expect(MagpieWebRequest.safeParse({ ...get, path, asset: true }).success).toBe(false);
    }
    expect(MagpieWebRequest.safeParse({ ...get, path: "api/settings", cookie: "k=value" }).success).toBe(false);
    expect(MagpieWebRequest.safeParse({ ...get, method: "POST", path: "icons/a.svg" }).success).toBe(false);
    expect(MagpieWebRequest.safeParse({ ...get, method: "POST", path: "app.js?v=abc123", asset: true }).success).toBe(
      false,
    );
  });

  it("accepts remote origins and normalizes the OpenAI-compatible API root", () => {
    expect(remoteMagpieBaseUrl(" https://OFFICE.example/v1/ ")).toBe("https://office.example/v1");
    expect(remoteMagpieBaseUrl("http://192.168.1.2:3425")).toBe("http://192.168.1.2:3425/v1");
    expect(remoteMagpieBaseUrl("https://[fd00::5]:3425/")).toBe("https://[fd00::5]:3425/v1");
  });

  it.each([
    "http://127.1",
    "http://127.1.2.3",
    "http://localhost.",
    "http://[::1]",
    "https://[::ffff:127.0.0.1]",
    "file:///bin",
    "x",
    "https://x:password@host",
    "https://host/?key=secret",
    "https://host/#secret",
    "https://host/app",
    "https://host/../v1",
  ])("rejects unsafe or local gateway input %s", (input) => {
    expect(remoteMagpieBaseUrl(input)).toBeNull();
  });

  it("projects only a safe loopback origin and rejects arbitrary launcher arguments", () => {
    expect(magpieOrigin("https://host/path?secret=secret#secret")).toBe("https://host");
    expect(magpieOrigin("https://key@host")).toBeNull();
    expect(MagpieHandoffRequest.safeParse({ surface: "magpie", args: ["web", "link"] }).success).toBe(false);
    const schema = MagpieObservation.shape.endpoint;
    expect(schema.safeParse("http://localhost:3425").success).toBe(true);
    expect(schema.safeParse("http://localhost:3425/?key=x").success).toBe(false);
    expect(schema.safeParse("http://example.com").success).toBe(false);
    expect(schema.safeParse("not a URL").success).toBe(false);
  });
});
