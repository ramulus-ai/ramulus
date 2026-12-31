import {
  type AccountSummary,
  type QuotaWindowMetadata,
  quotaSubjectMatches,
  type RateLimitSummary,
} from "@ramulus/core";
import { arr, type JsonObject, str } from "./json.ts";

/** Use only provider identifiers. Display names and email addresses aren't selectors. */
function subjectFields(raw: JsonObject): Pick<RateLimitSummary, "accountId" | "workspaceAccountId" | "organizationId"> {
  const accountId = str(raw.accountId ?? raw.account_id);
  const workspaceAccountId = str(raw.workspaceAccountId ?? raw.workspace_account_id);
  const organizationId = str(raw.organizationId ?? raw.organization_id);
  return {
    ...(accountId ? { accountId } : {}),
    ...(workspaceAccountId ? { workspaceAccountId } : {}),
    ...(organizationId ? { organizationId } : {}),
  };
}

export function quotaSubject(envelope: JsonObject, ...readings: JsonObject[]) {
  const subject = subjectFields(envelope);
  for (const reading of readings) {
    const declared = subjectFields(reading);
    for (const field of ["accountId", "workspaceAccountId", "organizationId"] as const) {
      if (subject[field] && declared[field] && subject[field] !== declared[field]) return null;
    }
    Object.assign(subject, declared);
  }
  return subject;
}

/** A native quota read belongs only to the one selected account in the same probe. */
export function applyAccountQuota(
  accounts: AccountSummary[],
  limits: RateLimitSummary | null,
  selected?: string | null,
) {
  if (!limits) return accounts;
  const active = accounts.filter((account) => account.isActive);
  const [account] = active;
  if (
    active.length !== 1 ||
    !account?.id ||
    account.rateLimits ||
    (selected && account.id !== selected) ||
    !quotaSubjectMatches(limits, account)
  )
    return accounts;
  return accounts.map((item) =>
    item !== account
      ? item
      : {
          ...item,
          rateLimits: limits,
          ...(limits.ordinaryUsageAllowed === false && item.status === "active"
            ? { status: "rate_limited" as const }
            : {}),
        },
  );
}

export function quotaModels(raw: JsonObject): string[] | undefined {
  const ids = raw.modelIds ?? raw.model_ids ?? raw.models;
  if (ids != null) return arr(ids).map(str).filter(Boolean);
  const id = str(raw.modelId ?? raw.model_id ?? raw.modelSlug ?? raw.model_slug);
  return id ? [id] : undefined;
}

export function codexQuotaScope(bucket: JsonObject, key: string): QuotaWindowMetadata {
  const modelIds = quotaModels(bucket);
  if (modelIds) return { modelIds };
  if (!key || key === "codex") return { scope: "ordinary" };
  if (/^(?:spark|(?:gpt-[\d.]+-)?codex[-_]spark)$/i.test(key)) return { modelFamily: "spark" };
  return { scope: "unknown" };
}
