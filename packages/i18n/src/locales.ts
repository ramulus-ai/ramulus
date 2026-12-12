// Zero-dependency locale constants, types, and BCP-47/POSIX negotiation helpers.
// Safe for Electron preload, main process, and minimal boot entries without pulling in i18next or FormatJS.

export const LOCALES = ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-BR", "ru"] as const;
export type Locale = (typeof LOCALES)[number];
export const LOCALE_PREFERENCES = ["system", ...LOCALES] as const;
export type LocalePreference = (typeof LOCALE_PREFERENCES)[number];
export const DEFAULT_LOCALE: Locale = "en";
export const DEFAULT_LOCALE_PREFERENCE: LocalePreference = "system";

export type LocaleDirection = "ltr" | "rtl";
export type LocaleScript = "hans" | "hant" | "latin" | "jpan" | "kore" | "cyrl";

export function isCjkLocale(locale: Locale): boolean {
  return locale === "zh-CN" || locale === "zh-TW" || locale === "ja" || locale === "ko";
}

/** Normalizes POSIX/BCP-47 tags such as `zh_CN.UTF-8` or `en_US@euro` into lowercase BCP-47 prefixes. */
export function normalizeLanguageTag(tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed) return "";
  const stripped = trimmed.split(/[.@]/, 1)[0] ?? "";
  const lower = stripped.replace(/_/g, "-").toLowerCase();
  if (lower === "c" || lower === "posix") return "";
  return lower;
}

/** Maps a single normalized BCP-47/POSIX language tag to a supported `Locale`, or `null` if unsupported. */
export function matchLocaleTag(tag: string): Locale | null {
  const lower = normalizeLanguageTag(tag);
  if (!lower) return null;
  const parts = lower.split("-");
  const primary = parts[0] ?? "";
  switch (primary) {
    case "zh": {
      if (parts.includes("hant") || parts.includes("tw") || parts.includes("hk") || parts.includes("mo")) {
        return "zh-TW";
      }
      return "zh-CN";
    }
    case "en":
      return "en";
    case "ja":
    case "jp":
      return "ja";
    case "ko":
    case "kr":
      return "ko";
    case "es":
      return "es";
    case "fr":
      return "fr";
    case "de":
      return "de";
    case "pt":
      return "pt-BR";
    case "ru":
      return "ru";
    default:
      return null;
  }
}

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return typeof value === "string" && (LOCALE_PREFERENCES as readonly string[]).includes(value);
}

/** Parses a loose user/query/env locale preference (`"auto"`, `"system"`, `"zh_TW"`, `"ja"`, etc.). */
export function parseLocalePreferenceInput(raw: string | null | undefined): LocalePreference | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isLocalePreference(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (lower === "system" || lower === "auto") return "system";
  return matchLocaleTag(trimmed);
}

/** Picks the best supported locale for a list of BCP 47 / POSIX tags (e.g. navigator.languages, LANG). */
export function negotiateLocale(preferred: readonly string[], fallback: Locale = DEFAULT_LOCALE): Locale {
  for (const tag of preferred) {
    const matched = matchLocaleTag(tag);
    if (matched) return matched;
  }
  return fallback;
}

/** Picks the best supported locale from an HTTP `Accept-Language` header, respecting `q=` weights. */
export function negotiateAcceptLanguage(header: string | null | undefined, fallback: Locale = DEFAULT_LOCALE): Locale {
  if (!header || !header.trim()) return fallback;
  const weighted = header
    .split(",")
    .map((part, idx) => {
      const segments = part.split(";").map((s) => s.trim());
      const tag = segments[0] ?? "";
      let q = 1;
      for (const seg of segments.slice(1)) {
        if (seg.toLowerCase().startsWith("q=")) {
          const parsed = Number.parseFloat(seg.slice(2));
          if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
        }
      }
      return { tag, q, idx };
    })
    .filter((entry) => entry.tag && entry.tag !== "*" && entry.q > 0)
    .sort((a, b) => b.q - a.q || a.idx - b.idx);
  for (const entry of weighted) {
    const matched = matchLocaleTag(entry.tag);
    if (matched) return matched;
  }
  return fallback;
}

/** Reads preferred system language tags from the browser (`navigator.languages`) or Node env (`RAMULUS_LOCALE`, `LC_ALL`, `LC_MESSAGES`, `LANG`). */
export function getSystemLanguages(envOverride?: Record<string, string | undefined>): readonly string[] {
  if (!envOverride && typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
      return navigator.languages.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
    }
    if (typeof navigator.language === "string" && navigator.language.trim().length > 0) {
      return [navigator.language];
    }
  }
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const env = envOverride ?? proc?.env;
  if (env) {
    const candidates = [env.RAMULUS_LOCALE, env.LC_ALL, env.LC_MESSAGES, env.LANG].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    if (candidates.length > 0) return candidates;
  }
  return [];
}

/** Resolves a user locale preference (`"system"` or concrete `Locale`) into a concrete supported `Locale`. */
export function resolveLocalePreference(
  pref: unknown,
  preferred?: readonly string[],
  fallback: Locale = DEFAULT_LOCALE,
): Locale {
  if (isLocale(pref)) return pref;
  if (typeof pref === "string" && pref !== "system") {
    const matched = matchLocaleTag(pref);
    if (matched) return matched;
  }
  return negotiateLocale(preferred ?? getSystemLanguages(), fallback);
}

/**
 * Resolves the user's saved locale synchronously (matching ui-store's persisted `{ state: { prefs } }`
 * and legacy `{ prefs }` shapes, plus `"system"` OS negotiation) without loading any catalog.
 */
export function resolveSavedLocale(storageKey = "ramulus.workbench.v1", preferred?: readonly string[]): Locale {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(storageKey) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as {
        state?: { prefs?: { locale?: unknown } };
        prefs?: { locale?: unknown };
      };
      const saved = parsed?.state?.prefs?.locale ?? parsed?.prefs?.locale;
      if (isLocale(saved)) return saved;
      if (saved === "system") return negotiateLocale(preferred ?? getSystemLanguages());
    }
  } catch {
    // Ignore restricted/corrupted storage.
  }
  return negotiateLocale(preferred ?? getSystemLanguages());
}
