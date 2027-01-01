import { CloudClaimNotIssuedError, type CloudClient, HostRequestError } from "@ramulus/client";
import { type CloudHostDirectoryEntry, parseCloudHostRoutes } from "@ramulus/core";
import { getCloudAccountSnapshot, refreshCloudDirectoryAndHeal } from "../model/use-cloud-account.ts";
import type { ShellApi } from "../shell/api.ts";

// Match the SDK's claimCloudHost preflight. A heartbeat alone cannot establish a connection.
// Keep a live device's own routes authoritative when the directory lags behind.
export function hasCloudRoute(entry: CloudHostDirectoryEntry): boolean {
  return parseCloudHostRoutes(entry.routes).length > 0;
}

// Only an unissued operation offers an end action. Never loop back to
// pairing after the dialog, including when connecting several Hosts.
export async function pairCloudHostWithReview(
  api: ShellApi,
  pair: (entry: CloudHostDirectoryEntry, accessToken: string, deviceName: string) => Promise<string>,
  entry: CloudHostDirectoryEntry,
  accessToken: string,
  deviceName: string,
): Promise<string> {
  try {
    return await pair(entry, accessToken, deviceName);
  } catch (error) {
    if (!(error instanceof CloudClaimNotIssuedError)) throw error;
    const end = await api.overlays.confirm({
      title: api.t("cloudLifecycle.endTitle", { name: entry.name }),
      body: api.t(error.reason === "prepared" ? "cloudLifecycle.notSent" : "cloudLifecycle.notIssued"),
      ok: api.t("cloudLifecycle.endPairing"),
    });
    if (!end) throw error;
    await error.end();
    throw new HostRequestError(409, "cloud_claim_ended", "Choose Connect to start a new pairing");
  }
}

// A retry is a read. Only a subsequent explicit Connect may create a device grant.
export async function recheckCloudHost(api: ShellApi, entry: CloudHostDirectoryEntry, cloudClient?: CloudClient) {
  const hosts = await refreshCloudDirectoryAndHeal(api.host, { cloudClient });
  const next = hosts.find((h) => h.hostId === entry.hostId);
  if (getCloudAccountSnapshot().lastHostsError) {
    api.overlays.toast(api.t("cloudAccount.directoryFailed"), { kind: "err" });
  } else if (!next) {
    api.overlays.toast(api.t("err.hostNotFound"), { kind: "err" });
  } else if (!next.online || !hasCloudRoute(next)) {
    api.overlays.toast(api.t(next.online ? "cloudAccount.setupOther" : "cloudAccount.wakeOther"));
  } else {
    api.overlays.toast(api.t("cloudAccount.readyToConnect", { name: next.name }), { kind: "ok" });
  }
}
