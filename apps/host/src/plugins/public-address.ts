import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { reject } from "../application/plugins/context.ts";
import { isPrivateOrReservedIp } from "../workspace/site-icon.ts";

const privateHostSuffix = /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/i;
export function publicHost(hostname: string) {
  return !privateHostSuffix.test(hostname.replace(/\.$/, "")) && (!isIP(hostname) || !isPrivateOrReservedIp(hostname));
}

export type ResolveHost = (hostname: string) => Promise<readonly string[]>;
const resolveAll: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true })).map((entry) => entry.address);

// Resolve once per consented operation. Check every answer, then connect to
// the returned literal with the original authority for HTTP and TLS.
export async function publicAddress(hostname: string, signal: AbortSignal, resolveHost: ResolveHost = resolveAll) {
  signal.throwIfAborted();
  if (!publicHost(hostname)) reject("permission_denied");
  if (isIP(hostname)) return hostname;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, stop) => {
    abort = () => stop(signal.reason);
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    const addresses = await Promise.race([resolveHost(hostname).catch(() => [] as readonly string[]), cancelled]);
    if (!addresses[0] || addresses.some((address) => !isIP(address) || isPrivateOrReservedIp(address)))
      reject("permission_denied");
    return addresses[0];
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
