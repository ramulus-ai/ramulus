import type { Readiness } from "@ramulus/core";
import { formatDateTime, type Locale } from "@ramulus/i18n/runtime";
import type { T } from "../../i18n.tsx";

const messages = {
  rechecking: "model.catalogRechecking",
  failed: "model.catalogFailed",
  empty: "model.catalogEmpty",
  reduced: "model.catalogReduced",
} as const;

export function catalogStatus(fallback: Readiness["catalogFallback"], t: T, locale: Locale): string | null {
  if (!fallback) return null;
  const time = formatDateTime(fallback.verifiedAt, locale, { dateStyle: "short", timeStyle: "short" });
  return t(messages[fallback.reason], { time });
}
