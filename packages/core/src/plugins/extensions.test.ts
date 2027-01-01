import { expect, it } from "vitest";
import { storeRanking } from "./channel.ts";
import { PluginProvider, PluginTheme } from "./extensions.ts";
import { PluginInstallation } from "./protocol.ts";

it("accepts two complete palettes with bounded seeds and no styling or code", () => {
  const base = { base: "#FAfAfA", accent: "#ab0026" };
  expect(PluginTheme.safeParse({ light: base, dark: { ...base, contrast: 0 } }).success).toBe(true);
  for (const light of [
    { ...base, css: "body" },
    { ...base, contrast: 101 },
    { base: "#fff" },
    { ...base, accent: "red" },
  ]) {
    expect(PluginTheme.safeParse({ light, dark: base }).success).toBe(false);
  }
});

it("accepts provider presets without credentials, query strings or unsupported protocols", () => {
  const valid = { protocol: "gemini", baseUrl: "https://models.example.com:443/api/v1", models: ["sample/123"] };
  expect(PluginProvider.parse(valid)).toEqual(valid);
  for (const baseUrl of [
    "http://example.com",
    "https://u:p@example.com",
    "https://example.com/?token=x",
    "https://example.com/#x",
    "https://localhost:8443",
    "https://127.0.0.1",
    "https://example.com/../a",
    "https://example.com:0",
    "https://example.com:65536",
  ]) {
    expect(PluginProvider.safeParse({ ...valid, baseUrl }).success).toBe(false);
  }
  for (const extra of [
    { apiKey: "key" },
    { protocol: "native" },
    { models: ["a", "a"] },
    { models: Array(33).fill("a") },
  ]) {
    expect(PluginProvider.safeParse({ ...valid, ...extra }).success).toBe(false);
  }
});

it("rejects an extension disguised as the built-in store ranking", () => {
  const ranking = PluginInstallation.parse({
    installationId: "builtin-changes-ranking",
    origin: "builtin",
    workspaceId: "w",
    digest: "d".repeat(64),
    generation: 1,
    title: "plugins.ranking",
    status: "active",
    actions: ["open"],
  });
  expect(storeRanking(ranking, "w")).toBe(true);
  expect(storeRanking({ ...ranking, tab: true }, "w")).toBe(false);
});
