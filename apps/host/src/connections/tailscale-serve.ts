import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isLoopbackHostname, isTailscaleIpv4Hostname, type TailscaleDiscovery } from "@ramulus/core";
import { z } from "zod";

const execFileAsync = promisify(execFile);
export type ExecCommandFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface DetectTailscaleOptions {
  exec?: ExecCommandFn;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  hostPort?: number;
}

const portKey = z
  .string()
  .regex(/^[1-9]\d{0,4}$/)
  .refine((v) => Number(v) <= 65535);
const siteKey = z.string().refine((v) => {
  const url = URL.parse(`https://${v}`);
  return !!url && v.toLowerCase() === `${url.hostname}:${url.port || "443"}`;
});
const TailscaleServeConfig = z.strictObject({
  TCP: z.record(portKey, z.looseObject({ HTTPS: z.boolean().optional() })).optional(),
  AllowFunnel: z.record(siteKey, z.boolean()).optional(),
  Web: z
    .record(
      siteKey,
      z.looseObject({
        Handlers: z.record(z.string(), z.looseObject({ Proxy: z.string().optional() })).optional(),
      }),
    )
    .optional(),
});

const snapshotSchema = TailscaleServeConfig.extend({
  Foreground: z.record(z.string(), TailscaleServeConfig).optional(),
});
type Snapshot = z.infer<typeof snapshotSchema>;
export const managedServeSchema = z.object({
  origin: z.string(),
  hostId: z.string(),
  nodeId: z.string().min(1),
  targetPort: z.number().int().min(1).max(65535),
  verifiedAt: z.number().finite(),
});
export type ManagedServe = z.infer<typeof managedServeSchema>;
export type TailscaleProbe = TailscaleDiscovery & {
  inventory?: { snapshot: Snapshot; used: Set<number>; nodeId: string | null; selfIp: string | null };
};
function collectUsedServePorts(snapshot: Snapshot): Set<number> {
  const used = new Set<number>();
  for (const config of [snapshot, ...Object.values(snapshot.Foreground ?? {})]) {
    for (const rawPort of Object.keys(config.TCP ?? {})) {
      const parsed = Number.parseInt(rawPort, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) used.add(parsed);
    }
    for (const address of [...Object.keys(config.Web ?? {}), ...Object.keys(config.AllowFunnel ?? {})]) {
      const origin = URL.parse(`https://${address}`);
      if (!origin) continue;
      const parsed = Number.parseInt(origin.port || "443", 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) used.add(parsed);
    }
  }
  return used;
}

function chooseAvailableServePort(usedPorts: ReadonlySet<number>): number | null {
  for (let port = 8443; port <= 8599; port += 1) {
    if (!usedPorts.has(port)) return port;
  }
  return null;
}

function privateSite(snapshot: Snapshot, address: string): boolean {
  const port = address.slice(address.lastIndexOf(":") + 1);
  const configs = [snapshot, ...Object.values(snapshot.Foreground ?? {})];
  // A foreground rule can shadow a saved rule. Funnel makes the site public.
  return (
    !configs.some((cfg) => cfg.AllowFunnel?.[address]) &&
    configs.filter((cfg) => cfg.TCP?.[port] || cfg.Web?.[address]).length === 1
  );
}

function findTailscaleOrigin(snapshot: Snapshot, dnsName: string, hostPort: number): string | null {
  for (const config of [snapshot, ...Object.values(snapshot.Foreground ?? {})]) {
    const origin = findServedHostOrigin(snapshot, config, dnsName, hostPort);
    if (origin) return origin;
  }
  return null;
}

function findServedHostOrigin(
  snapshot: Snapshot,
  serve: z.infer<typeof TailscaleServeConfig>,
  dnsName: string,
  hostPort: number,
): string | null {
  const origins: URL[] = [];
  for (const [address, config] of Object.entries(serve.Web ?? {})) {
    const origin = URL.parse(`https://${address}`);
    const proxy = URL.parse(config.Handlers?.["/"]?.Proxy ?? "");
    if (
      origin?.hostname !== dnsName ||
      origin.pathname !== "/" ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      !serve.TCP?.[origin.port || "443"]?.HTTPS ||
      !privateSite(snapshot, address) ||
      proxy?.protocol !== "http:" ||
      !isLoopbackHostname(proxy.hostname) ||
      Number(proxy.port || "80") !== hostPort ||
      proxy.pathname !== "/" ||
      proxy.search ||
      proxy.hash ||
      proxy.username ||
      proxy.password
    )
      continue;
    origins.push(origin);
  }
  origins.sort((a, b) => Number(a.port || "443") - Number(b.port || "443"));
  return origins[0]?.origin ?? null;
}

