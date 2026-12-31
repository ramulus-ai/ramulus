import {
  cloudLoginKey,
  cloudSyncStorageKey,
  type LocalSyncStateOptions,
  loadStoredCloudSession,
  type StoredCloudSession,
} from "@ramulus/client";
import { type OfficialWebAppChannel, officialWebAppChannel } from "@ramulus/core";
import { useMemo, useSyncExternalStore } from "react";

// Stable and Beta share the official API, but not installed cache or consent.
// Use the running build, never a user's desired update channel.
export function cloudDistribution(platform?: unknown): OfficialWebAppChannel {
  const build = platform as
    | { distribution?: string; webRelease?: { version?: string }; desktop?: { currentAppVersion?: string } }
    | undefined;
  if (build?.distribution === "nightly" || build?.distribution === "beta" || build?.distribution === "stable")
    return build.distribution;
  const hosted = officialWebAppChannel(globalThis.location?.hostname);
  if (hosted) return hosted;
  const version =
    build?.webRelease?.version ??
    build?.desktop?.currentAppVersion ??
    (import.meta as ImportMeta & { env?: { VITE_RAMULUS_RELEASE_VERSION?: string } }).env?.VITE_RAMULUS_RELEASE_VERSION;
  return typeof version === "string" && /-beta(?:\.|$)/i.test(version) ? "beta" : "stable";
}

export function cloudSyncScope(platform: unknown, session: StoredCloudSession | null): LocalSyncStateOptions {
  return { distribution: cloudDistribution(platform), controlPlaneUrl: session?.controlPlaneUrl };
}

// Compare the exact stored envelopes (including the per-write stamp) before
// every side effect. Do not parse large cursor/conflict maps for each record.
export function captureCloudSyncStorage(accountId: string, scope: LocalSyncStateOptions) {
  const state = cloudSyncStorageKey("state", accountId, scope);
  const key = cloudSyncStorageKey("key", accountId, scope);
  try {
    const capturedState = globalThis.localStorage.getItem(state);
    const capturedKey = globalThis.localStorage.getItem(key);
    return () => {
      try {
        return (
          capturedKey !== null &&
          globalThis.localStorage.getItem(key) === capturedKey &&
          globalThis.localStorage.getItem(state) === capturedState
        );
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

export function isCurrentCloudLogin(session: StoredCloudSession | null, origin?: string): boolean {
  return (
    !!session &&
    (!origin || session.controlPlaneUrl === origin) &&
    cloudLoginKey(session) === cloudLoginKey(loadStoredCloudSession())
  );
}

function subscribeLogin(listener: () => void) {
  window.addEventListener("storage", listener);
  window.addEventListener("ramulus:cloud-auth-updated", listener);
  return () => {
    window.removeEventListener("storage", listener);
    window.removeEventListener("ramulus:cloud-auth-updated", listener);
  };
}

export function useStoredCloudLogin() {
  const key = useSyncExternalStore(
    subscribeLogin,
    () => cloudLoginKey(loadStoredCloudSession()),
    () => null,
  );
  return useMemo(() => (key ? loadStoredCloudSession() : null), [key]);
}
