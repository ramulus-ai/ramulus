import { cacheScopeKey, type HostClient, type HostStore } from "@ramulus/client";

// Resolve both the live authority and its local storage partition. A browser
// partition can differ from the device grant carried by the transport.
export function accountOwner(host: HostStore, targetClient: HostClient) {
  const root = host.getState();
  const directory = host.directory;
  const source = directory && root.hostSources?.find((row) => directory.clientForHost?.(row.key) === targetClient);
  if (
    directory &&
    (!source?.enabled ||
      !source.reference ||
      source.connection !== "live" ||
      (source.authorization && source.authorization.expiresAt <= Date.now()) ||
      ((!source.local || source.capabilities) && !source.capabilities?.includes("admin")))
  )
    return null;
  const state = source ? directory?.hostState?.(source.key) : root;
  if (!state?.host || state.connection !== "live" || (!directory && host.client !== targetClient)) return null;
  const scope = !directory && host.scopeForResource?.();
  const authority = JSON.stringify([
    state.host.id,
    state.host.dataEpoch,
    source?.reference ?? (scope ? cacheScopeKey(scope) : null),
  ]);
  return { authority, state, source };
}

export function reviewStorage(host: HostStore, owner: NonNullable<ReturnType<typeof accountOwner>>) {
  if (!host.cache) return;
  const { source, state } = owner;
  // Directory resources carry the owning authorization, even on a Host with no workspaces.
  const resource = source && host.directory?.executors(source.key)[0]?.id;
  if (source && !resource) return;
  const scope = host.scopeForResource?.(resource);
  if (
    !scope?.dataEpoch ||
    scope.hostId !== state.host?.id ||
    scope.dataEpoch !== state.host?.dataEpoch ||
    (source && !source.local && !scope.grantId)
  )
    return;
  return { cache: host.cache, scope };
}