/** Bounds each CLI call while discovering the Tailscale DNS name and local Serve routes. */
export async function detectTailscaleStatus(options: DetectTailscaleOptions = {}): Promise<TailscaleDiscovery> {
  const { inventory: _inventory, ...status } = await probeTailscale(options);
  return status;
}

export async function probeTailscale(options: DetectTailscaleOptions): Promise<TailscaleProbe> {
  const timeoutMs = Math.max(100, Math.min(5000, options.timeoutMs ?? 3000));
  const exec: ExecCommandFn =
    options.exec ??
    ((file, args, opts) =>
      execFileAsync(file, [...args], {
        timeout: opts.timeout,
        windowsHide: opts.windowsHide,
        ...(opts.env ? { env: opts.env } : {}),
        maxBuffer: 1024 * 1024,
      }));
  const fallback: TailscaleDiscovery = {
    installed: false,
    running: false,
    dnsName: null,
    suggestedOrigin: null,
    httpsServeActive: false,
  };

  let rawStdout: string;
  try {
    const res = await exec("tailscale", ["status", "--json"], {
      timeout: timeoutMs,
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
    });
    rawStdout = res.stdout;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException & { code?: string | number })?.code;
    if (code === "ENOENT") return fallback;
    // Tailscale CLI exists, but daemon may be stopped or logged out.
    const stderr = typeof (err as { stderr?: unknown })?.stderr === "string" ? (err as { stderr: string }).stderr : "";
    const stdout = typeof (err as { stdout?: unknown })?.stdout === "string" ? (err as { stdout: string }).stdout : "";
    if (!stdout.trim()) {
      return {
        ...fallback,
        installed: !/not found|enoent/i.test(stderr),
      };
    }
    rawStdout = stdout;
  }

  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawStdout) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return { ...fallback, installed: true };
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return { ...fallback, installed: true };
  }

  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : "";
  const selfObj =
    parsed.Self && typeof parsed.Self === "object" && !Array.isArray(parsed.Self)
      ? (parsed.Self as Record<string, unknown>)
      : null;
  const rawDns = typeof selfObj?.DNSName === "string" ? selfObj.DNSName.trim().replace(/\.+$/, "") : "";
  const dnsName = rawDns && URL.parse(`https://${rawDns}`)?.hostname === rawDns.toLowerCase() ? rawDns : null;
  const running = backendState === "Running" && selfObj?.Online !== false;
  let suggestedOrigin: string | null = null;
  let inventory: TailscaleProbe["inventory"];
  let recommendedServePort: number | null = null;
  let recommendedServeCommand: string | null = null;
  if (running && dnsName && options.hostPort) {
    try {
      const serveRes = await exec("tailscale", ["serve", "status", "--json"], {
        timeout: timeoutMs,
        windowsHide: true,
        ...(options.env ? { env: options.env } : {}),
      });
      const snapshot = snapshotSchema.parse(JSON.parse(serveRes.stdout));
      const used = collectUsedServePorts(snapshot);
      const ips = selfObj?.TailscaleIPs;
      const selfIp = Array.isArray(ips)
        ? ips.find((v): v is string => typeof v === "string" && isTailscaleIpv4Hostname(v))
        : null;
      inventory = {
        snapshot,
        used,
        nodeId: typeof selfObj?.ID === "string" ? selfObj.ID : null,
        selfIp: selfIp ?? null,
      };
      suggestedOrigin = findTailscaleOrigin(snapshot, dnsName.toLowerCase(), options.hostPort);
      if (!suggestedOrigin) recommendedServePort = chooseAvailableServePort(used);
    } catch {
      // Unreadable configuration is not an empty configuration.
      return {
        installed: true,
        running,
        dnsName,
        suggestedOrigin: null,
        httpsServeActive: false,
        serveIssue: "unknown",
      };
    }
    if (recommendedServePort !== null) {
      recommendedServeCommand = `tailscale serve --bg --https=${recommendedServePort} http://127.0.0.1:${options.hostPort}`;
    }
  }

  return {
    installed: true,
    running,
    dnsName,
    suggestedOrigin,
    httpsServeActive: suggestedOrigin !== null,
    ...(inventory ? { inventory } : {}),
    ...(inventory && !suggestedOrigin && recommendedServePort === null ? { serveIssue: "exhausted" as const } : {}),
    ...(recommendedServePort !== null ? { recommendedServePort } : {}),
    ...(recommendedServeCommand !== null ? { recommendedServeCommand } : {}),
  };
}

