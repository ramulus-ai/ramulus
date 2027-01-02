// Shared reactive Ramulus Cloud Account & Layer 1 Host Directory store for the Workbench.
// Strictly optional & Local-first: zero outbound network traffic when signed out and unbound.
import {
  type CloudClient,
  cloudLoginKey,
  createCloudClient,
  type HostClient,
  type HostStore,
  loadLocalSyncState,
  loadStoredCloudSession,
  loadStoredSyncKey,
  normalizeCloudOrigin,
  type StoredCloudSession,
  saveStoredCloudSession,
  saveStoredSyncKey,
  withCloudStorageWrite,
} from "@ramulus/client";
import {
  type CloudBillingStatus,
  type CloudBindingGuard,
  type CloudBindingStatus,
  type CloudHostDirectoryEntry,
  type CloudSessionTokens,
  type CloudUser,
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  RAMULUS_URLS,
} from "@ramulus/core";
import { useEffect, useSyncExternalStore } from "react";
import { cloudDistribution, isCurrentCloudLogin } from "./cloud-scope.ts";

export type CloudSyncOverviewState = "signed_out" | "not_configured" | "locked" | "unlocked" | "error";

export interface CloudAccountSnapshot {
  session: StoredCloudSession | null;
  hostStatus: CloudBindingStatus | null;
  hosts: readonly CloudHostDirectoryEntry[];
  /** Only an account-authenticated directory may populate a team's own-Host picker. */
  hostsAccountId?: string | null;
  loadingHosts: boolean;
  lastHostsError: string | null;
  vaultConfigured: boolean | null;
  syncState: CloudSyncOverviewState;
  syncLastAt: number | null;
  syncMode: "paused" | "pull" | "twoWay" | null;
  syncError: string | null;
  pendingAuthError: string | null;
  pendingAuthLinked: string | null;
}

const DIRECTORY_REFRESH_PERIOD_MS = 10 * 60_000;
const DIRECTORY_VISIBILITY_MIN_GAP_MS = 60_000;

function readSessionStorageOnce(key: string, remove = false): string | null {
  try {
    const val = globalThis.sessionStorage?.getItem(key) ?? null;
    if (val && remove) globalThis.sessionStorage?.removeItem(key);
    return val;
  } catch {
    return null;
  }
}

// Each Workbench window runs a single distribution. Scope its reactive summary
// to the same local consent and cursors as the sync worker.
let accountDistribution = cloudDistribution();

function computeSyncDerived(
  session: StoredCloudSession | null,
  vaultConfigured: boolean | null,
  syncError: string | null,
): Pick<CloudAccountSnapshot, "syncState" | "syncLastAt" | "syncMode"> {
  if (!session) {
    return { syncState: "signed_out", syncLastAt: null, syncMode: null };
  }
  const accountId = session.user.id;
  const stateOptions = {
    distribution: accountDistribution,
    controlPlaneUrl: session.controlPlaneUrl,
  };
  const keyRec = loadStoredSyncKey(accountId, stateOptions);
  const localState = loadLocalSyncState(accountId, stateOptions);
  const syncLastAt = localState.lastSyncedAt ?? null;
  const syncMode =
    accountDistribution !== "nightly"
      ? null
      : !localState.syncEnabled
        ? "paused"
        : localState.pushEnabled
          ? "twoWay"
          : "pull";
  if (syncError) {
    return { syncState: "error", syncLastAt, syncMode };
  }
  if (keyRec) {
    return { syncState: "unlocked", syncLastAt, syncMode };
  }
  if (vaultConfigured === true) {
    return { syncState: "locked", syncLastAt, syncMode };
  }
  return { syncState: "not_configured", syncLastAt, syncMode };
}

export function unlockedCloudSyncLabel(snapshot: Pick<CloudAccountSnapshot, "syncMode">) {
  switch (snapshot.syncMode) {
    case "paused":
      return "cloudSync.nightlyStatusStopped";
    case "pull":
      return "cloudSync.nightlyStatusPullOnly";
    case "twoWay":
      return "cloudSync.nightlyStatusTwoWay";
    default:
      return "cloudSync.unlockedBadge";
  }
}

function createInitialSnapshot(): CloudAccountSnapshot {
  const session = loadStoredCloudSession();
  const sync = computeSyncDerived(session, null, null);
  return {
    session,
    hostStatus: null,
    hosts: [],
    loadingHosts: false,
    lastHostsError: null,
    vaultConfigured: null,
    ...sync,
    syncError: null,
    pendingAuthError: readSessionStorageOnce("ramulus.cloud.authError", false),
    pendingAuthLinked: readSessionStorageOnce("ramulus.cloud.authLinked", false),
  };
}

