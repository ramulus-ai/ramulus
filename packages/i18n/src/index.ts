// Public entry for @ramulus/i18n. Responsibilities and boundaries: ../README.md
// i18next with ICU message syntax. Catalogs are flat (keys contain dots; no key nesting).
// Production shells import `@ramulus/i18n/runtime` to lazy-load only the active locale chunk.
// This entry statically registers the core `zh-CN` and `en` test catalogs to keep Vitest workers fast;
// import `@ramulus/i18n/all` (or `await loadCatalog(locale)`) when all 10 catalogs are needed synchronously.
import { en } from "./catalogs/en.ts";
import { zhCN } from "./catalogs/zh-CN.ts";
import {
  type Catalog,
  compareLocale,
  createI18nAsync,
  createLazyI18n,
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  formatCountdown,
  formatDate,
  formatDateTime,
  formatList,
  formatNumber,
  formatRelativeShort,
  formatTime,
  GENERIC_LANGUAGE_SEARCH_KEYWORDS,
  getLoadedCatalog,
  getLocaleMeta,
  getSystemLanguages,
  hasLoadedCatalog,
  type I18n,
  isCjkLocale,
  isLocale,
  isLocalePreference,
  joinLocalizedClauses,
  LANGUAGE_SEARCH_KEYWORDS,
  LOCALE_META,
  LOCALE_META_LIST,
  LOCALE_PREFERENCES,
  LOCALES,
  type Locale,
  type LocaleDirection,
  type LocaleMeta,
  type LocalePreference,
  type LocaleScript,
  loadCatalog,
  type MessageKey,
  type MessageValues,
  matchLocaleTag,
  negotiateAcceptLanguage,
  negotiateLocale,
  normalizeLanguageTag,
  parseLocalePreferenceInput,
  registerCatalog,
  resolveLocalePreference,
  resolveSavedLocale,
  translate,
  translateLoaded,
} from "./runtime.ts";

registerCatalog("zh-CN", zhCN);
registerCatalog("en", en);

export {
  type Catalog,
  compareLocale,
  createI18nAsync,
  createLazyI18n,
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  formatCountdown,
  formatDate,
  formatDateTime,
  formatList,
  formatNumber,
  formatRelativeShort,
  formatTime,
  GENERIC_LANGUAGE_SEARCH_KEYWORDS,
  getLoadedCatalog,
  getLocaleMeta,
  getSystemLanguages,
  hasLoadedCatalog,
  type I18n,
  isCjkLocale,
  isLocale,
  isLocalePreference,
  joinLocalizedClauses,
  LANGUAGE_SEARCH_KEYWORDS,
  LOCALE_META,
  LOCALE_META_LIST,
  LOCALE_PREFERENCES,
  LOCALES,
  type Locale,
  type LocaleDirection,
  type LocaleMeta,
  type LocalePreference,
  type LocaleScript,
  loadCatalog,
  type MessageKey,
  type MessageValues,
  matchLocaleTag,
  negotiateAcceptLanguage,
  negotiateLocale,
  normalizeLanguageTag,
  parseLocalePreferenceInput,
  registerCatalog,
  resolveLocalePreference,
  resolveSavedLocale,
  translate,
  translateLoaded,
};

export const catalogs: Readonly<Record<"zh-CN" | "en", Catalog>> = {
  "zh-CN": zhCN,
  en,
};

/** Creates an initialized, synchronous i18next instance with the ICU formatter and all registered catalogs. */
export function createI18n(locale: Locale = DEFAULT_LOCALE): I18n {
  return createLazyI18n(locale);
}

let defaultI18nInstance: I18n | null = null;
function getDefaultI18n(): I18n {
  if (!defaultI18nInstance) defaultI18nInstance = createI18n();
  return defaultI18nInstance;
}

/** Shared default instance, lazily initialized on first access so shells using createI18n() avoid double init. */
export const i18n: I18n = new Proxy({} as I18n, {
  get(_target, prop, receiver) {
    const inst = getDefaultI18n();
    const val = Reflect.get(inst, prop, receiver);
    return typeof val === "function" ? val.bind(inst) : val;
  },
  set(_target, prop, value) {
    return Reflect.set(getDefaultI18n(), prop, value);
  },
});
