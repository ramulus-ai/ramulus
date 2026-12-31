import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { CompanionRoutes, HostRoute } from "@ramulus/core";
import {
  egressMode,
  importRelayKey,
  isRelayToken,
  RELAY_INFO_PATH,
  type RelayHostConnector,
  relayHttpOrigin,
  relayPublicKey,
  signNoiseIkAdvertisement,
  startRelayHost,
} from "@ramulus/relay-transport";
import type { DaemonMediaRelayStatusNotify } from "../computer/ipc-client.ts";
import type { HostInstance } from "../host.ts";
import { createDirectSessions, type RelayPeer } from "./direct.ts";
import { configuredPeerUdpEndpoint } from "./peer-udp.ts";
import { loadOrCreateRelayKey } from "./relay-key.ts";
import { RelayRegions } from "./relay-regions.ts";

export function isRustRelayMuxEnabled(host: HostInstance, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.RAMULUS_RUST_RELAY_MUX !== "1") return false;
  const ipc = host.computer?.ipc;
  if (!ipc || !ipc.isConnected()) return false;
  const media = ipc.helloInfo()?.capabilities?.media;
  return Boolean(
    media?.relayMux &&
      media.relayMuxBridgeAuth &&
      media.relayMuxProbe &&
      typeof ipc.mediaRelayConfigure === "function" &&
      typeof ipc.mediaRelayProbe === "function",
  );
}

const internalRelayWebhookRequests = new WeakSet<Request>();

/** Marks an internal Hono `Request` originating from RelayWebhookBridge so `/api/hooks/public/:publicHookId` accepts it. */
export function markInternalRelayWebhookRequest(req: Request): Request {
  internalRelayWebhookRequests.add(req);
  return req;
}

export function isInternalRelayWebhookRequest(req: Request): boolean {
  return internalRelayWebhookRequests.has(req);
}

export function configuredDirectRoutes(env: NodeJS.ProcessEnv): HostRoute[] {
  const entries = [
    { envName: "RAMULUS_LAN_ORIGIN", kind: "lan" as const, origin: env.RAMULUS_LAN_ORIGIN?.trim() },
    { envName: "RAMULUS_TAILSCALE_ORIGIN", kind: "tailscale" as const, origin: env.RAMULUS_TAILSCALE_ORIGIN?.trim() },
  ];
  const out: HostRoute[] = [];
  for (const entry of entries) {
    if (!entry.origin) continue;
    const parsed = HostRoute.safeParse({ kind: entry.kind, origin: entry.origin });
    if (parsed.success) {
      out.push(parsed.data);
    } else {
      console.warn(
        `[host] Ignoring invalid ${entry.envName} (${entry.origin}): ${parsed.error.issues[0]?.message ?? "invalid route"}`,
      );
    }
  }
  return out;
}