let snapshot: CloudAccountSnapshot = createInitialSnapshot();
const listeners = new Set<() => void>();
let localSessionHost: HostClient | undefined;
const hostBinds = new Map<string, Promise<CloudBindingStatus | null>>();
let directoryRefreshInFlight: { key: string; promise: Promise<CloudHostDirectoryEntry[]> } | null = null;
let statusRead = 0;
let lastDirectoryRefreshAt = 0;
// Keep a browser logout from immediately rehydrating its directory through
// an old Host snapshot while revocation is pending (or failed offline).
let withdrawnDirectoryRevision: string | undefined;

function emitChange(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Isolate listener errors
    }
  }
}

function setSnapshot(updater: (prev: CloudAccountSnapshot) => CloudAccountSnapshot): void {
  const next = updater(snapshot);
  if (next === snapshot) return;
  snapshot = next;
  emitChange();
}

export function getCloudAccountSnapshot(): CloudAccountSnapshot {
  return snapshot;
}

/** Returns cached Cloud Host Directory entries if refreshed within `maxAgeMs`, avoiding duplicate `listHosts` RTTs. */
export function getRecentCloudDirectoryHosts(maxAgeMs = 30_000): readonly CloudHostDirectoryEntry[] | null {
  if (cloudLoginKey(snapshot.session) !== cloudLoginKey(loadStoredCloudSession())) return null;
  if (lastDirectoryRefreshAt > 0 && Date.now() - lastDirectoryRefreshAt <= maxAgeMs) {
    return snapshot.hosts;
  }
  return null;
}

