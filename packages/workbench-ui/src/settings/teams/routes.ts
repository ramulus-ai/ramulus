import {
  type CloudHostDirectoryEntry,
  isLoopbackHostname,
  parseCloudHostRoutes,
  TeamHostIdentity,
  TeamOrigin,
  TeamRoute,
  type TeamSharingStatus,
} from "@ramulus/core";

// Cloud discovery supplies identity, never a personal credential, device grant or display alias.
export function machineIdentity(entry: CloudHostDirectoryEntry) {
  const parsed = TeamHostIdentity.safeParse({
    hostId: entry.hostId,
    publicKey: entry.hostPublicKey,
    dataEpoch: entry.dataEpoch,
    name: Array.from(entry.name.trim()).slice(0, 100).join(""),
  });
  return parsed.success ? parsed.data : undefined;
}
export function matchesMachine(a: TeamHostIdentity, b: TeamHostIdentity) {
  return a.hostId === b.hostId && a.dataEpoch === b.dataEpoch && a.publicKey === b.publicKey;
}

export function originOf(value: string) {
  const input = value.trim().replace(/\/$/, "");
  return TeamOrigin.safeParse(input).success ? input : "";
}

export function directRoutes(routes: readonly unknown[]) {
  const found = new Map<string, TeamRoute>();
  for (const raw of routes) {
    const parsed = TeamRoute.safeParse(raw);
    if (!parsed.success) continue;
    const route = parsed.data;
    if (!isLoopbackHostname(new URL(route.origin).hostname) && !found.has(route.origin)) found.set(route.origin, route);
  }
  return [...found.values()].slice(0, 16);
}
export function machineRoutes(status: TeamSharingStatus, baseUrl?: string, entry?: CloudHostDirectoryEntry) {
  const cloud = entry && machineIdentity(entry);
  // A current Host's own route inventory wins over any older account heartbeat.
  const paths =
    status.routes ?? (cloud && entry && matchesMachine(status.host, cloud) ? parseCloudHostRoutes(entry.routes) : []);
  return directRoutes([...paths, { kind: "lan", origin: originOf(baseUrl ?? "") }]);
}
