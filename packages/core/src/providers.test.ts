import { describe, expect, it } from "vitest";
import {
  detectProviderFromApiKey,
  getProviderCatalogEntry,
  getProviderLinks,
  hasModelIdSuffix,
  isExecutorCompatibleWithProvider,
  PROVIDER_CATALOG,
  resolveProviderBaseUrl,
  resolveProviderProtocol,
} from "./providers.ts";

describe("PROVIDER_CATALOG and helpers", () => {
  it("can remove provider wrappers without dropping a Magpie routing group", () => {
    expect(hasModelIdSuffix("custom:codex/demo", "codex/demo")).toBe(true);
    expect(hasModelIdSuffix("custom:codex/demo", "codex/demo", false)).toBe(false);
    expect(hasModelIdSuffix("magpie/auto/demo", "auto/demo")).toBe(true);
    expect(hasModelIdSuffix("magpie/auto/demo", "demo")).toBe(false);
    expect(hasModelIdSuffix("custom:group/codex/demo", "codex/demo")).toBe(false);
    expect(hasModelIdSuffix("group/demo", "demo")).toBe(false);
  });

  it("contains unique IDs and valid https/http official links", () => {
    const keys = new Set<string>();
    for (const entry of PROVIDER_CATALOG) {
      expect(keys.has(entry.id.toLowerCase())).toBe(false);
      keys.add(entry.id.toLowerCase());
      for (const alias of entry.aliases ?? []) {
        expect(keys.has(alias.toLowerCase())).toBe(false);
        keys.add(alias.toLowerCase());
      }
      for (const url of [entry.apiKeyUrl, entry.billingUrl, entry.docsUrl, entry.defaultBaseUrl]) {
        if (!url) continue;
        expect(() => new URL(url)).not.toThrow();
        expect(url.startsWith("http://") || url.startsWith("https://")).toBe(true);
      }
    }
    expect(PROVIDER_CATALOG.filter((p) => p.showInWizard).length).toBeGreaterThanOrEqual(20);
  });

  it("resolves aliases, protocols, and default base URLs accurately", () => {
    expect(getProviderCatalogEntry("moonshot")?.id).toBe("kimi");
    expect(getProviderCatalogEntry("bigmodel")?.id).toBe("zhipu");
    expect(getProviderCatalogEntry("dashscope")?.id).toBe("qwen");
    expect(getProviderCatalogEntry("claude")?.id).toBe("anthropic");
    expect(getProviderCatalogEntry("gemini")?.id).toBe("google");

    expect(getProviderCatalogEntry("grok")?.id).toBe("xai");
    expect(getProviderCatalogEntry("grok-build")?.id).toBe("xai");

    expect(resolveProviderProtocol("anthropic-compatible", "custom_gateway")).toBe("anthropic");
    expect(resolveProviderProtocol("gemini-compatible", "custom_gateway")).toBe("gemini");
    expect(resolveProviderProtocol("kimi", "api_key")).toBe("openai");
    expect(resolveProviderProtocol("zhipu", "api_key")).toBe("openai");
    expect(resolveProviderProtocol("devin", "api_key")).toBe("native");
    expect(resolveProviderProtocol("xai", "api_key")).toBe("openai");
    expect(resolveProviderProtocol("grok", "api_key")).toBe("openai");
    expect(resolveProviderProtocol("unknown-cli-token", "api_key")).toBe("native");
    expect(resolveProviderProtocol("unknown-custom-relay", "custom_gateway")).toBe("openai");

    expect(resolveProviderBaseUrl("kimi")).toBe("https://api.moonshot.cn/v1");
    expect(resolveProviderBaseUrl("zhipu")).toBe("https://open.bigmodel.cn/api/paas/v4");
    expect(resolveProviderBaseUrl("kimi", "https://custom.proxy/v1")).toBe("https://custom.proxy/v1");
    expect(resolveProviderBaseUrl("devin")).toBeNull();
  });

  it("auto-detects providers from unambiguous API key prefixes", () => {
    expect(detectProviderFromApiKey("sk-ant-api03-abcdef1234567890")).toEqual({
      provider: "anthropic",
      confidence: "high",
    });
    expect(detectProviderFromApiKey("sk-or-v1-abcdef1234567890")?.provider).toBe("openrouter");
    expect(detectProviderFromApiKey("AIzaSyA1234567890abcdef12345")?.provider).toBe("google");
    expect(detectProviderFromApiKey("gsk_abcdef1234567890")?.provider).toBe("groq");
    expect(detectProviderFromApiKey("xai-abcdef1234567890")?.provider).toBe("xai");
    expect(detectProviderFromApiKey("sk-proj-abcdef1234567890")?.provider).toBe("openai");
    expect(detectProviderFromApiKey("sk-generic1234567890")).toBeNull();
    expect(detectProviderFromApiKey("short")).toBeNull();
  });

  it("matches executor compatibility across domestic, global, gateway, and native providers", () => {
    expect(isExecutorCompatibleWithProvider("ramulus", "kimi", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("ramulus", "anthropic-compatible", "custom_gateway")).toBe(true);
    expect(isExecutorCompatibleWithProvider("ramulus", "devin", "api_key")).toBe(false);

    expect(isExecutorCompatibleWithProvider("claude", "anthropic", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("claude", "anthropic-compatible", "custom_gateway")).toBe(true);
    expect(isExecutorCompatibleWithProvider("claude", "magpie", "custom_gateway")).toBe(true);
    expect(isExecutorCompatibleWithProvider("claude", "openai", "api_key")).toBe(false);

    expect(isExecutorCompatibleWithProvider("codex", "openai", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("codex", "deepseek", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("codex", "kimi", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("codex", "anthropic", "api_key")).toBe(false);

    expect(isExecutorCompatibleWithProvider("gemini", "google", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("gemini", "gemini-compatible", "custom_gateway")).toBe(true);
    expect(isExecutorCompatibleWithProvider("gemini", "openai", "api_key")).toBe(false);

    expect(isExecutorCompatibleWithProvider("opencode", "zhipu", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("pi", "siliconflow", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("grok", "xai", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("grok", "magpie", "custom_gateway")).toBe(true);
    expect(isExecutorCompatibleWithProvider("grok", "openai", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("grok", "anthropic", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("grok", "devin", "api_key")).toBe(false);
    expect(isExecutorCompatibleWithProvider("devin", "devin", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("devin", "openai", "api_key")).toBe(false);
    expect(isExecutorCompatibleWithProvider("copilot", "github", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("copilot", "copilot", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("codex", "github", "api_key")).toBe(false);
    expect(isExecutorCompatibleWithProvider("opencode", "github", "api_key")).toBe(false);
    expect(isExecutorCompatibleWithProvider("copilot", "openai", "api_key")).toBe(false);
  });

  it.each(["kilo", "factory-droid", "minimax-code"])("limits %s Magpie bindings to local gateways", (executor) => {
    const accepts = (baseUrl?: string | null) =>
      isExecutorCompatibleWithProvider(executor, "magpie", "custom_gateway", baseUrl);

    expect(isExecutorCompatibleWithProvider(executor, "magpie", "custom_gateway")).toBe(true);
    expect(accepts(null)).toBe(true);
    for (const url of ["http://127.0.0.1:3425/v1", "https://localhost:3425", "http://[::1]:3425/v1"]) {
      expect(accepts(url), url).toBe(true);
    }
    for (const url of [
      "https://remote.magpie.example/v1",
      "http://localhost.example/v1",
      "https://user@localhost/v1",
      "http://localhost/v1?token=test",
      "http://localhost/v1#fragment",
      "http://localhost/{env:ROUTE}",
      "ftp://localhost/v1",
      "invalid",
    ]) {
      expect(accepts(url), url).toBe(false);
    }
    expect(isExecutorCompatibleWithProvider(executor, "magpie", "api_key")).toBe(false);
  });

  it("keeps remote Magpie available to compatible executors and preserves other provider choices", () => {
    const remote = "https://remote.magpie.example/v1";
    for (const executor of ["codex", "claude", "opencode", "pi", "goose"]) {
      expect(isExecutorCompatibleWithProvider(executor, "magpie", "custom_gateway", remote), executor).toBe(true);
    }
    expect(isExecutorCompatibleWithProvider("kilo", "openai-compatible", "custom_gateway", remote)).toBe(true);
    expect(isExecutorCompatibleWithProvider("factory-droid", "factory", "api_key")).toBe(true);
    expect(isExecutorCompatibleWithProvider("minimax-code", "openai-compatible", "custom_gateway", remote)).toBe(false);
  });

  it("exposes official links by canonical ID or alias", () => {
    const claudeLinks = getProviderLinks("claude");
    expect(claudeLinks.apiKeyUrl).toContain("console.anthropic.com");
    expect(claudeLinks.billingUrl).toContain("billing");

    const kimiLinks = getProviderLinks("moonshot");
    expect(kimiLinks.apiKeyUrl).toContain("platform.moonshot.cn");
  });
});