export function subscribeCloudAccount(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reactive hook exposing current Ramulus Account session, Host binding, Cloud Host Directory, and E2EE Sync status. */
export function useCloudAccountState(): CloudAccountSnapshot {
  return useSyncExternalStore(subscribeCloudAccount, getCloudAccountSnapshot, getCloudAccountSnapshot);
}

/** Returns the effective signed-in user from either the browser/client session or the bound local Host. */
export function activeCloudUser(snap: Pick<CloudAccountSnapshot, "session" | "hostStatus">): CloudUser | null {
  return snap.session?.user ?? snap.hostStatus?.user ?? null;
}

/** Initials helper shared across Avatar button, Avatar menu, Settings sidebar, and Account page. */
export function cloudUserInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return "R";
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

/** Platform-matched OAuth 2.1 PKCE redirect URI. */
export function oauthRedirectUriForPlatform(platformKind: "web" | "desktop" | "mobile", distribution?: string): string {
  if (platformKind === "desktop" || platformKind === "mobile") {
    return distribution === "nightly" ? "ramulus-nightly://auth/callback" : "ramulus://auth/callback";
  }
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}/auth/callback`;
  }
  return `${distribution === "nightly" ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp}/auth/callback`;
}

/**
 * Returns `true` when E2EE Cloud Sync is actively managing portable preferences on this device,
 * so legacy Host-pinned preference sync automatically yields and avoids dual-write echo loops.
 */
export function isCloudE2eePreferencesActive(nightly = false): boolean {
  const session = loadStoredCloudSession();
  if (!session) return false;
  // Locking the vault does not transfer an authorized category back to a Host.
  const scope = {
    distribution: nightly ? ("nightly" as const) : accountDistribution,
    controlPlaneUrl: session.controlPlaneUrl,
  };
  if (!nightly && !loadStoredSyncKey(session.user.id, scope)) return false;
  const localState = loadLocalSyncState(session.user.id, scope);
  return localState.syncEnabled && localState.enabledNamespaces.preferences !== false;
}

export interface BroadcastCloudAuthDetail {
  session?: StoredCloudSession | null | undefined;
  error?: string | undefined;
  linked?: string | undefined;
  /** Internal flag to avoid double-dispatching when called from a window event listener. */
  silentEvent?: boolean | undefined;
}

/** Check the previous login and publish its replacement inside the same cross-window write. */
export function publishCloudLogin(prior: string | null, session: StoredCloudSession) {
  return withCloudStorageWrite("ramulus.cloud.login", () => {
    if (prior !== cloudLoginKey(loadStoredCloudSession())) return false;
    broadcastCloudAuthUpdated({ session });
    return true;
  });
}

/** Update the badge and quotas without rotating tokens or triggering a new Host binding. */
export function applyCloudBillingPlan(
  login: string,
  { entitlements, entitlementsJwt }: Pick<CloudBillingStatus, "entitlements" | "entitlementsJwt">,
) {
  return withCloudStorageWrite("ramulus.cloud.login", () => {
    const current = loadStoredCloudSession();
    if (
      !current ||
      cloudLoginKey(current) !== login ||
      current.user.id !== entitlements.accountId ||
      current.entitlements.issuedAt > entitlements.issuedAt ||
      current.user.plan === entitlements.plan
    )
      return;
    broadcastCloudAuthUpdated({
      session: { ...current, user: { ...current.user, plan: entitlements.plan }, entitlements, entitlementsJwt },
      silentEvent: true,
    });
  });
}

/**
 * Updates stored Cloud session (when `session` is explicitly passed), refreshes reactive Workbench state,
 * and broadcasts `ramulus:cloud-auth-updated` so every mounted surface stays strictly in sync.
 */
export function broadcastCloudAuthUpdated(detail: BroadcastCloudAuthDetail = {}): void {
  if (detail.session !== undefined) {
    saveStoredCloudSession(detail.session);
  }
  const nextSession = loadStoredCloudSession();
  setSnapshot((prev) => {
    const accountChanged = cloudLoginKey(prev.session) !== cloudLoginKey(nextSession);
    if (accountChanged) {
      withdrawnDirectoryRevision = nextSession ? undefined : prev.hostStatus?.binding?.revision;
      directoryRefreshInFlight = null;
      lastDirectoryRefreshAt = 0;
    }
    const vaultConfigured = !nextSession ? null : accountChanged ? null : prev.vaultConfigured;
    const syncError = !nextSession ? null : accountChanged ? null : prev.syncError;
    const sync = computeSyncDerived(nextSession, vaultConfigured, syncError);
    return {
      ...prev,
      session: nextSession,
      ...(accountChanged && { loadingHosts: false, lastHostsError: null }),
      hostsAccountId: accountChanged ? null : (prev.hostsAccountId ?? null),
      hosts: accountChanged || (!nextSession && !prev.hostStatus?.bound) ? [] : prev.hosts,
      vaultConfigured,
      ...sync,
      syncError,
      pendingAuthError: detail.error !== undefined ? detail.error : prev.pendingAuthError,
      pendingAuthLinked: detail.linked !== undefined ? detail.linked : prev.pendingAuthLinked,
    };
  });
  if (!detail.silentEvent && typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("ramulus:cloud-auth-updated", {
        detail: { ...detail, ...(detail.session !== undefined && { session: nextSession }) },
      }),
    );
  }
}

export function clearPendingCloudAuthNotices(): void {
  try {
    globalThis.sessionStorage?.removeItem("ramulus.cloud.authError");
    globalThis.sessionStorage?.removeItem("ramulus.cloud.authLinked");
  } catch {
    // ignore
  }
  setSnapshot((prev) => {
    if (!prev.pendingAuthError && !prev.pendingAuthLinked) return prev;
    return { ...prev, pendingAuthError: null, pendingAuthLinked: null };
  });
}

export function setCloudHostStatusSnapshot(hostStatus: CloudBindingStatus | null): void {
  ++statusRead;
  const changed =
    snapshot.hostStatus?.binding?.revision !== hostStatus?.binding?.revision ||
    snapshot.hostStatus?.controlPlaneUrl !== hostStatus?.controlPlaneUrl ||
    snapshot.hostStatus?.user?.id !== hostStatus?.user?.id;
  if (changed) {
    lastDirectoryRefreshAt = 0;
    directoryRefreshInFlight = null;
  }
  setSnapshot((prev) => {
    if (
      prev.hostStatus === hostStatus ||
      (prev.hostStatus &&
        hostStatus &&
        !changed &&
        prev.hostStatus.enabled === hostStatus.enabled &&
        prev.hostStatus.bound === hostStatus.bound &&
        prev.hostStatus.controlPlaneUrl === hostStatus.controlPlaneUrl &&
        prev.hostStatus.user?.id === hostStatus.user?.id &&
        prev.hostStatus.user?.plan === hostStatus.user?.plan &&
        prev.hostStatus.lastHeartbeatAt === hostStatus.lastHeartbeatAt &&
        prev.hostStatus.heartbeatFailure === hostStatus.heartbeatFailure &&
        prev.hostStatus.lastError === hostStatus.lastError)
    ) {
      return prev;
    }
    return {
      ...prev,
      hostStatus,
      ...(changed && { hostsAccountId: null, loadingHosts: false, lastHostsError: null }),
      hosts: changed || (!prev.session && !hostStatus?.bound) ? [] : prev.hosts,
    };
  });
}

export async function readCloudHostStatus(client: Pick<HostClient, "getCloudAccount">, current = () => true) {
  const id = ++statusRead;
  const status = await client.getCloudAccount?.();
  if (status && id === statusRead && current()) setCloudHostStatusSnapshot(status);
}

export function matchingCloudBinding(
  status: CloudBindingStatus | null,
  session: StoredCloudSession | null,
): CloudBindingGuard | undefined {
  const expected = status?.binding;
  if (
    !expected ||
    !status.bound ||
    !status.user ||
    expected.accountId !== status.user.id ||
    expected.controlPlaneUrl !== status.controlPlaneUrl
  )
    return;
  if (session && (session.user.id !== expected.accountId || session.controlPlaneUrl !== expected.controlPlaneUrl))
    return;
  return expected;
}

export function setCloudDirectoryHostsSnapshot(
  hosts: readonly CloudHostDirectoryEntry[],
  error: string | null = null,
  hostsAccountId: string | null = null,
): void {
  if (cloudLoginKey(snapshot.session) !== cloudLoginKey(loadStoredCloudSession())) {
    broadcastCloudAuthUpdated({ silentEvent: true });
    return;
  }
  setSnapshot((prev) => {
    if (
      !prev.loadingHosts &&
      prev.lastHostsError === error &&
      prev.hostsAccountId === hostsAccountId &&
      prev.hosts.length === 0 &&
      hosts.length === 0
    ) {
      return prev;
    }
    return {
      ...prev,
      hosts,
      hostsAccountId,
      loadingHosts: false,
      lastHostsError: error,
    };
  });
}

export function setCloudSyncSnapshot(patch: {
  vaultConfigured?: boolean | null | undefined;
  syncError?: string | null | undefined;
}): void {
  setSnapshot((prev) => {
    const session = loadStoredCloudSession();
    if (cloudLoginKey(session) !== cloudLoginKey(prev.session)) return prev;
    const vaultConfigured = patch.vaultConfigured !== undefined ? patch.vaultConfigured : prev.vaultConfigured;
    const syncError = patch.syncError !== undefined ? patch.syncError : prev.syncError;
    const sync = computeSyncDerived(session, vaultConfigured, syncError);
    return {
      ...prev,
      session,
      vaultConfigured,
      ...sync,
      syncError,
    };
  });
}

/** Ensures a valid access token for the stored Cloud session, refreshing & broadcasting if expiring soon. */
export async function ensureFreshCloudSession(
  cloudClient?: CloudClient,
  signal?: AbortSignal,
): Promise<StoredCloudSession | null> {
  const cur = loadStoredCloudSession();
  if (!cur || (cloudClient && cur.controlPlaneUrl !== cloudClient.controlPlaneUrl)) return null;
  if (cur.expiresAt > Date.now() + 60_000) return cur;
  const cloud =
    cloudClient ??
    createCloudClient({
      controlPlaneUrl: normalizeCloudOrigin(cur.controlPlaneUrl),
      ...(accountDistribution === "nightly" ? { distribution: "nightly" as const } : {}),
    });
  const latestLogin = () => {
    const latest = loadStoredCloudSession();
    return cloudLoginKey(latest) === cloudLoginKey(cur) ? latest : null;
  };
  try {
    const local = localSessionHost?.localCloudAccess;
    const access =
      cur.sessionId && local
        ? await local(
            {
              accountId: cur.user.id,
              sessionId: cur.sessionId,
              refreshToken: cur.refreshToken,
              controlPlaneUrl: cloud.controlPlaneUrl,
            },
            signal,
          )
        : null;
    const before = latestLogin();
    if (!before || (!access && before.hostManaged)) return null;
    if (before.refreshRevision !== cur.refreshRevision || before.refreshToken !== cur.refreshToken)
      return before.expiresAt > Date.now() ? before : null;
    const refreshed = access
      ? { ...access, refreshToken: cur.refreshToken, hostManaged: true as const }
      : await cloud.refreshSession(cur.refreshToken, signal);
    const latest = latestLogin();
    if (
      !latest ||
      refreshed.user.id !== cur.user.id ||
      refreshed.entitlements.accountId !== cur.user.id ||
      (cur.sessionId && refreshed.sessionId !== cur.sessionId)
    )
      return null;
    if (latest.refreshRevision !== cur.refreshRevision || latest.refreshToken !== cur.refreshToken) {
      broadcastCloudAuthUpdated({ silentEvent: true });
      return latest.expiresAt > Date.now() ? latest : null;
    }
    if (!access && latest.hostManaged) return null;
    broadcastCloudAuthUpdated({
      session: {
        ...refreshed,
        controlPlaneUrl: cloud.controlPlaneUrl,
        loginId: cur.loginId,
        refreshRevision: (cur.refreshRevision ?? 0) + 1,
      },
      silentEvent: true,
    });
    return loadStoredCloudSession();
  } catch (error) {
    const latest = latestLogin();
    if (!latest) return null;
    if (latest.refreshRevision !== cur.refreshRevision || latest.refreshToken !== cur.refreshToken)
      return latest.expiresAt > Date.now() ? latest : null;
    if (error instanceof Error && "status" in error && error.status === 401) {
      // An uncertain rotation is fenced in storage. Do not erase another tab's result.
      if (!latest.refreshPending && !latest.hostManaged && !localSessionHost?.localCloudAccess)
        broadcastCloudAuthUpdated({ session: null });
      return null;
    }
    return latest.expiresAt > Date.now() ? latest : null;
  }
}

/** Pair only a directory entry still owned by the login that rendered it. */
export async function freshDirectorySession(
  viewed: CloudAccountSnapshot,
  entry: CloudHostDirectoryEntry,
  cloud?: CloudClient,
) {
  const current = () =>
    isCurrentCloudLogin(viewed.session, cloud?.controlPlaneUrl) &&
    snapshot.hostStatus?.binding?.revision === viewed.hostStatus?.binding?.revision &&
    snapshot.hosts.some(
      (row) =>
        row.hostId === entry.hostId &&
        row.dataEpoch === entry.dataEpoch &&
        row.hostPublicKey === entry.hostPublicKey &&
        row.boundAt === entry.boundAt,
    );
  if (!current()) return null;
  const fresh = await ensureFreshCloudSession(cloud);
  return current() ? fresh : null;
}

/**
 * Single-flight deduplicated helper to bind the local Host to a signed-in Ramulus Account.
 * Eliminates duplicate bind races between OAuth deep-link handlers and Settings cards.
 */
export async function bindLocalHostToCloudOnce(
  hostClient: Pick<HostClient, "bindCloudAccount" | "localCloudAccess" | "getCloudAccount">,
  session: CloudSessionTokens,
  controlPlaneUrl?: string | null,
): Promise<CloudBindingStatus | null> {
  // Web and mobile keep independent logins. Only a trusted local client can
  // delegate the refresh credential and later prove ownership to that Host.
  const bind = hostClient.bindCloudAccount;
  const stored = loadStoredCloudSession();
  if (
    !bind ||
    !hostClient.localCloudAccess ||
    !stored?.sessionId ||
    stored.sessionId !== session.sessionId ||
    stored.user.id !== session.user.id ||
    stored.refreshToken !== session.refreshToken ||
    stored.refreshPending ||
    (controlPlaneUrl && normalizeCloudOrigin(controlPlaneUrl) !== stored.controlPlaneUrl)
  )
    return null;
  const key = cloudLoginKey(stored);
  if (!key) return null;
  const pending = hostBinds.get(key);
  if (pending) return pending;
  if (stored.hostManaged) return matchingCloudBinding(snapshot.hostStatus, stored) ? snapshot.hostStatus : null;
  const work = (async () => {
    const status = snapshot.hostStatus ?? (await hostClient.getCloudAccount?.());
    const expectedBinding = status?.binding;
    if (!expectedBinding) return null;
    const saved = await withCloudStorageWrite(`ramulus.cloud.rotation:${key}`, () => {
      const latest = loadStoredCloudSession();
      if (
        !latest ||
        cloudLoginKey(latest) !== key ||
        latest.refreshToken !== stored.refreshToken ||
        latest.hostManaged ||
        latest.refreshPending ||
        (status.bound && !matchingCloudBinding(status, latest))
      )
        return null;
      // Transfer ownership *before* the request. A lost response is never a reason
      // for the renderer to try the same credential at the public token endpoint.
      saveStoredCloudSession({ ...latest, hostManaged: true });
      return loadStoredCloudSession();
    });
    if (!saved?.hostManaged || cloudLoginKey(saved) !== key || !isCurrentCloudLogin(saved)) return null;
    const result = await bind({
      expectedBinding,
      controlPlaneUrl: saved.controlPlaneUrl,
      accessToken: saved.accessToken,
      refreshToken: saved.refreshToken,
      expiresAt: saved.expiresAt,
      user: saved.user,
      entitlements: saved.entitlements,
      entitlementsJwt: saved.entitlementsJwt,
    });
    if (
      !isCurrentCloudLogin(saved) ||
      !matchingCloudBinding(result, saved) ||
      (snapshot.hostStatus?.binding && snapshot.hostStatus.binding.revision !== expectedBinding.revision)
    )
      return null;
    setCloudHostStatusSnapshot(result);
    return result;
  })().finally(() => hostBinds.delete(key));
  hostBinds.set(key, work);
  return work;
}

/**
 * Fetches the Layer 1 Cloud Host Directory and immediately auto-heals paired Host routes
 * (zero-trust verified by Ed25519 `hostPublicKey` + `dataEpoch`). Works completely independently
 * of Layer 2 E2EE Sync.
 */
export async function refreshCloudDirectoryAndHeal(
  hostStore: HostStore,
  options: {
    cloudClient?: CloudClient | undefined;
    signal?: AbortSignal | undefined;
    alsoProbeVault?: boolean | undefined;
    distribution?: "nightly" | undefined;
  } = {},
): Promise<CloudHostDirectoryEntry[]> {
  const login = loadStoredCloudSession();
  const loginKey = cloudLoginKey(login);
  if (loginKey !== cloudLoginKey(snapshot.session)) broadcastCloudAuthUpdated({ silentEvent: true });
  const guarded = matchingCloudBinding(snapshot.hostStatus, login);
  const binding = !login && guarded?.revision === withdrawnDirectoryRevision ? undefined : guarded;
  const origin = login?.controlPlaneUrl ?? binding?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL;
  if ((!login && !binding) || (options.cloudClient && login && options.cloudClient.controlPlaneUrl !== origin)) {
    setCloudDirectoryHostsSnapshot([], null);
    return [];
  }
  const revision = snapshot.hostStatus?.binding?.revision;
  const key = JSON.stringify([origin, loginKey, revision]);
  if (directoryRefreshInFlight?.key === key) return directoryRefreshInFlight.promise;
  const current = () =>
    cloudLoginKey(loadStoredCloudSession()) === loginKey &&
    snapshot.hostStatus?.binding?.revision === revision &&
    !options.signal?.aborted;
  const distribution = options.distribution ?? (accountDistribution === "nightly" ? "nightly" : undefined);
  const cloud =
    options.cloudClient ?? createCloudClient({ controlPlaneUrl: origin, ...(distribution && { distribution }) });
  setSnapshot((prev) => ({ ...prev, loadingHosts: true }));
  const promise = (async () => {
    try {
      let list: CloudHostDirectoryEntry[] | null = null;
      let directoryOwner: string | null = null;
      if (login) {
        const fresh = await ensureFreshCloudSession(cloud, options.signal);
        if (!current()) return [];
        if (fresh) {
          list = await cloud.listHosts(fresh.accessToken, options.signal);
          if (!current()) return [];
          directoryOwner = fresh.user.id;
          if (
            options.alsoProbeVault &&
            !loadStoredSyncKey(fresh.user.id, {
              distribution: distribution ?? accountDistribution,
              controlPlaneUrl: origin,
            })
          ) {
            void cloud
              .getSyncVault(fresh.accessToken, options.signal)
              .then((st) => {
                if (current()) setCloudSyncSnapshot({ vaultConfigured: Boolean(st.configured && st.vault) });
              })
              .catch(() => {});
          }
        }
      }
      if (!list && binding && hostStore.client.listCloudAccountHosts && current()) {
        list = await hostStore.client.listCloudAccountHosts(options.signal, binding);
      }
      if (!current()) return [];
      const resolved = list ?? [];
      lastDirectoryRefreshAt = Date.now();
      setCloudDirectoryHostsSnapshot(resolved, null, directoryOwner);
      if (resolved.length) void hostStore.directory?.reconcileCloudHostRoutes?.(resolved, current).catch(() => {});
      return resolved;
    } catch (err) {
      if (!current()) return [];
      const conflict = err instanceof Error && "code" in err && err.code === "cloud_binding_changed";
      const message = err instanceof Error ? err.message : String(err);
      if (conflict) {
        lastDirectoryRefreshAt = 0;
        setCloudDirectoryHostsSnapshot([], message);
      } else {
        setSnapshot((prev) => ({ ...prev, loadingHosts: false, lastHostsError: message }));
      }
      return [...snapshot.hosts];
    }
  })().finally(() => {
    if (directoryRefreshInFlight?.promise === promise) {
      directoryRefreshInFlight = null;
      if (snapshot.loadingHosts) setSnapshot((prev) => ({ ...prev, loadingHosts: false }));
    }
  });
  directoryRefreshInFlight = { key, promise };
  return promise;
}

export interface CloudActionResult {
  cloud: "confirmed" | "unknown" | "skipped" | "changed";
  local: "confirmed" | "unknown" | "skipped";
  host: "confirmed" | "unknown" | "skipped";
  directory: "confirmed" | "unknown" | "skipped";
}
function actionResult(cloud: CloudActionResult["cloud"]): CloudActionResult {
  return { cloud, local: "skipped", host: "skipped", directory: "skipped" };
}

/** Neither the tokens nor a mutable reference to the session belong in confirmation state. */
export function captureCloudTarget(
  cloud: CloudClient,
  status: CloudBindingStatus | null,
  login: StoredCloudSession | null,
) {
  return {
    origin: cloud.controlPlaneUrl,
    accountId: login?.user.id,
    login: cloudLoginKey(login),
    revision: status?.binding?.revision,
    binding: matchingCloudBinding(status, login),
  };
}
type CloudTarget = ReturnType<typeof captureCloudTarget>;

export function cloudTargetCurrent(target: CloudTarget, cloud: CloudClient): boolean {
  const session = loadStoredCloudSession();
  return (
    target.origin === cloud.controlPlaneUrl &&
    (!session || session.controlPlaneUrl === target.origin) &&
    target.login === cloudLoginKey(session) &&
    target.revision === snapshot.hostStatus?.binding?.revision
  );
}

type ActionHost = Pick<HostClient, "unbindCloudAccount" | "getCloudAccount">;

function clearConfirmedLogin(
  target: CloudTarget,
  result: CloudActionResult,
  distribution?: "stable" | "beta" | "nightly",
) {
  return withCloudStorageWrite("ramulus.cloud.login", () => {
    const login = loadStoredCloudSession();
    if (!login || target.login !== cloudLoginKey(login)) return;
    saveStoredSyncKey(login.user.id, null, {
      distribution: distribution ?? accountDistribution,
      controlPlaneUrl: target.origin,
    });
    if (target.login !== cloudLoginKey(loadStoredCloudSession())) return;
    broadcastCloudAuthUpdated({ session: null });
    result.local = loadStoredCloudSession() ? "unknown" : "confirmed";
  }).catch(() => {
    result.local = "unknown";
  });
}

async function finishCloudSignOut(
  target: CloudTarget,
  cloud: CloudClient,
  host: ActionHost | undefined,
  result: CloudActionResult,
  revokeRemote: boolean,
  distribution?: "stable" | "beta" | "nightly",
) {
  if (result.local === "skipped") await clearConfirmedLogin(target, result, distribution);
  const current = () =>
    target.origin === cloud.controlPlaneUrl &&
    target.revision === snapshot.hostStatus?.binding?.revision &&
    (result.local === "confirmed"
      ? !loadStoredCloudSession()
      : target.login === cloudLoginKey(loadStoredCloudSession()));
  if (target.binding && host?.unbindCloudAccount && current()) {
    try {
      const status = await host.unbindCloudAccount({ expectedBinding: target.binding, revokeRemote });
      result.host = !status.bound ? "confirmed" : "unknown";
      result.directory = status.remoteRevocation ?? (revokeRemote ? "unknown" : "skipped");
      if (current()) setCloudHostStatusSnapshot(status);
    } catch {
      result.host = "unknown";
      if (revokeRemote) result.directory = "unknown";
    }
  }
  return result;
}

export async function signOutCloudAccount(
  host?: ActionHost,
  options: {
    target?: CloudTarget;
    revokeRemoteHost?: boolean;
    cloudClient?: CloudClient;
    distribution?: "stable" | "beta" | "nightly";
  } = {},
): Promise<CloudActionResult> {
  const login = loadStoredCloudSession();
  const cloud =
    options.cloudClient ??
    createCloudClient({
      controlPlaneUrl:
        login?.controlPlaneUrl ?? snapshot.hostStatus?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL,
    });
  const target = options.target ?? captureCloudTarget(cloud, snapshot.hostStatus, login);
  if (!cloudTargetCurrent(target, cloud)) return actionResult("changed");
  const result = actionResult("skipped");
  if (login) {
    // Revoke this window's authority immediately, even if Cloud is offline.
    await clearConfirmedLogin(target, result, options.distribution);
    try {
      await cloud.logout(login.accessToken, login.hostManaged || login.refreshPending ? undefined : login.refreshToken);
      result.cloud = "confirmed";
    } catch {
      result.cloud = "unknown";
    }
  }
  return finishCloudSignOut(target, cloud, host, result, options.revokeRemoteHost ?? true, options.distribution);
}

const pendingDeletionPrefix = "ramulus.cloud.delete.pending:";

function subscribePendingDeletion(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(pendingDeletionPrefix)) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

// A sibling window can start a deletion without changing the current login.
export function useCloudDeletePending(target: CloudTarget) {
  return useSyncExternalStore(
    subscribePendingDeletion,
    () => cloudDeletePending(target),
    () => false,
  );
}

export function cloudDeletePending(target: CloudTarget) {
  try {
    return !!target.login && !!globalThis.localStorage?.getItem(pendingDeletionPrefix + target.login);
  } catch {
    return true;
  }
}

export async function deleteConfirmedCloudAccount(
  target: CloudTarget,
  cloud: CloudClient,
  host?: ActionHost,
  distribution?: "stable" | "beta" | "nightly",
): Promise<CloudActionResult> {
  const changed = () => actionResult("changed");
  if (!target.accountId || !target.login || !cloudTargetCurrent(target, cloud)) return changed();
  const pendingKey = pendingDeletionPrefix + target.login;
  if (cloudDeletePending(target)) return actionResult("unknown");
  const fresh = await ensureFreshCloudSession(cloud);
  const current = () =>
    cloudTargetCurrent(target, cloud) && loadStoredCloudSession()?.accessToken === fresh?.accessToken;
  if (!fresh || !current()) return changed();
  // Verify the exact bearer at the selected service before issuing a self-delete.
  // Older services which cannot prove its subject fail closed here.
  const verified = await cloud.getAccount(fresh.accessToken);
  if (verified.user.id !== target.accountId || verified.entitlements.accountId !== target.accountId || !current())
    return changed();
  if (target.revision && host?.getCloudAccount) {
    const status = await host.getCloudAccount();
    if (!current() || status.binding?.revision !== target.revision) return changed();
  }
  const blocked = await withCloudStorageWrite(pendingKey, () => {
    if (cloudDeletePending(target)) return actionResult("unknown");
    if (!current()) return changed();
    globalThis.localStorage?.setItem(pendingKey, "1");
    if (globalThis.localStorage?.getItem(pendingKey) !== "1") return changed();
    if (!current()) {
      globalThis.localStorage?.removeItem(pendingKey);
      return changed();
    }
    return null;
  });
  if (blocked) return blocked;
  if (!current()) {
    globalThis.localStorage?.removeItem(pendingKey);
    return changed();
  }
  try {
    const response = await cloud.deleteAccount(fresh.accessToken, undefined, target.accountId);
    if (response.ok !== true || response.deletedAccountId !== target.accountId) return actionResult("unknown");
  } catch {
    return actionResult("unknown");
  }
  const result = await finishCloudSignOut(target, cloud, host, actionResult("confirmed"), false, distribution);
  if (result.local !== "unknown") globalThis.localStorage?.removeItem(pendingKey);
  return result;
}

/**
 * Mounted once in `<Workbench>`:
 * 1. Hydrates local Host Cloud binding status (so CLI-bound Hosts show up immediately in Avatar/Settings).
 * 2. Runs independent Layer 1 Cloud Host Directory refresh & route auto-healing (even when Layer 2 E2EE Sync is off).
 * 3. Keeps reactive store synced across cross-tab `storage` events and `ramulus:cloud-auth-updated` / `ramulus:cloud-sync-updated`.
 * Strictly zero outbound traffic when signed out and unbound.
 */
export function useCloudDirectoryRouteHealing(
  hostStore: HostStore,
  isRemoteOnly: boolean,
  distribution = cloudDistribution(),
): void {
  useEffect(() => {
    const nightly = distribution === "nightly";
    if (accountDistribution !== distribution) {
      accountDistribution = distribution;
      setCloudSyncSnapshot({});
    }
    let disposed = false;
    if (!isRemoteOnly) localSessionHost = hostStore.client;

    const hydrateHostBinding = async () => {
      if (isRemoteOnly || !hostStore.client.getCloudAccount) return;
      try {
        await readCloudHostStatus(hostStore.client, () => !disposed);
        if (!disposed) {
          if (snapshot.hostStatus?.bound || loadStoredCloudSession()) {
            void refreshCloudDirectoryAndHeal(hostStore, {
              alsoProbeVault: true,
              ...(nightly ? { distribution: "nightly" as const } : {}),
            });
          }
        }
      } catch {
        // Local Host may still be booting
      }
    };

    const maybeRefreshDirectory = (force = false) => {
      if (disposed) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!loadStoredCloudSession() && !snapshot.hostStatus?.bound) return;
      if (!force && Date.now() - lastDirectoryRefreshAt < DIRECTORY_VISIBILITY_MIN_GAP_MS) return;
      void refreshCloudDirectoryAndHeal(hostStore, {
        alsoProbeVault: force,
        ...(nightly ? { distribution: "nightly" as const } : {}),
      });
    };

    const bootTimer = setTimeout(() => {
      if (disposed) return;
      void hydrateHostBinding();
      if (isRemoteOnly && loadStoredCloudSession()) {
        // Opening Account from a device link may finish both reads before the deferred boot.
        if (
          getRecentCloudDirectoryHosts(2500) &&
          !snapshot.lastHostsError &&
          (snapshot.vaultConfigured !== null || snapshot.syncState === "unlocked")
        )
          return;
        void refreshCloudDirectoryAndHeal(hostStore, {
          alsoProbeVault: true,
          ...(nightly ? { distribution: "nightly" as const } : {}),
        });
      }
    }, 1_600);

    const periodicTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      maybeRefreshDirectory(false);
    }, DIRECTORY_REFRESH_PERIOD_MS);

    const onAuthUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<BroadcastCloudAuthDetail>).detail ?? {};
      broadcastCloudAuthUpdated({ error: detail.error, linked: detail.linked, silentEvent: true });
      if (loadStoredCloudSession() || snapshot.hostStatus?.bound) {
        void refreshCloudDirectoryAndHeal(hostStore, {
          alsoProbeVault: true,
          ...(nightly ? { distribution: "nightly" as const } : {}),
        });
      }
    };

    const onSyncUpdated = () => {
      setCloudSyncSnapshot({ syncError: null });
    };

    const onStorage = (ev: StorageEvent) => {
      if (!ev.key || ev.key.startsWith("ramulus.cloud.")) {
        broadcastCloudAuthUpdated({ silentEvent: true });
      }
    };

    const onOnline = () => maybeRefreshDirectory(true);
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        maybeRefreshDirectory(false);
      }
    };

    window.addEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
    window.addEventListener("ramulus:cloud-sync-updated", onSyncUpdated);
    window.addEventListener("storage", onStorage);
    window.addEventListener("online", onOnline);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      disposed = true;
      if (localSessionHost === hostStore.client) localSessionHost = undefined;
      clearTimeout(bootTimer);
      clearInterval(periodicTimer);
      window.removeEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
      window.removeEventListener("ramulus:cloud-sync-updated", onSyncUpdated);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("online", onOnline);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [hostStore, isRemoteOnly, distribution]);
}

/** Test-only helper to reset module state cleanly between vitest cases. */
export function resetCloudAccountStateForTest(): void {
  accountDistribution = cloudDistribution();
  localSessionHost = undefined;
  hostBinds.clear();
  withdrawnDirectoryRevision = undefined;
  ++statusRead;
  directoryRefreshInFlight = null;
  lastDirectoryRefreshAt = 0;
  snapshot = createInitialSnapshot();
  emitChange();
}