async function probeRelayWebAppUrl(relayUrl: string, signal: AbortSignal): Promise<string | null> {
  let infoUrl: URL;
  try {
    infoUrl = new URL(RELAY_INFO_PATH, relayHttpOrigin(relayUrl));
  } catch {
    return null;
  }
  try {
    const res = await fetch(infoUrl, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { webAppAvailable?: unknown; webAppUrl?: unknown } | null;
    if (typeof data?.webAppUrl === "string" && /^https?:\/\//i.test(data.webAppUrl.trim())) {
      return data.webAppUrl.trim();
    }
    if (data?.webAppAvailable === true) {
      return new URL("/invite", relayHttpOrigin(relayUrl)).toString();
    }
    return null;
  } catch {
    return null;
  }
}

export async function startConfiguredRelay(
  host: HostInstance,
  env: NodeJS.ProcessEnv = process.env,
  fetch: (request: Request, peer?: RelayPeer) => Response | Promise<Response>,
): Promise<
  | (RelayHostConnector & {
      route: Extract<HostRoute, { kind: "relay" }>;
      /** One-way for this runtime. Index 0 owns primary-only capabilities. */
      withdrawSecondary?(index: number): Promise<boolean>;
      regionEgressStats?(): Array<ReturnType<NonNullable<RelayHostConnector["egressStats"]>>>;
    })
  | null
> {
  const envUrl = env.RAMULUS_RELAY_URL?.trim();
  const additionalRelayUrls = [
    ...new Set(
      (env.RAMULUS_RELAY_ADDITIONAL_URLS ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
  const envRegistration = env.RAMULUS_RELAY_REGISTRATION_TOKEN?.trim();
  const envAccess = env.RAMULUS_RELAY_ACCESS_TOKEN?.trim();

  let relayUrl: string | undefined;
  let registrationToken: string | undefined;
  let accessToken: string | undefined;

  if (envUrl || envRegistration || envAccess) {
    relayUrl = envUrl;
    registrationToken = envRegistration;
    accessToken = envAccess;
  } else {
    const persisted = host.remoteAccess?.getRelayRuntimeConfig();
    if (!persisted) return null;
    relayUrl = persisted.relayUrl;
    registrationToken = persisted.registrationToken;
    accessToken = persisted.accessToken;
  }

  if (
    !relayUrl ||
    !registrationToken ||
    !accessToken ||
    registrationToken === accessToken ||
    !isRelayToken(registrationToken) ||
    !isRelayToken(accessToken)
  ) {
    throw new Error("Relay requires a valid WSS/loopback-WS URL and distinct 32–128 char URL-safe tokens");
  }
  const privateKey = await loadOrCreateRelayKey(host.config.dataDir);
  const noiseIk = await signNoiseIkAdvertisement(importRelayKey(privateKey), host.hostId);
  const route = HostRoute.parse({
    kind: "relay",
    origin: relayUrl,
    hostPublicKey: relayPublicKey(privateKey),
    accessToken,
  });
  if (route.kind !== "relay") throw new Error("Expected a Relay route");
  const peerRelayUdpEndpoint = configuredPeerUdpEndpoint(env.RAMULUS_RELAY_PEER_UDP_ENDPOINT);
  const additionalRoutes = additionalRelayUrls.map((origin) => {
    const extra = HostRoute.parse({
      kind: "relay",
      origin,
      hostPublicKey: route.hostPublicKey,
      accessToken,
    });
    if (extra.kind !== "relay") throw new Error("Expected a Relay route");
    return extra;
  });
  const origins = new Set<string>();
  const relayRoutes = [route, ...additionalRoutes].filter((candidate) => {
    const origin = relayHttpOrigin(candidate.origin).origin;
    if (origins.has(origin)) return false;
    origins.add(origin);
    return true;
  });
  const regions = new RelayRegions(relayRoutes.length);
  let disposed = false;
  const infoAbort = new AbortController();
  const retire = () => {
    disposed = true;
    regions.close();
    infoAbort.abort();
    host.remoteAccess?.setRelayStatus({
      state: "off",
      connected: false,
      error: null,
      hostPublicKey: null,
      regions: [],
    });
    host.setRelayRoute(null);
  };
  const explicitApp = env.RAMULUS_RELAY_WEB_APP_URL?.trim() || null;
  let probeEpoch = -1;
  let discovered: string | null = null;
  const publish = (notify = true) => {
    const current = regions.current;
    const { epoch, value: primary } = regions.primary;
    if (epoch !== probeEpoch || !primary.connected) discovered = null;
    const webAppUrl = explicitApp || primary.webAppUrl || discovered;
    host.remoteAccess?.setRelayStatus({
      state: current.state === "closed" ? "error" : current.state,
      connected: current.connected,
      error: current.error,
      hostPublicKey: route.hostPublicKey,
      webAppUrl,
      edgeRegion: current.edgeRegion ?? null,
      edgeRttMs: current.edgeRttMs ?? null,
      tier: current.tier ?? null,
      quotaState: current.quotaState ?? null,
      quotaResetAt: current.quotaResetAt ?? null,
      regions: regions.diagnostics,
    });
    if (notify && regions.routesChanged()) host.cloudAccount?.notifyRoutesChanged();
    if (primary.connected && !webAppUrl && epoch !== probeEpoch) {
      probeEpoch = epoch;
      void probeRelayWebAppUrl(route.origin, infoAbort.signal).then((url) => {
        if (disposed || !url || regions.primary.epoch !== epoch || !regions.primary.value.connected) return;
        discovered = url;
        publish();
      });
    }
  };
  publish(false);
  const listHooks = () => host.companion.listPublicHooks?.() ?? [];
  const useRust =
    isRustRelayMuxEnabled(host, env) &&
    host.config.port > 0 &&
    relayRoutes.length === 1 &&
    !peerRelayUdpEndpoint &&
    env.RAMULUS_RELAY_PEER_WEBRTC !== "1" &&
    !listHooks().length &&
    egressMode(env.RAMULUS_RELAY_EGRESS) === "off";
  const direct = createDirectSessions(
    host,
    privateKey,
    fetch,
    // The native registration currently terminates Noise XX only.
    useRust ? undefined : noiseIk,
    peerRelayUdpEndpoint,
    env.RAMULUS_RELAY_PEER_WEBRTC === "1",
  );
  // Keep unsupported regional, hook and peer services on the Node path.
  if (useRust) {
    const bridgeToken = randomBytes(32).toString("base64url");
    const bridgeSecret = Buffer.from(bridgeToken);
    const ipc = host.computer.ipc;
    let bridgeEnabled = false;
    const relayBridge = createServer((req: IncomingMessage, res: ServerResponse) => {
      const token = req.headers["x-ramulus-relay-bridge"];
      const provided = typeof token === "string" ? Buffer.from(token) : null;
      if (
        disposed ||
        !bridgeEnabled ||
        !ipc.isConnected() ||
        !provided ||
        provided.length !== bridgeSecret.length ||
        !timingSafeEqual(provided, bridgeSecret)
      ) {
        res.writeHead(403).end();
        return;
      }
      const method = req.method ?? "GET";
      const url = `http://127.0.0.1${req.url ?? "/"}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (
          lower === "x-ramulus-relay-peer-key" ||
          lower === "x-ramulus-relay-bridge" ||
          lower === "cookie" ||
          lower === "forwarded" ||
          lower.startsWith("x-forwarded-")
        )
          continue;
        headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      const peerKey =
        typeof req.headers["x-ramulus-relay-peer-key"] === "string"
          ? req.headers["x-ramulus-relay-peer-key"].trim()
          : "";
      if (!peerKey || peerKey.includes(",") || !req.url?.startsWith("/") || req.url.startsWith("//")) {
        res.writeHead(400).end();
        return;
      }
      const ac = new AbortController();
      // Request completion is not cancellation. Keep the response scope
      // alive for streaming and interrupt reads and drain waits on disconnect.
      res.once("close", () => ac.abort());
      req.once("aborted", () => ac.abort());
      const hasBody = method !== "GET" && method !== "HEAD";
      void Promise.resolve()
        .then(() => {
          const webReq = new Request(url, {
            method,
            headers,
            signal: ac.signal,
            ...(hasBody ? ({ body: Readable.toWeb(req), duplex: "half" } as RequestInit) : {}),
          });
          return direct.fetch(regions.bind(webReq, 0), peerKey);
        })
        .then(async (webRes) => {
          const outHeaders: Record<string, string> = {};
          webRes.headers.forEach((v, k) => {
            outHeaders[k] = v;
          });
          res.writeHead(webRes.status, webRes.statusText, outHeaders);
          if (!webRes.body) {
            res.end();
            return;
          }
          const reader = webRes.body.getReader();
          const stop = () => void reader.cancel().catch(() => {});
          ac.signal.addEventListener("abort", stop, { once: true });
          if (ac.signal.aborted) stop();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!res.write(value)) {
                await once(res, "drain", { signal: ac.signal });
              }
            }
          } finally {
            ac.signal.removeEventListener("abort", stop);
            reader.releaseLock();
            if (!res.destroyed) res.end();
          }
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502).end();
          else res.destroy();
        });
    });
    relayBridge.listen(0, "127.0.0.1");
    await once(relayBridge, "listening");
    const bridgeAddr = relayBridge.address();
    const bridgePort = typeof bridgeAddr === "object" && bridgeAddr ? bridgeAddr.port : host.config.port;
    const localHttpOrigin = `http://127.0.0.1:${bridgePort}`;
    const applyRustStatus = (snapshot: DaemonMediaRelayStatusNotify) => {
      if (disposed || !bridgeEnabled || !ipc.isConnected()) return;
      const state = snapshot.connected
        ? "connected"
        : snapshot.error || snapshot.state === "closed"
          ? "error"
          : "connecting";
      if (regions.update(0, { ...snapshot, state })) publish();
    };
    ipc.on("media.relay.status", applyRustStatus);
    const configurePayload = (hooks = listHooks()) => ({
      enabled: true,
      relayUrl,
      hostId: host.hostId,
      registrationToken,
      privateKey,
      localHttpOrigin,
      bridgeToken,
      entitlementsJwt: host.cloudAccount?.getEntitlementsJwt() ?? null,
      publicHooks: hooks.map((h) => ({ publicHookId: h.publicHookId, offlinePolicy: h.offlinePolicy })),
    });
    try {
      const initialStatus = await ipc.mediaRelayConfigure(
        configurePayload(),
        AbortSignal.any([infoAbort.signal, AbortSignal.timeout(5_000)]),
      );
      bridgeEnabled = ipc.isConnected();
      applyRustStatus(initialStatus);
    } catch (error) {
      // Once an RPC is in flight, losing its response cannot establish
      // whether the daemon started a registration. Keep the bridge shut
      // until this connector has reconfigured that same IPC endpoint.
      if (ipc.isConnected()) {
        disposed = true;
        infoAbort.abort();
        ipc.off("media.relay.status", applyRustStatus);
        relayBridge.closeAllConnections();
        relayBridge.close();
        await direct.close();
        throw error;
      }
    }

    // A lost IPC transport leaves the daemon's registration outcome
    // uncertain. Reconfigure once the same daemon boundary is available.
    let ipcEpoch = 0;
    const disconnected = () => {
      ipcEpoch++;
      bridgeEnabled = false;
      relayBridge.closeAllConnections();
      if (regions.update(0, { state: "error", connected: false, error: "Relay IPC unavailable" })) publish();
    };
    const reconnected = () => {
      const epoch = ++ipcEpoch;
      if (disposed || !isRustRelayMuxEnabled(host, env)) return;
      void ipc
        .mediaRelayConfigure(configurePayload(), AbortSignal.timeout(5000))
        .then((snapshot) => {
          if (disposed || epoch !== ipcEpoch || !isRustRelayMuxEnabled(host, env)) return;
          bridgeEnabled = true;
          applyRustStatus(snapshot);
        })
        .catch(() => {
          if (!disposed && epoch === ipcEpoch) disconnected();
        });
    };
    ipc.on("disconnected", disconnected);
    ipc.on("connected", reconnected);
    if (!bridgeEnabled) disconnected();
    const unsub = host.repo.subscribe((ev) => {
      if (
        ev.type === "companion.trigger.upserted" ||
        ev.type === "companion.removed" ||
        ev.type === "companion.defaults.updated"
      ) {
        if (!bridgeEnabled || disposed) return;
        void ipc.mediaRelayConfigure(configurePayload(listHooks()), AbortSignal.timeout(3_000)).catch(() => {});
      }
    });

    const rustConnector = {
      get connected() {
        return regions.current.connected;
      },
      get state() {
        return regions.current.state;
      },
      get lastError() {
        return regions.current.error;
      },
      route,
      syncPublicHooks(hooks: ReturnType<typeof listHooks>) {
        if (!bridgeEnabled || disposed) return;
        void ipc.mediaRelayConfigure(configurePayload(hooks), AbortSignal.timeout(3_000)).catch(() => {});
      },
      async probeNow(timeoutMs = 3_000) {
        if (disposed || !bridgeEnabled || !ipc.isConnected()) return false;
        const epoch = ipcEpoch;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
        const deadline = Math.max(1, Math.min(8000, Math.floor(timeoutMs)));
        const result = await ipc.mediaRelayProbe(deadline, AbortSignal.timeout(deadline)).catch(() => null);
        return !disposed && epoch === ipcEpoch && bridgeEnabled && result?.acknowledged === true;
      },
      async close() {
        if (disposed) return;
        retire();
        unsub();
        relayBridge.closeAllConnections();
        ipc.off("media.relay.status", applyRustStatus);
        ipc.off("connected", reconnected);
        ipc.off("disconnected", disconnected);
        await Promise.all([
          ipc
            .mediaRelayConfigure(
              {
                enabled: false,
                relayUrl,
                hostId: host.hostId,
                registrationToken,
                privateKey,
                localHttpOrigin,
              },
              AbortSignal.timeout(2_000),
            )
            .catch(() => {}),
          direct.close(),
          new Promise<void>((resolve) => relayBridge.close(() => resolve())),
        ]);
      },
    };
    if (host.setRelayRoutes) host.setRelayRoutes(relayRoutes);
    else host.setRelayRoute(route);
    return rustConnector;
  }

  const policy = egressMode(env.RAMULUS_RELAY_EGRESS);
  const connector = startRelayHost({
    egressMode: policy,
    relayUrl,
    hostId: host.hostId,
    registrationToken,
    privateKey,
    fetch: (request, peerKey, udpKey, registerIce) =>
      direct.fetch(regions.bind(request, 0), peerKey, udpKey, registerIce),
    allowSmallUploadCredits: () => regions.allowsFrequentCredits(0),
    publicHooks: listHooks(),
    getEntitlementsJwt: () => host.cloudAccount?.getEntitlementsJwt() ?? null,
    onStateChange: (snapshot) => {
      if (regions.update(0, snapshot)) publish();
    },
    onPublicWebhook: async (payload) => {
      const bodyBytes = payload.bodyBase64 ? Buffer.from(payload.bodyBase64, "base64") : new Uint8Array(0);
      const headers = new Headers();
      for (const [k, v] of Object.entries(payload.headers)) {
        headers.set(k, v);
      }
      headers.set("x-ramulus-relay-delivery-id", payload.deliveryId);
      headers.set("x-ramulus-relay-received-at", String(payload.receivedAt));
      headers.set("x-ramulus-relay-delayed", payload.delayedDelivery ? "1" : "0");
      const url = `http://127.0.0.1${CompanionRoutes.companionPublicWebhookIngress(payload.publicHookId)}`;
      const req = markInternalRelayWebhookRequest(
        new Request(url, {
          method: payload.method || "POST",
          headers,
          body: bodyBytes,
        }),
      );
      const res = await fetch(req);
      const ct = res.headers.get("content-type") ?? "";
      let body: unknown;
      if (ct.includes("application/json")) {
        body = await res.json().catch(() => null);
      } else {
        const text = await res.text().catch(() => "");
        body = text ? { text } : undefined;
      }
      return { status: res.status, ...(body !== undefined ? { body } : {}) };
    },
  });
  const parked = new Set<number>();
  const secondaryConnectors = relayRoutes.slice(1).map((secondaryRoute, offset) =>
    startRelayHost({
      relayUrl: secondaryRoute.origin,
      secondary: true,
      egressMode: policy,
      hostId: host.hostId,
      registrationToken,
      privateKey,
      // UDP, browser ICE and webhooks belong to the primary registration.
      fetch: (request, peerKey) => direct.fetch(regions.bind(request, offset + 1), peerKey),
      allowSmallUploadCredits: () => regions.allowsFrequentCredits(offset + 1),
      getEntitlementsJwt: () => host.cloudAccount?.getEntitlementsJwt() ?? null,
      onStateChange: (snapshot) => {
        const index = offset + 1;
        if (!regions.update(index, snapshot)) return;
        if (snapshot.superseded) {
          parked.add(index);
          host.setRelayRoutes?.(relayRoutes.filter((_, i) => !parked.has(i)));
        }
        publish();
      },
    }),
  );
  const allConnectors = [connector, ...secondaryConnectors];
  for (const [index, candidate] of allConnectors.entries()) {
    regions.update(index, { connected: candidate.connected, state: candidate.state, error: candidate.lastError }, true);
  }
  publish();
  connector.syncPublicHooks(listHooks());
  const unsub = host.repo.subscribe((ev) => {
    if (
      ev.type === "companion.trigger.upserted" ||
      ev.type === "companion.removed" ||
      ev.type === "companion.defaults.updated"
    ) {
      connector.syncPublicHooks(listHooks());
    }
  });
  const origClose = connector.close.bind(connector);
  const wrappedConnector = {
    withdrawEgress(stage: "pacing" | "all") {
      for (const candidate of allConnectors) candidate.withdrawEgress?.(stage);
    },
    egressStats: () => connector.egressStats?.() ?? null,
    regionEgressStats: () =>
      allConnectors.map((candidate, index) =>
        disposed || parked.has(index) ? null : (candidate.egressStats?.() ?? null),
      ),
    async withdrawSecondary(index: number) {
      if (disposed || !Number.isInteger(index) || index < 1 || parked.has(index)) return false;
      const candidate = allConnectors[index];
      if (!candidate || !regions.update(index, { state: "closed", connected: false, error: null })) return false;
      parked.add(index);
      // Retire policy and route advertisements before cancelling the
      // socket. Its final callbacks must not bring the region back.
      publish(false);
      regions.routesChanged();
      host.setRelayRoutes?.(relayRoutes.filter((_, i) => !parked.has(i)));
      await candidate.close();
      return true;
    },
    get connected() {
      return regions.current.connected;
    },
    get state() {
      return regions.current.state;
    },
    get lastError() {
      return regions.current.error;
    },
    route,
    syncPublicHooks(hooks: Parameters<typeof connector.syncPublicHooks>[0]) {
      connector.syncPublicHooks(hooks);
    },
    async probeNow(timeoutMs = 3_000) {
      if (disposed) return false;
      // Wake every registration. The first confirmed response suffices
      // even when another region is still waiting for its deadline.
      const probes = allConnectors.map(async (candidate, index) => {
        if (parked.has(index) || !(await candidate.probeNow(timeoutMs)) || parked.has(index))
          throw new Error("Relay probe unavailable");
      });
      return Promise.any(probes).then(
        () => !disposed && regions.current.connected,
        () => false,
      );
    },
    async close() {
      if (disposed) return;
      retire();
      unsub();
      await Promise.all([origClose(), ...secondaryConnectors.map((candidate) => candidate.close()), direct.close()]);
    },
  };
  if (host.setRelayRoutes) host.setRelayRoutes(relayRoutes.filter((_, i) => !parked.has(i)));
  else host.setRelayRoute(route);
  return wrappedConnector;
}
