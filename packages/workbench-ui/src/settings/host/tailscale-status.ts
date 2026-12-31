import type { RemoteAccessStatus, TailscaleDiscovery } from "@ramulus/core";
import type { T } from "../../i18n.tsx";

export function canStartServe(ts: TailscaleDiscovery | null | undefined): boolean {
  return Boolean(
    ts?.running && ts.dnsName && !ts.httpsServeActive && (!ts.serveIssue || ts.serveIssue === "repairable"),
  );
}

export function serveNotice(status: RemoteAccessStatus | null, t: T): string | null {
  switch (status?.tailscale.serveIssue) {
    case "repairable":
      return t("remoteAccess.serveRepairable", {
        previous: String(status.tailscale.previousHostPort ?? "—"),
        current: String(status.lan.port),
      });
    case "unknown":
      return t("remoteAccess.serveUnknown");
    case "exhausted":
      return t("remoteAccess.serveExhausted");
    case "missing":
      return t("remoteAccess.serveMissing");
    case "mismatch":
      return t("remoteAccess.serveMismatch");
    default:
      return null;
  }
}
