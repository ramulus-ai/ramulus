// SSRF-safe, disk-cached site/service icon fetcher for Ramulus Library (MCP servers, Skills, Plugins, Market items).
// Enforces strict HTTPS-only public hostnames + DNS-resolved IP checks on every hop, verifies raster/ICO magic bytes
// and static script-free SVGs, caches positive results on disk (7d TTL) and negative misses briefly (10m TTL),
// with single-flight request deduplication.
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_ICON_BYTES = 256 * 1024;
const MAX_SVG_BYTES = 64 * 1024;
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60_000;
const NEGATIVE_TTL_MS = 10 * 60_000;
const MAX_NEGATIVE_ENTRIES = 512;

export const SITE_ICON_CSP = "default-src 'none'; sandbox";

export interface CachedSiteIconResult {
  bytes: Uint8Array;
  mime: string;
  etag: string;
  fetchedAt: number;
}

interface DiskSiteIconMeta {
  mime: string;
  etag: string;
  fetchedAt: number;
}

export type ResolveHostFn = (hostname: string) => Promise<readonly string[]>;

export interface SiteIconServiceOptions {
  dataDir: string;
  fetch?: typeof fetch;
  /** Optional DNS resolver override for deterministic tests; defaults to `dns.lookup` in production. */
  resolveHost?: ResolveHostFn;
  now?: () => number;
}

export interface SiteIconQuery {
  url?: string | null | undefined;
  domain?: string | null | undefined;
  refresh?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface NormalizedSiteIconQuery {
  url: string | null;
  domain: string | null;
  candidateDomain: string | null;
}

const RESERVED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".localdomain"] as const;

const COMMON_SUBDOMAIN_PREFIXES = ["mcp.", "api.", "connect.", "docs.", "app.", "www."] as const;

const SECOND_LEVEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "com.cn",
  "net.cn",
  "org.cn",
  "com.br",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "com.tw",
  "com.hk",
  "com.sg",
  "co.nz",
  "co.in",
  "com.mx",
  "co.za",
]);

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (RFC 6598 CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function parseIpv4(raw: string): [number, number, number, number] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function parseIpv6Groups(raw: string): number[] | null {
  const stripped =
    raw
      .replace(/^\[|\]$/g, "")
      .split("%", 1)[0]
      ?.toLowerCase() ?? "";
  if (!stripped) return null;

  let working = stripped;
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(working.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];

  const parsePart = (segments: string[]): number[] | null => {
    const out: number[] = [];
    for (const seg of segments) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };

  const leftNums = parsePart(left);
  const rightNums = parsePart(right);
  if (!leftNums || !rightNums) return null;

  if (halves.length === 1) {
    return leftNums.length === 8 ? leftNums : null;
  }
  const missing = 8 - (leftNums.length + rightNums.length);
  if (missing < 1) return null;
  return [...leftNums, ...new Array<number>(missing).fill(0), ...rightNums];
}

/**
 * Detects RFC 2544 `198.18.0.0/15` IPv4 addresses used as virtual fake-IP pools by local TUN proxies
 * (Clash / Mihomo / Surge / sing-box / Shadowrocket) when resolving public hostnames.
 */
function isTunFakeIpv4(rawIp: string): boolean {
  const cleaned =
    rawIp
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%", 1)[0] ?? "";
  if (isIP(cleaned) !== 4) return false;
  const octets = parseIpv4(cleaned);
  return Boolean(octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19));
}

/**
 * Detects paired IPv6 fake-IP pools (`2001:2::/48` RFC 5180 benchmarking or `fc00::/18` Clash/Mihomo IPv6 fake-IP)
 * only when the same DNS lookup also returned an RFC 2544 `198.18.0.0/15` TUN fake-IPv4 record.
 */
function isPairedTunFakeIpv6(rawIp: string): boolean {
  const cleaned =
    rawIp
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%", 1)[0] ?? "";
  if (isIP(cleaned) !== 6) return false;
  const g = parseIpv6Groups(cleaned);
  if (!g || g.length !== 8) return false;
  const [g0 = 0, g1 = 0, g2 = 0] = g;
  // 2001:2::/48 (RFC 5180 IPv6 benchmarking / Mihomo fake-IPv6 default)
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return true;
  // fc00::/18 (common Clash/sing-box fake-IPv6 pool, only allowed when paired with 198.18.0.0/15)
  if (g0 === 0xfc00 && (g1 & 0xc000) === 0x0000) return true;
  return false;
}

