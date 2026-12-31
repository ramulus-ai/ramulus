import type { MobileUpdateChannel } from "@ramulus/workbench-ui";
import type { MobileUpdateOptions } from "./mobile-updates.ts";

export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=dev.ramulus.mobile";

export interface ReleaseAsset {
  name?: unknown;
  url?: unknown;
  fallbackUrl?: unknown;
  sha256?: unknown;
  size?: unknown;
  kind?: unknown;
  target?: unknown;
  signing?: unknown;
}

interface ChannelEntry {
  version?: unknown;
  tag?: unknown;
  summary?: unknown;
  mobile?: {
    android?: { version?: unknown; tag?: unknown; playStoreUrl?: unknown; apk?: ReleaseAsset };
    ios?: { version?: unknown; appStoreUrl?: unknown; testflightUrl?: unknown };
  };
}

export interface Manifest {
  schema?: unknown;
  channels?: { stable?: ChannelEntry; beta?: ChannelEntry };
  channel?: unknown;
  version?: unknown;
  summary?: unknown;
  android?: unknown;
  signing?: { android?: unknown };
  assets?: ReleaseAsset[];
}

export function releaseVersion(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(beta|nightly)\.(0|[1-9]\d*))?$/.exec(value);
  if (!match) return null;
  const channel: MobileUpdateChannel = match[4] === "nightly" ? "nightly" : match[4] === "beta" ? "beta" : "stable";
  if (channel === "nightly" && match[5] === "0") return null;
  // Android uses the global Nightly sequence as versionCode across base version changes.
  const parts = channel === "nightly" ? [match[5]] : [match[1], match[2], match[3], match[5] ?? "0"];
  return { version: value, channel, parts: parts.map((part) => BigInt(part ?? "0")) };
}

export function installedVersion(options: MobileUpdateOptions, nativeVersion?: string) {
  const build = releaseVersion(options.buildVersion);
  const native = releaseVersion(nativeVersion?.replace(/-debug$/, ""));
  // MARKETING_VERSION only contains the numeric prefix on TestFlight.
  if (options.platform === "ios" && build?.channel === "beta" && native?.version === build.version.split("-")[0]) {
    return build;
  }
  return native ?? build;
}

export function storeInfo(manifest: Manifest, platform: MobileUpdateOptions["platform"], channel: "stable" | "beta") {
  if (manifest?.schema !== 1) return null;
  const targets: { source: "store"; url: string }[] = [];
  let version: unknown, summary: unknown;
  const entry = manifest.channels?.[channel];
  if (!entry || releaseVersion(entry.version)?.channel !== channel || entry.tag !== `v${entry.version}`) return null;
  // Host-only releases carry forward the previous mobile component and its own version.
  const mobile = entry.mobile;
  version = mobile?.[platform]?.version;
  if (typeof version !== "string" || releaseVersion(version)?.channel !== channel) return null;
  if (version === entry.version) summary = entry.summary;
  if (platform === "ios") {
    const { appStoreUrl, testflightUrl } = mobile?.ios ?? {};
    const store =
      typeof appStoreUrl === "string" &&
      /^https:\/\/apps\.apple\.com\/(?:[a-z]{2}\/)?app\/(?:[\w%-]+\/)?id\d+\/?$/.test(appStoreUrl)
        ? appStoreUrl
        : null;
    const beta =
      typeof testflightUrl === "string" && /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+$/.test(testflightUrl)
        ? testflightUrl
        : null;
    for (const url of channel === "beta" ? [beta, store] : [store, beta]) {
      if (url) targets.push({ source: "store", url });
    }
  } else {
    const android = mobile?.android;
    if (android?.playStoreUrl === PLAY_STORE_URL) targets.push({ source: "store", url: PLAY_STORE_URL });
  }
  return { version, summary, targets, android: mobile?.android };
}
