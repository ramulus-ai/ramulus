import { z } from "zod";
import { isLoopbackHostname } from "./loopback.ts";

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Public sentinels used by legacy accounts with an anonymous local gateway. */
export function isAnonymousMagpieKey(secret?: string) {
  return !secret || ["local", "local-no-key", "magpie"].includes(secret);
}

/** Shared by the ACP launch adapters, native discovery and account selectors. */
export function isLocalMagpieEndpoint(raw: string): boolean {
  if (/[{}?#]/.test(raw)) return false;
  const url = parseUrl(raw);
  return !!url && /^https?:$/.test(url.protocol) && isLoopbackHostname(url.hostname) && !url.username && !url.password;
}

/** A direct gateway takes a separate key. Never accept an authenticated Web UI link as a gateway. */
export function remoteMagpieBaseUrl(input: string): string | null {
  const value = input.trim();
  if (!/^https?:\/\/[^/\\?#@\s]+(?:\/(?:v1\/?)?)?$/i.test(value)) return null;
  const url = parseUrl(value);
  if (!url) return null;
  const hostname = url.hostname.replace(/\.+$/, "");
  if (
    isLoopbackHostname(hostname) ||
    /^(?:127\.|0\.0\.0\.0$|\[::(?:ffff:7f[0-9a-f]{2}:[0-9a-f]+)?\]$)/i.test(hostname) ||
    hostname.endsWith(".localhost")
  )
    return null;
  return `${url.origin}/v1`;
}

/** Reduce an HTTP endpoint to a displayable origin, excluding links with embedded user info. */
export function magpieOrigin(input: string): string | null {
  const url = parseUrl(input);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  return url.origin;
}

export const MagpieObservation = z.object({
  state: z.enum(["missing", "stopped", "healthy", "unauthorized", "unreachable", "unknown"]),
  version: z
    .string()
    .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/)
    .nullable(),
  endpoint: z
    .string()
    .refine((s) => magpieOrigin(s) === s && isLoopbackHostname(new URL(s).hostname))
    .nullable(),
  sync: z.object({
    state: z.enum(["off", "configured", "synced", "conflict", "failed", "unknown"]),
    provider: z.enum(["WebDAV", "S3", "GitHub", "Azure Blob", "Google Drive"]).nullable(),
    automatic: z.boolean().optional(),
  }),
  // Older Hosts and installations without configured Sync omit these observations.
  background: z
    .object({
      role: z.enum(["app", "tray", "serve", "web", "tui", "unknown"]),
      login: z.enum(["on", "off", "approval", "unknown"]),
      service: z.enum(["absent", "enabled", "manual", "stopped", "unsupported", "unknown"]),
    })
    .optional(),
  canOpen: z.boolean(),
  canEmbed: z.boolean().optional(),
});
export type MagpieObservation = z.infer<typeof MagpieObservation>;

export const MagpieHandoffRequest = z.object({ surface: z.enum(["magpie", "sync"]) }).strict();
export type MagpieHandoffRequest = z.infer<typeof MagpieHandoffRequest>;
/** Reports launcher acknowledgement only. Magpie has no portable shortcut to Sync and backup. */
export const MagpieHandoffResult = z.object({
  state: z.enum(["requested", "unavailable", "unknown"]),
  guide: z.literal("sync").nullable(),
});
export type MagpieHandoffResult = z.infer<typeof MagpieHandoffResult>;

// Opaque, disposable references to one running native Web instance. Every call still needs Host admin access.
export const MagpieWebSession = z.object({
  id: z.uuid(),
  bundle: z.string().max(24 * 1024 * 1024),
  boot: z.string().max(512 * 1024),
});
export type MagpieWebSession = z.infer<typeof MagpieWebSession>;

function webResource(path: string, asset: boolean) {
  if (asset) {
    if (!/^(?:[\w.-]+\/)*[\w.-]+\.(?:css|js)(?:\?[\w=&.-]+)?$/.test(path)) return false;
  } else if (!/^(?:api\/|icons\/|words\.js\?)/.test(path) || /[\s\\#\0]/.test(path)) return false;
  try {
    const url = new URL(path, "https://magpie.invalid/");
    if (url.searchParams.has("k") || url.pathname.slice(1) !== path.split("?")[0]) return false;
    return !decodeURIComponent(url.pathname)
      .split("/")
      .some((part) => part === "." || part === ".." || /[\\\0]/.test(part));
  } catch {
    return false;
  }
}

export const MagpieWebRequest = z
  .object({
    id: z.uuid(),
    path: z.string().max(8192),
    method: z.enum(["GET", "POST"]),
    asset: z.boolean().optional(),
    body: z
      .string()
      .max(8 * 1024 * 1024)
      .optional(),
    had: z
      .string()
      .regex(/^[\w.-]{1,256}$/)
      .optional(),
  })
  .strict()
  .refine((v) => webResource(v.path, !!v.asset))
  .refine((v) => (v.method === "POST" ? !v.asset && v.path.startsWith("api/") : v.body === undefined));
export type MagpieWebRequest = z.infer<typeof MagpieWebRequest>;

export const MagpieWebResponse = z.object({
  status: z.number().int().min(200).max(599),
  headers: z.record(z.string(), z.string()),
  base64: z.string(),
});
export type MagpieWebResponse = z.infer<typeof MagpieWebResponse>;

/** A read of an existing binding. A caller can never provide an endpoint or key. */
export const MagpieCatalogRequest = z
  .object({
    credentialId: z.string().min(1).max(256),
    revision: z.string().min(1).max(256).nullable(),
  })
  .strict();
export type MagpieCatalogRequest = z.infer<typeof MagpieCatalogRequest>;
export const MagpieCatalog = z
  .array(
    z.object({
      id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9/_.:@+~-]{0,254}$/),
      efforts: z.array(z.string().max(64)).max(32),
    }),
  )
  .max(512);
export type MagpieCatalog = z.infer<typeof MagpieCatalog>;

export const MagpieRoutes = {
  models: "/api/magpie/models",
  web: "/api/magpie/web",
  request: "/api/magpie/web/request",
  status: "/api/magpie/status",
  handoff: "/api/magpie/handoff",
} as const;
