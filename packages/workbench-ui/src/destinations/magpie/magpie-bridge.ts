import { type HostClient, HostRequestError } from "@ramulus/client";
import {
  type HostCredential,
  isLoopbackHostname,
  type MagpieObservation,
  magpieOrigin,
  remoteMagpieBaseUrl,
} from "@ramulus/core";

export async function readMagpieOverview(client: HostClient, signal: AbortSignal): Promise<MagpieObservation> {
  if (client.magpie) {
    try {
      return await client.magpie.status(signal);
    } catch (error) {
      if (!(error instanceof HostRequestError && (error.status === 404 || error.status === 405))) throw error;
    }
  }
  // An older Host can discover a local gateway, but cannot tell a missing installation from a stopped one.
  const status = await client.vault?.status(signal);
  const service = status?.localServices.find((item) => item.kind === "magpie");
  const origin = service && magpieOrigin(service.baseUrl);
  const endpoint = origin && isLoopbackHostname(new URL(origin).hostname) ? origin : null;
  return {
    state: endpoint ? (service?.healthy ? "healthy" : "unreachable") : "unknown",
    endpoint,
    version: null,
    sync: { state: "unknown", provider: null },
    canOpen: false,
  };
}

export function remoteGateways(credentials: readonly HostCredential[]) {
  return credentials.flatMap(({ id, provider, kind, label, baseUrl, verifyStatus }) => {
    if (provider !== "magpie" || kind !== "custom_gateway" || !baseUrl) return [];
    const origin = magpieOrigin(baseUrl);
    return origin && remoteMagpieBaseUrl(origin) ? [{ id, label, origin, verifyStatus }] : [];
  });
}
