// Main-process sandboxed HTML document store served over `ramulus-sandbox://frame/<token>`.
// Keeps the main Desktop renderer's strict CSP (`script-src 'self'; base-uri 'none'`) intact without
// being inherited into sandboxed preview iframes (`about:srcdoc` inherits parent CSP per CSP3/Chromium),
// while enforcing a non-bypassable ceiling CSP (`connect-src 'none'; object-src 'none'; frame-src 'none'`),
// unguessable 192-bit tokens, bounded LRU memory, and active-token navigation allowlisting.
import { randomBytes } from "node:crypto";

export const SANDBOX_FRAME_SCHEME = "ramulus-sandbox";
const SANDBOX_FRAME_HOST = "frame";
const MAX_SANDBOX_DOCS = 256;
const MAX_SANDBOX_DOC_BYTES = 16 * 1024 * 1024;
export const SANDBOX_FRAME_CEILING_CSP = "connect-src 'none'; object-src 'none'; frame-src 'none'";

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

interface RegisteredSandboxFrame {
  id: string;
  url: string;
}

export interface SandboxFrameStore {
  register(html: string): RegisteredSandboxFrame;
  release(id: string): boolean;
  isAllowedNavigationUrl(rawUrl: string): boolean;
  handleRequest(request: Request): Response;
  size(): number;
  clear(): void;
}

function extractToken(rawUrl: string): string | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return null;
  if (parsed.protocol !== `${SANDBOX_FRAME_SCHEME}:` || parsed.hostname !== SANDBOX_FRAME_HOST) return null;
  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const match = /^\/([A-Za-z0-9_-]{16,64})$/.exec(parsed.pathname);
  return match?.[1] ?? null;
}

export function createSandboxFrameStore(options?: {
  maxDocs?: number;
  maxBytes?: number;
  generateId?: () => string;
}): SandboxFrameStore {
  const maxDocs = Math.max(1, options?.maxDocs ?? MAX_SANDBOX_DOCS);
  const maxBytes = Math.max(1024, options?.maxBytes ?? MAX_SANDBOX_DOC_BYTES);
  const generateId = options?.generateId ?? (() => randomBytes(24).toString("base64url"));
  const docs = new Map<string, string>();

  const evictOverflow = () => {
    while (docs.size > maxDocs) {
      const oldest = docs.keys().next().value;
      if (oldest === undefined) break;
      docs.delete(oldest);
    }
  };

  return {
    register(html: string): RegisteredSandboxFrame {
      if (typeof html !== "string") {
        throw new Error("Sandbox frame HTML must be a string");
      }
      if (Buffer.byteLength(html, "utf8") > maxBytes) {
        throw new Error("Sandbox frame HTML exceeds maximum allowed size");
      }
      const id = generateId();
      if (!TOKEN_RE.test(id)) {
        throw new Error("Generated sandbox frame token is invalid");
      }
      docs.delete(id);
      docs.set(id, html);
      evictOverflow();
      return {
        id,
        url: `${SANDBOX_FRAME_SCHEME}://${SANDBOX_FRAME_HOST}/${id}`,
      };
    },

    release(id: string): boolean {
      if (typeof id !== "string" || !TOKEN_RE.test(id)) return false;
      return docs.delete(id);
    },

    isAllowedNavigationUrl(rawUrl: string): boolean {
      if (typeof rawUrl !== "string") return false;
      const token = extractToken(rawUrl);
      return token !== null && docs.has(token);
    },

    handleRequest(request: Request): Response {
      const method = request.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
        });
      }
      const token = extractToken(request.url);
      const html = token ? docs.get(token) : undefined;
      if (html === undefined) {
        return new Response("Not Found", {
          status: 404,
          headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response(method === "HEAD" ? null : html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": SANDBOX_FRAME_CEILING_CSP,
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      });
    },

    size(): number {
      return docs.size;
    },

    clear(): void {
      docs.clear();
    },
  };
}
