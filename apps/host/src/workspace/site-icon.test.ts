import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import {
  detectSafeSiteIconMime,
  isPrivateOrReservedIp,
  normalizePublicHostname,
  parseSafeSiteIconUrl,
  SITE_ICON_CSP,
  SiteIconService,
  stripCommonSubdomains,
} from "./site-icon.ts";

// Valid minimal 1x1 PNG bytes
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);

// Valid minimal ICO header (6 bytes) + 1 directory entry (16 bytes) = 22 bytes
const SAMPLE_ICO = new Uint8Array([
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16,
  0x00, 0x00, 0x00,
]);

const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const SAMPLE_GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const SAMPLE_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

const CLEAN_SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0%" stop-color="#5e6ad2"/></linearGradient></defs><circle cx="12" cy="12" r="9" fill="url(#g)"/></svg>',
);

const CLEAN_XML_SVG = new TextEncoder().encode(
  '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="4" fill="#2f6b55"/></svg>',
);

const cleanupDirs: string[] = [];
const cleanupHosts: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupHosts.length) {
    await cleanupHosts.pop()?.();
  }
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SiteIconService SSRF, MIME validation, caching & HTTP route", () => {
  it("validates raster, ICO, and clean static SVG while strictly rejecting unsafe SVG/HTML payloads", () => {
    const enc = (s: string) => new TextEncoder().encode(s);

    expect(detectSafeSiteIconMime(SAMPLE_PNG)).toBe("image/png");
    expect(detectSafeSiteIconMime(SAMPLE_JPEG)).toBe("image/jpeg");
    expect(detectSafeSiteIconMime(SAMPLE_GIF)).toBe("image/gif");
    expect(detectSafeSiteIconMime(SAMPLE_WEBP)).toBe("image/webp");
    expect(detectSafeSiteIconMime(SAMPLE_ICO)).toBe("image/x-icon");
    expect(detectSafeSiteIconMime(CLEAN_SVG)).toBe("image/svg+xml");
    expect(detectSafeSiteIconMime(CLEAN_XML_SVG)).toBe("image/svg+xml");

    // Truncated / empty ICO
    expect(detectSafeSiteIconMime(new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x00, 0x00]))).toBeNull();
    // HTML error page
    expect(detectSafeSiteIconMime(enc("<!doctype html><html><body>404</body></html>"))).toBeNull();
    // Unsafe SVGs
    expect(detectSafeSiteIconMime(enc("<svg><script>alert(1)</script></svg>"))).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg onload="alert(1)"><circle r="5"/></svg>'))).toBeNull();
    expect(detectSafeSiteIconMime(enc("<svg/onerror=alert(1)><circle r='5'/></svg>"))).toBeNull();
    expect(detectSafeSiteIconMime(enc("<svg><foreignObject><div>x</div></foreignObject></svg>"))).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg><a href="javascript:alert(1)"><rect/></a></svg>'))).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg><image href="data:text/html;base64,PHNjcmlwdD4="/></svg>'))).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg><iframe src="https://evil.example"/> </svg>'))).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg><object data="x"/></svg>'))).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg><embed src="x"/></svg>'))).toBeNull();
    expect(
      detectSafeSiteIconMime(
        enc('<svg xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://evil.example/p.png"/></svg>'),
      ),
    ).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg><use href="http://evil.example/x.svg#a"/></svg>'))).toBeNull();
    expect(detectSafeSiteIconMime(enc('<svg><rect style="fill:url(https://evil.example/x)"/></svg>'))).toBeNull();
    // Oversized SVG (> 64 KiB)
    const oversizedSvg = enc(`<svg>${"a".repeat(65 * 1024)}</svg>`);
    expect(detectSafeSiteIconMime(oversizedSvg)).toBeNull();
  });

  it("blocks private/reserved IPs, non-HTTPS protocols, credentials, IP literals, and internal hostnames", () => {
    // Private / reserved IPs
    for (const ip of [
      "0.0.0.0",
      "0.1.2.3",
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.254",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%en0",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.2",
      "::ffff:169.254.169.254",
      "not-an-ip",
    ]) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} blocked`).toBe(true);
    }

    // Public IPs
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"]) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} allowed`).toBe(false);
    }

    // Hostname validation
    expect(normalizePublicHostname("linear.app")).toBe("linear.app");
    expect(normalizePublicHostname("MCP.Linear.App.")).toBe("mcp.linear.app");
    for (const bad of [
      "localhost",
      "foo.localhost",
      "printer.local",
      "metadata.google.internal",
      "nas.lan",
      "router.home.arpa",
      "intranet",
      "127.0.0.1",
      "10.0.0.1",
      "[::1]",
      "127.1",
      "2130706433",
    ]) {
      expect(normalizePublicHostname(bad), `expected ${bad} rejected`).toBeNull();
    }

    // URL validation
    expect(parseSafeSiteIconUrl("https://cdn.example.com/logo.png")?.hostname).toBe("cdn.example.com");
    for (const badUrl of [
      "http://example.com/logo.png",
      "file:///etc/passwd",
      "data:image/png;base64,AAAA",
      "https://user:pass@example.com/logo.png",
      "https://127.0.0.1/logo.png",
      "https://[::1]/logo.png",
      "https://localhost/logo.png",
      "https://api.internal/logo.png",
      "https://example.com:8443/logo.png",
    ]) {
      expect(parseSafeSiteIconUrl(badUrl), `expected ${badUrl} rejected`).toBeNull();
    }

    // Subdomain stripping
    expect(stripCommonSubdomains("mcp.linear.app")).toBe("linear.app");
    expect(stripCommonSubdomains("api.stripe.com")).toBe("stripe.com");
    expect(stripCommonSubdomains("www.api.example.com")).toBe("example.com");
    expect(stripCommonSubdomains("mcp.so")).toBe("mcp.so");
    expect(stripCommonSubdomains("app.co.uk")).toBe("app.co.uk");
  });

  it("fetches explicit iconUrl first, caches on disk, deduplicates concurrent calls, and supports negative cache & refresh", async () => {
    const dataDir = makeTempDir("ramulus-site-icon-");
    let now = 1_000_000;
    const requested: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requested.push(url);
      if (url === "https://assets.linear.app/logo.svg") {
        await firstGate;
        return new Response(CLEAN_SVG, { status: 200, headers: { "content-type": "image/svg+xml" } });
      }
      if (url === "https://missing.example.org/icon.png") {
        return new Response("Not Found", { status: 404 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const svc = new SiteIconService({ dataDir, fetch: mockFetch, now: () => now });

    // Concurrent single-flight deduplication
    const p1 = svc.get({ url: "https://assets.linear.app/logo.svg" });
    const p2 = svc.get({ url: "https://assets.linear.app/logo.svg" });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).not.toBeNull();
    expect(r1?.mime).toBe("image/svg+xml");
    expect(r2?.etag).toBe(r1?.etag);
    expect(requested).toEqual(["https://assets.linear.app/logo.svg"]);

    // Subsequent call hits disk cache (0 network calls)
    const r3 = await svc.get({ url: "https://assets.linear.app/logo.svg" });
    expect(r3?.etag).toBe(r1?.etag);
    expect(requested).toHaveLength(1);

    // Refresh bypasses disk cache
    const r4 = await svc.get({ url: "https://assets.linear.app/logo.svg", refresh: true });
    expect(r4?.mime).toBe("image/svg+xml");
    expect(requested).toHaveLength(2);

    // Negative cache avoids repeated upstream cascades for 10m
    const beforeMiss = requested.length;
    expect(await svc.get({ url: "https://missing.example.org/icon.png" })).toBeNull();
    const afterFirstMiss = requested.length;
    expect(afterFirstMiss).toBeGreaterThan(beforeMiss);

    // Within 10m TTL -> 0 new calls
    now += 5 * 60_000;
    expect(await svc.get({ url: "https://missing.example.org/icon.png" })).toBeNull();
    expect(requested.length).toBe(afterFirstMiss);

    // After 10m TTL -> tries again
    now += 6 * 60_000;
    expect(await svc.get({ url: "https://missing.example.org/icon.png" })).toBeNull();
    expect(requested.length).toBeGreaterThan(afterFirstMiss);
  });

  it("runs the full domain favicon fallback cascade after stripping mcp./api. prefixes", async () => {
    const dataDir = makeTempDir("ramulus-site-cascade-");
    const calls: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      // Google S2 returns 404, DuckDuckGo returns broken 0-byte, apple-touch-icon returns HTML, favicon.ico succeeds
      if (url === "https://www.google.com/s2/favicons?domain=acme.io&sz=128") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "https://icons.duckduckgo.com/ip3/acme.io.ico") {
        return new Response(new Uint8Array(), { status: 200, headers: { "content-type": "image/x-icon" } });
      }
      if (url === "https://acme.io/apple-touch-icon.png") {
        return new Response("<html>not an image</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url === "https://acme.io/favicon.ico") {
        return new Response(SAMPLE_ICO, { status: 200, headers: { "content-type": "image/x-icon" } });
      }
      return new Response("Not Found", { status: 404 });
    };

    const svc = new SiteIconService({ dataDir, fetch: mockFetch });
    const res = await svc.get({ domain: "mcp.acme.io" });
    expect(res).not.toBeNull();
    expect(res?.mime).toBe("image/x-icon");
    expect(calls).toEqual([
      "https://www.google.com/s2/favicons?domain=acme.io&sz=128",
      "https://icons.duckduckgo.com/ip3/acme.io.ico",
      "https://acme.io/apple-touch-icon.png",
      "https://acme.io/favicon.ico",
    ]);
  });

  it("blocks DNS-resolved private IPs and SSRF redirects via resolveHost", async () => {
    const dataDir = makeTempDir("ramulus-site-ssrf-");
    const fetched: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url === "https://public.example.com/redirect.png") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://rebind.example.com/secret.png" },
        });
      }
      return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
    };

    const resolveHost = async (hostname: string): Promise<readonly string[]> => {
      if (hostname === "rebind.example.com") return ["127.0.0.1"];
      if (hostname === "tailnet.example.com") return ["100.64.12.34"];
      if (hostname === "public.example.com") return ["93.184.216.34"];
      return ["93.184.216.34"];
    };

    const svc = new SiteIconService({ dataDir, fetch: mockFetch, resolveHost });

    // Private DNS resolution blocked with 0 outbound HTTP calls
    expect(await svc.get({ domain: "tailnet.example.com" })).toBeNull();
    expect(fetched).toEqual([]);

    // Public URL redirecting to private-IP host is blocked before following hop
    expect(await svc.get({ url: "https://public.example.com/redirect.png", domain: "tailnet.example.com" })).toBeNull();
    expect(fetched).toEqual(["https://public.example.com/redirect.png"]);

    // Unsafe URLs never invoke fetch
    const before = fetched.length;
    expect(await svc.get({ url: "http://127.0.0.1/icon.png" })).toBeNull();
    expect(await svc.get({ url: "https://user:pass@public.example.com/icon.png" })).toBeNull();
    expect(await svc.get({ domain: "localhost" })).toBeNull();
    expect(fetched.length).toBe(before);
  });

  it("serves GET /api/avatars/site with 400 validation, 200 + sandbox CSP + ETag, 304, and 404", async () => {
    const root = makeTempDir("ramulus-host-site-icon-");
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: root,
        dataDir: join(root, "data"),
        personalDir: join(root, "personal"),
        hostName: "test-host",
        webDist: null,
      },
      {
        adapters: [],
        probeOnStart: false,
        siteIconFetch: async (input) => {
          const url = String(input);
          if (url === "https://www.google.com/s2/favicons?domain=linear.app&sz=128") {
            return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
          }
          if (url === "https://cdn.example.com/evil.svg") {
            return new Response("<svg><script>alert(1)</script></svg>", {
              status: 200,
              headers: { "content-type": "image/svg+xml" },
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      },
    );
    cleanupHosts.push(() => host.close());

    const app = createApp(host);
    const authHeader = { authorization: `Bearer ${host.token}` };

    // 400 on missing or SSRF-invalid query
    expect((await app.request("/api/avatars/site", { headers: authHeader })).status).toBe(400);
    expect(
      (await app.request("/api/avatars/site?url=http%3A%2F%2F127.0.0.1%2Fsecret.png", { headers: authHeader })).status,
    ).toBe(400);
    expect((await app.request("/api/avatars/site?domain=localhost", { headers: authHeader })).status).toBe(400);

    // 200 with sandbox CSP, nosniff, cache-control, and ETag
    const okRes = await app.request("/api/avatars/site?domain=mcp.linear.app", { headers: authHeader });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toBe("image/png");
    expect(okRes.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okRes.headers.get("content-security-policy")).toBe(SITE_ICON_CSP);
    const etag = okRes.headers.get("etag");
    expect(etag).toBeTruthy();

    // 304 on ETag match
    const notMod = await app.request("/api/avatars/site?domain=mcp.linear.app", {
      headers: { ...authHeader, "if-none-match": etag ?? "" },
    });
    expect(notMod.status).toBe(304);

    // 404 on rejected malicious SVG & unknown icon
    const evilRes = await app.request("/api/avatars/site?url=https%3A%2F%2Fcdn.example.com%2Fevil.svg", {
      headers: authHeader,
    });
    expect(evilRes.status).toBe(404);
  });

  it("permits TUN proxy fake-IP DNS (198.18.0.0/15 + paired 2001:2::/48 or fc00::/18) while keeping SSRF targets blocked", async () => {
    const dataDir = makeTempDir("ramulus-site-icon-tun-");
    const fetchMock: typeof fetch = async () =>
      new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });

    // Mihomo / Clash TUN fake-IPv4 + RFC 5180 fake-IPv6
    const tunSvc = new SiteIconService({
      dataDir,
      fetch: fetchMock,
      resolveHost: async () => ["198.18.0.89", "2001:2::58"],
    });
    const okTun = await tunSvc.get({ domain: "linear.app" });
    expect(okTun?.mime).toBe("image/png");

    // Clash fake-IPv4 + paired fc00::/18 IPv6
    const clashSvc = new SiteIconService({
      dataDir: makeTempDir("ramulus-site-icon-clash-"),
      fetch: fetchMock,
      resolveHost: async () => ["198.18.0.91", "fc00::12"],
    });
    const okClash = await clashSvc.get({ domain: "context7.com" });
    expect(okClash?.mime).toBe("image/png");

    // Standalone fc00::1 WITHOUT 198.18.0.0/15 MUST remain blocked
    const ulaSvc = new SiteIconService({
      dataDir: makeTempDir("ramulus-site-icon-ula-"),
      fetch: fetchMock,
      resolveHost: async () => ["fc00::1"],
    });
    expect(await ulaSvc.get({ domain: "internal.example" })).toBeNull();

    // Mixed fake-IP + loopback or cloud metadata MUST remain blocked
    const mixedSvc = new SiteIconService({
      dataDir: makeTempDir("ramulus-site-icon-mixed-"),
      fetch: fetchMock,
      resolveHost: async () => ["198.18.0.89", "169.254.169.254"],
    });
    expect(await mixedSvc.get({ domain: "evil.example" })).toBeNull();

    // Direct IP literal 198.18.0.1 MUST remain rejected at query validation
    expect(parseSafeSiteIconUrl("https://198.18.0.1/icon.png")).toBeNull();
  });
});
