import { describe, expect, it } from "vitest";
import {
  assertSafeFetchUrl,
  type DnsLookupFn,
  fetchUrlSafely,
  htmlToReadableMarkdown,
  isPrivateOrReservedIp,
  parseDuckDuckGoHtml,
  runWebSearch,
} from "./web-tools.ts";

const publicLookup: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

describe("@ramulus/engine web tools (SSRF hardening, HTML extraction, web search)", () => {
  it("blocks private, loopback, link-local, metadata, CGNAT, ULA IPs and non-http protocols", async () => {
    // IP classification
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.12.3")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.50")).toBe(true);
    expect(isPrivateOrReservedIp("100.64.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("0.0.0.0")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1")).toBe(true);
    expect(isPrivateOrReservedIp("fc00::1")).toBe(true);
    expect(isPrivateOrReservedIp("fd12:3456::1")).toBe(true);

    // Public IPs remain allowed
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
    expect(isPrivateOrReservedIp("1.1.1.1")).toBe(false);
    expect(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    // URL validation rejects private IPs, internal hostnames, and file://
    const blockedUrls = [
      "http://127.0.0.1/",
      "http://127.0.0.1:4317/api/health",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/admin",
      "http://172.20.0.5/",
      "http://192.168.0.1/",
      "http://100.100.100.200/",
      "http://[::1]:8080/",
      "http://localhost:3000/",
      "https://printer.local/",
      "https://db.corp.internal/",
      "file:///etc/passwd",
      "ftp://example.com/file.txt",
    ];
    for (const url of blockedUrls) {
      await expect(assertSafeFetchUrl(url, publicLookup)).rejects.toThrow();
    }

    // DNS rebinding / private DNS resolution is blocked
    const privateDns: DnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.9", family: 4 },
    ];
    await expect(assertSafeFetchUrl("https://evil.example.com/", privateDns)).rejects.toThrow(/private or reserved/i);

    // Valid public URL succeeds
    const ok = await assertSafeFetchUrl("https://example.com/docs", publicLookup);
    expect(ok.hostname).toBe("example.com");
  });

  it("re-validates every redirect hop against SSRF rules before following", async () => {
    const requested: string[] = [];
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requested.push(url);
      if (url === "https://example.com/redirect-to-metadata") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      if (url === "https://example.com/redirect-ok") {
        return new Response(null, { status: 301, headers: { location: "/final-page" } });
      }
      if (url === "https://example.com/final-page") {
        return new Response("<html><head><title>Final</title></head><body><p>Safe target</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    };

    const signal = new AbortController().signal;
    await expect(
      fetchUrlSafely("https://example.com/redirect-to-metadata", {
        signal,
        fetch: mockFetch,
        lookup: publicLookup,
      }),
    ).rejects.toThrow(/private or reserved/i);
    expect(requested).toEqual(["https://example.com/redirect-to-metadata"]);

    const safeRes = await fetchUrlSafely("https://example.com/redirect-ok", {
      signal,
      fetch: mockFetch,
      lookup: publicLookup,
    });
    expect(safeRes.url).toBe("https://example.com/final-page");
    expect(safeRes.title).toBe("Final");
    expect(safeRes.text).toContain("Safe target");
  });

  it("extracts readable Markdown from HTML while stripping scripts, styles, and nav", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>Quarterly &amp; Annual Guide</title>
          <style>.hidden { display: none; }</style>
          <script>window.__secret = "ignore-me";</script>
        </head>
        <body>
          <nav><a href="/home">Nav Home</a><a href="/pricing">Pricing</a></nav>
          <main>
            <h1>Revenue Overview</h1>
            <p>Total revenue grew by <strong>24%</strong> year-over-year.</p>
            <ul>
              <li>North America: $4.2M</li>
              <li>Europe: $2.9M</li>
            </ul>
            <p>Read the <a href="/reports/q4.pdf">Q4 Report</a> for details.</p>
          </main>
        </body>
      </html>
    `;

    const converted = htmlToReadableMarkdown(html, "https://acme.example/overview");
    expect(converted.title).toBe("Quarterly & Annual Guide");
    expect(converted.text).toContain("# Revenue Overview");
    expect(converted.text).toContain("Total revenue grew by 24% year-over-year.");
    expect(converted.text).toContain("- North America: $4.2M");
    expect(converted.text).toContain("[Q4 Report](https://acme.example/reports/q4.pdf)");
    expect(converted.text).not.toContain("ignore-me");
    expect(converted.text).not.toContain("display: none");
    expect(converted.text).not.toContain("Nav Home");
  });

  it("parses DuckDuckGo HTML and Lite results cleanly for zero-API-key default search", async () => {
    const ddgHtml = `
      <div class="results">
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.python.org%2F3%2F&amp;rut=abc">Python 3 Documentation</a>
          <a class="result__snippet">Official <b>Python</b> documentation &amp; tutorials.</a>
        </div>
        <div class="result">
          <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example">Sponsored Ad</a>
          <a class="result__snippet">Ad snippet</a>
        </div>
        <div class="result">
          <a class="result__a" href="https://astral.sh/uv">uv — Fast Python Package Manager</a>
          <div class="result__snippet">An extremely fast Python package and project manager.</div>
        </div>
      </div>
    `;

    const parsed = parseDuckDuckGoHtml(ddgHtml, 8);
    expect(parsed).toEqual([
      {
        title: "Python 3 Documentation",
        url: "https://docs.python.org/3/",
        snippet: "Official Python documentation & tutorials.",
      },
      {
        title: "uv — Fast Python Package Manager",
        url: "https://astral.sh/uv",
        snippet: "An extremely fast Python package and project manager.",
      },
    ]);

    const ddgLite = `
      <table>
        <tr><td><a class="result-link" href="/l/?uddg=https%3A%2F%2Fexample.org%2Flite">Lite Result</a></td></tr>
        <tr><td class="result-snippet">Clean lite snippet.</td></tr>
      </table>
    `;
    expect(parseDuckDuckGoHtml(ddgLite, 5)).toEqual([
      { title: "Lite Result", url: "https://example.org/lite", snippet: "Clean lite snippet." },
    ]);

    // Zero-key dispatch hits DuckDuckGo automatically
    const fetchedUrls: string[] = [];
    const res = await runWebSearch("python uv", {
      env: {},
      signal: new AbortController().signal,
      fetch: async (input) => {
        fetchedUrls.push(String(input));
        return new Response(ddgHtml, { status: 200, headers: { "content-type": "text/html" } });
      },
    });
    expect(res.provider).toBe("duckduckgo");
    expect(res.results).toHaveLength(2);
    expect(fetchedUrls[0]).toContain("html.duckduckgo.com");
  });

  it("dispatches Tavily, Brave, Exa, and SearXNG requests when configured in env", async () => {
    const signal = new AbortController().signal;

    // Tavily
    const tavilyBodies: Array<Record<string, unknown>> = [];
    const tavilyRes = await runWebSearch("ramulus architecture", {
      env: { TAVILY_API_KEY: "tvly-test" },
      signal,
      maxResults: 4,
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://api.tavily.com/search");
        expect(init?.method).toBe("POST");
        tavilyBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            results: [{ title: "Tavily Hit", url: "https://tavily.example/1", content: "Summary from Tavily" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(tavilyBodies[0]?.api_key).toBe("tvly-test");
    expect(tavilyBodies[0]?.max_results).toBe(4);
    expect(tavilyRes.provider).toBe("tavily");
    expect(tavilyRes.results[0]?.title).toBe("Tavily Hit");

    // Brave
    let braveToken: string | null = null;
    const braveRes = await runWebSearch("brave query", {
      env: { BRAVE_API_KEY: "BSA-key-123" },
      signal,
      maxResults: 3,
      fetch: async (input, init) => {
        expect(String(input)).toContain("https://api.search.brave.com/res/v1/web/search?q=brave%20query&count=3");
        braveToken = new Headers(init?.headers).get("X-Subscription-Token");
        return new Response(
          JSON.stringify({
            web: {
              results: [
                { title: "Brave Hit", url: "https://brave.example/1", description: "Brave snippet", age: "2d" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(braveToken).toBe("BSA-key-123");
    expect(braveRes.provider).toBe("brave");
    expect(braveRes.results[0]?.publishedAt).toBe("2d");

    // Exa
    let exaKeyHeader: string | null = null;
    const exaRes = await runWebSearch("exa query", {
      env: { EXA_API_KEY: "exa-secret" },
      signal,
      maxResults: 2,
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://api.exa.ai/search");
        exaKeyHeader = new Headers(init?.headers).get("x-api-key");
        return new Response(
          JSON.stringify({
            results: [{ title: "Exa Hit", url: "https://exa.example/1", text: "Exa excerpt" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(exaKeyHeader).toBe("exa-secret");
    expect(exaRes.provider).toBe("exa");
    expect(exaRes.results[0]?.snippet).toBe("Exa excerpt");

    // SearXNG
    const searxRes = await runWebSearch("searx query", {
      env: { SEARXNG_BASE_URL: "https://search.local.example/" },
      signal,
      maxResults: 2,
      fetch: async (input) => {
        expect(String(input)).toBe("https://search.local.example/search?q=searx%20query&format=json");
        return new Response(
          JSON.stringify({
            results: [{ title: "SearX Hit", url: "https://searx.example/1", content: "SearX snippet" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(searxRes.provider).toBe("searxng");
    expect(searxRes.results[0]?.title).toBe("SearX Hit");
  });
});
