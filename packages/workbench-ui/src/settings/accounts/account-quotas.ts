import type { HostSourceSummary } from "@ramulus/client";

export function accountQuotaResource(source?: HostSourceSummary) {
  const scope = source?.reference ?? source?.key ?? "local";
  return { key: `accountQuotas:${scope}`, staleTimeMs: 30_000 };
}