/** A private, single-handler mapping created by this Host. Never take over shared paths, Funnel or foreground rules. */
export function canManage(probe: TailscaleProbe, origin: string, port: number): boolean {
  if (!probe.inventory?.nodeId) return false;
  const url = URL.parse(origin);
  if (!url || url.protocol !== "https:" || url.origin !== origin || url.hostname !== probe.dnsName?.toLowerCase())
    return false;
  const key = url.port || "443";
  const address = `${url.hostname}:${key}`;
  const { snapshot } = probe.inventory;
  const tcp = snapshot.TCP?.[key];
  const site = snapshot.Web?.[address];
  const handler = site?.Handlers?.["/"];
  return Boolean(
    tcp?.HTTPS &&
      Object.keys(tcp).length === 1 &&
      privateSite(snapshot, address) &&
      Object.keys(snapshot.Web ?? {}).filter((keyName) => keyName.endsWith(`:${key}`)).length === 1 &&
      site &&
      Object.keys(site).length === 1 &&
      site.Handlers &&
      Object.keys(site.Handlers).length === 1 &&
      handler &&
      Object.keys(handler).length === 1 &&
      handler.Proxy === `http://127.0.0.1:${port}`,
  );
}

export function mapsHost(probe: TailscaleProbe, origin: string, port: number): boolean {
  if (!probe.inventory) return probe.httpsServeActive && probe.suggestedOrigin === origin;
  const url = URL.parse(origin);
  if (!url || url.hostname !== probe.dnsName?.toLowerCase()) return false;
  const address = `${url.hostname}:${url.port || "443"}`;
  const { snapshot } = probe.inventory;
  return [snapshot, ...Object.values(snapshot.Foreground ?? {})].some((config) => {
    const site = config.Web?.[address];
    return (
      site && findServedHostOrigin(snapshot, { ...config, Web: { [address]: site } }, url.hostname, port) === origin
    );
  });
}

export function describeServe(
  probe: TailscaleProbe,
  origin: string | null,
  ownership: ManagedServe | undefined,
  hostId: string,
  port: number,
): TailscaleProbe {
  if (!origin) return probe;
  const url = URL.parse(origin);
  if (!url || (!ownership && url.hostname !== probe.dnsName?.toLowerCase())) return probe;
  if (!probe.inventory) return ownership ? { ...probe, serveIssue: "unknown" } : probe;
  const { nodeId } = probe.inventory;
  const sameOwner = ownership?.hostId === hostId && ownership.origin === origin && ownership.nodeId === nodeId;
  if (mapsHost(probe, origin, port) && (!ownership || sameOwner)) {
    return { ...probe, httpsServeActive: true, suggestedOrigin: origin };
  }
  const unavailable = { ...probe, httpsServeActive: false, suggestedOrigin: null };
  delete unavailable.recommendedServePort;
  delete unavailable.recommendedServeCommand;
  if (sameOwner && ownership.targetPort !== port && canManage(probe, origin, ownership.targetPort)) {
    return { ...unavailable, serveIssue: "repairable", previousHostPort: ownership.targetPort };
  }
  const missing = (!ownership || sameOwner) && !probe.inventory.used.has(Number(url.port || "443"));
  return { ...unavailable, serveIssue: missing ? "missing" : "mismatch" };
}