/** Returns `true` if `rawIp` is invalid or belongs to a private, loopback, link-local, CGNAT, or reserved range. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  const withoutZone = cleaned.split("%", 1)[0] ?? "";
  const version = isIP(withoutZone);
  if (version === 4) {
    const octets = parseIpv4(withoutZone);
    if (!octets) return true;
    return isPrivateOrReservedIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
  }
  if (version === 6) {
    const g = parseIpv6Groups(withoutZone);
    if (!g || g.length !== 8) return true;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;

    // :: (unspecified) and ::1 (loopback)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateOrReservedIpv4Octets(g6 >>> 8, g6 & 0xff, g7 >>> 8, g7 & 0xff);
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIpv4Octets(g6 >>> 8, g6 & 0xff, g7 >>> 8, g7 & 0xff);
    }
    // 64:ff9b:1::/48 (NAT64 local-use)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
    // 100::/64 (discard-only)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // 2001:db8::/32 (documentation)
    if (g0 === 0x2001 && g1 === 0x0db8) return true;
    // fc00::/7 (unique local address)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((g0 & 0xff00) === 0xff00) return true;
    return false;
  }
  // Fail closed on unparseable address strings.
  return true;
}

/** Validates and normalizes a public DNS hostname (rejects IP literals, localhost, single-label, and private suffixes). */
export function normalizePublicHostname(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) return null;
  if (trimmed.includes("[") || trimmed.includes("]") || trimmed.includes(":") || /[\s/\\@?#]/.test(trimmed)) {
    return null;
  }
  const host = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  if (!host || host.includes("..") || isIP(host) !== 0) return null;
  if (host === "localhost") return null;
  for (const suffix of RESERVED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return null;
  }
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1] ?? "";
  if (!PUBLIC_TLD_RE.test(tld)) return null;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }
  return host;
}

