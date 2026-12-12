// Lightweight human-output locale helpers for @ramulus/cli.
// Machine envelopes (`--json`, `--quiet`, error codes, exit codes, and CLI command/flag syntax)
// always remain strictly English and deterministic regardless of locale.
import { formatList, getSystemLanguages, type Locale, resolveLocalePreference } from "@ramulus/i18n/runtime";

/** Resolves the CLI human output locale from `RAMULUS_LOCALE` / `LC_ALL` / `LC_MESSAGES` / `LANG`, defaulting to `"en"`. */
export function cliLocale(env: Record<string, string | undefined> = process.env): Locale {
  return resolveLocalePreference("system", getSystemLanguages(env), "en");
}

export function isCliZh(env: Record<string, string | undefined> = process.env): boolean {
  return cliLocale(env) === "zh-CN";
}

/** Selects localized human-facing CLI text (English default, Simplified Chinese when locale resolves to `zh-CN`). */
export function cliText(en: string, zh: string, env: Record<string, string | undefined> = process.env): string {
  return isCliZh(env) ? zh : en;
}

/** Formats a list of human-facing labels using locale-appropriate list punctuation (`A, B` vs `A、B`). */
export function cliList(items: readonly string[], env: Record<string, string | undefined> = process.env): string {
  return formatList(items, cliLocale(env));
}
