import {
  acceptReleasePolicy,
  DEFAULT_RELEASE_SETTINGS,
  officialWebAppChannel,
  RAMULUS_URLS,
  RELEASE_POLICY_MAX_BYTES,
  RELEASE_POLICY_PUBLIC_KEY,
  type ReleaseAudience,
  releaseSettings,
  type VerifiedReleasePolicy,
  verifyReleasePolicy,
} from "@ramulus/core";
import { useEffect, useRef } from "react";
import type { WorkbenchPlatform } from "../platform.ts";
import type { ClientOS } from "./environment.ts";

const cacheKey = "ramulus.release-policy.v1";
const bucketKey = "ramulus.release-bucket.v1";
const pollMs = 5 * 60_000;

function localBucket() {
  const random = Math.floor(Math.random() * 100);
  try {
    const stored = localStorage.getItem(bucketKey);
    if (stored !== null && /^\d{1,2}$/.test(stored)) return Number(stored);
    localStorage.setItem(bucketKey, String(random));
  } catch {
    // Storage may be disabled. Keep the cohort stable for the lifetime of this shell.
  }
  return random;
}

async function readPolicy(signal: AbortSignal) {
  const response = await fetch(RAMULUS_URLS.releasePolicy, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (!response.ok || !response.body) throw new Error("Policy unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > RELEASE_POLICY_MAX_BYTES) {
      await reader.cancel();
      throw new Error("Oversized policy");
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export function watchReleaseSettings(key: string, accept: (policy: VerifiedReleasePolicy) => void) {
  let latest: VerifiedReleasePolicy | undefined;
  let stopped = false;
  let checking = false;
  let lastCheck = 0;
  let request: AbortController | undefined;
  async function restore() {
    try {
      const raw = localStorage.getItem(cacheKey);
      if (!raw || raw.length > RELEASE_POLICY_MAX_BYTES) return;
      const cached = await verifyReleasePolicy(JSON.parse(raw), key);
      if (!stopped && (!latest || cached.policy.revision > latest.policy.revision)) {
        latest = cached;
        accept(cached);
      }
    } catch {
      // Ignore local entries that cannot be authenticated.
    }
  }
  async function refresh() {
    if (checking || stopped || document.hidden || navigator.onLine === false || Date.now() - lastCheck < 60_000) return;
    checking = true;
    lastCheck = Date.now();
    request = new AbortController();
    const timeout = window.setTimeout(() => request?.abort(), 8000);
    try {
      const next = await verifyReleasePolicy(await readPolicy(request.signal), key);
      if (stopped) return;
      acceptReleasePolicy(next, latest);
      if (latest?.policy.revision === next.policy.revision) return;
      latest = next;
      accept(next);
      localStorage.setItem(cacheKey, JSON.stringify(next.envelope));
    } catch {
      // The last authenticated policy remains usable until its own deadline.
    } finally {
      checking = false;
      window.clearTimeout(timeout);
    }
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === cacheKey) void restore();
  };
  void restore().then(refresh);
  const timer = window.setInterval(refresh, pollMs);
  window.addEventListener("storage", onStorage);
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    stopped = true;
    request?.abort();
    window.clearInterval(timer);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("online", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}

/** Sample at gesture start. A policy arriving during an interaction cannot change its outcome. */
export function useReleaseSettings(platform: WorkbenchPlatform, os: ClientOS) {
  const current = useRef<VerifiedReleasePolicy | undefined>(undefined);
  const bucket = useRef(0);
  useEffect(() => {
    const key = RELEASE_POLICY_PUBLIC_KEY;
    if (!key || !(platform.kind === "mobile" || (platform.kind === "web" && officialWebAppChannel(location.hostname))))
      return;
    bucket.current = localBucket();
    return watchReleaseSettings(key, (verified) => {
      current.current = verified;
    });
  }, [platform.kind]);
  return () => {
    if (!current.current) return DEFAULT_RELEASE_SETTINGS;
    let audience: ReleaseAudience;
    if (platform.kind === "mobile") {
      const state = platform.mobileUpdates?.getState();
      if (!state?.currentVersion || !["ios", "ipados", "android"].includes(os)) return DEFAULT_RELEASE_SETTINGS;
      audience = {
        platform: os === "android" ? "android" : "ios",
        channel: state.channel,
        version: state.currentVersion,
        bucket: bucket.current,
      };
    } else {
      const channel = officialWebAppChannel(location.hostname);
      if (!channel || platform.kind !== "web") return DEFAULT_RELEASE_SETTINGS;
      audience = {
        platform: "web",
        channel,
        version: platform.webRelease?.version ?? import.meta.env?.VITE_RAMULUS_RELEASE_VERSION ?? "",
        bucket: bucket.current,
      };
    }
    return releaseSettings(current.current.policy, audience);
  };
}