/** Strips common API/MCP/docs/app/www subdomain prefixes when a valid public root domain remains. */
export function stripCommonSubdomains(hostname: string): string {
  let current = hostname;
  for (let pass = 0; pass < 2; pass++) {
    let stripped = false;
    for (const prefix of COMMON_SUBDOMAIN_PREFIXES) {
      if (!current.startsWith(prefix)) continue;
      const rest = current.slice(prefix.length);
      if (rest.includes(".") && !SECOND_LEVEL_PUBLIC_SUFFIXES.has(rest) && normalizePublicHostname(rest)) {
        current = rest;
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return current;
}

/** Validates an explicit site icon URL: HTTPS only, no credentials, standard port, public hostname. */
export function parseSafeSiteIconUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.port && url.port !== "443") return null;
    if (!normalizePublicHostname(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

/** Normalizes and validates `{ url, domain }` input for `/api/avatars/site` and `SiteIconService.get`. */
export function resolveSiteIconQuery(input: {
  url?: string | null | undefined;
  domain?: string | null | undefined;
}): NormalizedSiteIconQuery | null {
  const rawUrl = input.url?.trim() ?? "";
  const rawDomain = input.domain?.trim() ?? "";
  const parsedUrl = rawUrl ? parseSafeSiteIconUrl(rawUrl) : null;
  // If the caller supplied an explicit URL that failed SSRF validation and no separate valid domain, reject immediately.
  const normalizedDomain = rawDomain ? normalizePublicHostname(rawDomain) : null;
  if (!parsedUrl && !normalizedDomain) return null;
  const effectiveDomain = normalizedDomain ?? (parsedUrl ? normalizePublicHostname(parsedUrl.hostname) : null);
  const candidateDomain = effectiveDomain ? stripCommonSubdomains(effectiveDomain) : null;
  return {
    url: parsedUrl ? parsedUrl.toString() : null,
    domain: effectiveDomain,
    candidateDomain,
  };
}

const SVG_FORBIDDEN_RE =
  /<(?:script|foreignobject|iframe|object|embed|applet|meta|link|base)\b|<!entity\b|(?:^|[\s/'"`])on[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text\/html|application\/|image\/svg)|(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/|file:|ftp:)|url\(\s*["']?\s*(?:https?:|\/\/|file:|ftp:|data\s*:\s*text\/html)|@import\b/i;

function isSafeStaticSvg(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16 || bytes.byteLength > MAX_SVG_BYTES) return false;
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return false;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  // Strip optional UTF-8 BOM, leading whitespace, and XML comments before checking root tag.
  const head = text.replace(/^\uFEFF/, "").replace(/^(?:\s|<!--[\s\S]*?-->)*/, "");
  const startsSvg = /^<svg(?:\s|>|\/)/i.test(head);
  const startsXmlSvg = /^<\?xml\b[\s\S]*?<svg(?:\s|>|\/)/i.test(head);
  if (!startsSvg && !startsXmlSvg) return false;
  if (!/<\/svg\s*>|<svg\b[^>]*\/>/i.test(head)) return false;
  if (SVG_FORBIDDEN_RE.test(text)) return false;
  return true;
}

/** Validates PNG/JPEG/GIF/WebP/ICO magic bytes or strict static script-free SVG (`<= 64 KiB`). */
export function detectSafeSiteIconMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // ICO: 00 00 01 00 + non-zero image count, minimum 6-byte header + 16-byte directory entry
  if (
    bytes.byteLength >= 22 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00 &&
    ((bytes[4] ?? 0) | ((bytes[5] ?? 0) << 8)) > 0
  ) {
    return "image/x-icon";
  }
  // Static safe SVG
  if (isSafeStaticSvg(bytes)) {
    return "image/svg+xml";
  }
  return null;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function defaultResolveHost(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export class SiteIconService {
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly resolveHost: ResolveHostFn | null;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<CachedSiteIconResult | null>>();
  private readonly negativeCache = new Map<string, number>();

  constructor(options: SiteIconServiceOptions) {
    this.cacheDir = join(options.dataDir, "avatars", "site");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    // Run real DNS validation in production; when a custom mock `fetch` is injected without `resolveHost`,
    // skip OS DNS so deterministic unit tests work offline while still permitting explicit `resolveHost` tests.
    this.resolveHost = options.resolveHost ?? (options.fetch ? null : defaultResolveHost);
    this.now = options.now ?? Date.now;
  }

  private diskPaths(key: string): { binPath: string; metaPath: string } {
    return {
      binPath: join(this.cacheDir, `${key}.bin`),
      metaPath: join(this.cacheDir, `${key}.meta.json`),
    };
  }

  private readDisk(key: string): CachedSiteIconResult | null {
    const { binPath, metaPath } = this.diskPaths(key);
    if (!existsSync(binPath) || !existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<DiskSiteIconMeta>;
      if (typeof meta.mime !== "string" || typeof meta.etag !== "string" || typeof meta.fetchedAt !== "number") {
        return null;
      }
      const bytes = new Uint8Array(readFileSync(binPath));
      const detectedMime = detectSafeSiteIconMime(bytes);
      if (!detectedMime) return null;
      return { bytes, mime: detectedMime, etag: meta.etag, fetchedAt: meta.fetchedAt };
    } catch {
      return null;
    }
  }

  private writeDisk(key: string, entry: CachedSiteIconResult): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      const { binPath, metaPath } = this.diskPaths(key);
      const suffix = `${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      const tmpBin = `${binPath}.${suffix}`;
      const tmpMeta = `${metaPath}.${suffix}`;
      writeFileSync(tmpBin, entry.bytes, { mode: 0o600 });
      writeFileSync(
        tmpMeta,
        JSON.stringify({ mime: entry.mime, etag: entry.etag, fetchedAt: entry.fetchedAt } satisfies DiskSiteIconMeta),
        { mode: 0o600 },
      );
      renameSync(tmpBin, binPath);
      renameSync(tmpMeta, metaPath);
    } catch {
      // Best-effort disk cache write; still serve the live fetched icon.
    }
  }

  private async isHostDnsPublic(hostname: string): Promise<boolean> {
    if (!this.resolveHost) return true;
    try {
      const addresses = await this.resolveHost(hostname);
      if (addresses.length === 0) return false;
      const hasTunFakeV4 = addresses.some((addr) => isTunFakeIpv4(addr));
      for (const addr of addresses) {
        if (isTunFakeIpv4(addr)) continue;
        if (hasTunFakeV4 && isPairedTunFakeIpv6(addr)) continue;
        if (isPrivateOrReservedIp(addr)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private async fetchSingleCandidate(
    rawUrl: string,
    cacheKey: string,
    signal?: AbortSignal,
  ): Promise<CachedSiteIconResult | null> {
    if (signal?.aborted) return null;
    let currentUrl = rawUrl;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const checked = parseSafeSiteIconUrl(currentUrl);
        if (!checked) return null;
        if (!(await this.isHostDnsPublic(checked.hostname))) return null;

        const response = await this.fetchImpl(checked.toString(), {
          method: "GET",
          redirect: "manual",
          headers: {
            accept: "image/png,image/svg+xml,image/webp,image/jpeg,image/x-icon,image/gif;q=0.9,*/*;q=0.1",
            "user-agent": "Ramulus-Host/1.0",
          },
          signal: combinedSignal,
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location || hop === MAX_REDIRECTS) return null;
          try {
            currentUrl = new URL(location, checked).toString();
          } catch {
            return null;
          }
          continue;
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return null;
        }

        const bytes = await readBoundedBytes(response, MAX_ICON_BYTES);
        if (!bytes || bytes.byteLength === 0) return null;
        const mime = detectSafeSiteIconMime(bytes);
        if (!mime) return null;

        const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        return {
          bytes,
          mime,
          etag: `"site-${cacheKey.slice(0, 12)}-${digest}"`,
          fetchedAt: this.now(),
        };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchCascade(
    query: NormalizedSiteIconQuery,
    cacheKey: string,
    signal?: AbortSignal,
  ): Promise<CachedSiteIconResult | null> {
    const candidates: string[] = [];
    if (query.url) {
      candidates.push(query.url);
    }
    if (query.candidateDomain) {
      // Block private-resolving target domains before sending them to any favicon proxy or direct origin.
      const domainPublic = await this.isHostDnsPublic(query.candidateDomain);
      if (domainPublic) {
        const encoded = encodeURIComponent(query.candidateDomain);
        candidates.push(
          `https://www.google.com/s2/favicons?domain=${encoded}&sz=128`,
          `https://icons.duckduckgo.com/ip3/${encoded}.ico`,
          `https://${query.candidateDomain}/apple-touch-icon.png`,
          `https://${query.candidateDomain}/favicon.ico`,
        );
      }
    }

    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (signal?.aborted) return null;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const hit = await this.fetchSingleCandidate(candidate, cacheKey, signal);
      if (hit) return hit;
    }
    return null;
  }

  async get(query: SiteIconQuery): Promise<CachedSiteIconResult | null> {
    const normalized = resolveSiteIconQuery(query);
    if (!normalized) return null;

    const canonical = JSON.stringify({
      url: normalized.url,
      domain: normalized.candidateDomain,
    });
    const key = createHash("sha256").update(canonical).digest("hex").slice(0, 32);
    const now = this.now();
    const disk = this.readDisk(key);

    if (!query.refresh) {
      if (disk && now - disk.fetchedAt < POSITIVE_TTL_MS) {
        return disk;
      }
      const negUntil = this.negativeCache.get(key);
      if (negUntil !== undefined && now < negUntil) {
        return disk;
      }
    }

    const inflightKey = query.refresh ? `${key}:refresh` : key;
    const existing = this.inflight.get(inflightKey);
    if (existing) return existing;

    const promise = (async () => {
      const fresh = await this.fetchCascade(normalized, key, query.signal);
      if (fresh) {
        this.negativeCache.delete(key);
        this.writeDisk(key, fresh);
        return fresh;
      }
      // On refresh/expiry failure, keep stale disk icon if we already had one; otherwise record brief negative cache.
      if (!query.refresh && disk) return disk;
      const exp = this.now() + NEGATIVE_TTL_MS;
      if (this.negativeCache.size >= MAX_NEGATIVE_ENTRIES) {
        const nowTs = this.now();
        for (const [k, until] of this.negativeCache) {
          if (until <= nowTs) this.negativeCache.delete(k);
        }
        if (this.negativeCache.size >= MAX_NEGATIVE_ENTRIES) {
          const oldest = this.negativeCache.keys().next().value;
          if (oldest !== undefined) this.negativeCache.delete(oldest);
        }
      }
      this.negativeCache.set(key, exp);
      return null;
    })().finally(() => {
      this.inflight.delete(inflightKey);
    });

    this.inflight.set(inflightKey, promise);
    return promise;
  }
}
