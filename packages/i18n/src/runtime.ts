// Lazy-catalog runtime entry for @ramulus/i18n.
// Imports zero locale catalogs statically so Desktop, Mobile, and Web shells load only the active locale chunk at boot.
import i18next, { type i18n as I18n } from "i18next";
import ICU from "i18next-icu";
import type { zhCN } from "./catalogs/zh-CN.ts";
import {
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  getSystemLanguages,
  isCjkLocale,
  isLocale,
  isLocalePreference,
  LOCALE_PREFERENCES,
  LOCALES,
  type Locale,
  type LocaleDirection,
  type LocalePreference,
  type LocaleScript,
  matchLocaleTag,
  negotiateAcceptLanguage,
  negotiateLocale,
  normalizeLanguageTag,
  parseLocalePreferenceInput,
  resolveLocalePreference,
  resolveSavedLocale,
} from "./locales.ts";

export type { I18n, Locale, LocaleDirection, LocalePreference, LocaleScript };
export {
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  getSystemLanguages,
  isCjkLocale,
  isLocale,
  isLocalePreference,
  LOCALE_PREFERENCES,
  LOCALES,
  matchLocaleTag,
  negotiateAcceptLanguage,
  negotiateLocale,
  normalizeLanguageTag,
  parseLocalePreferenceInput,
  resolveLocalePreference,
  resolveSavedLocale,
};
export type MessageKey = keyof typeof zhCN;
export type Catalog = Record<MessageKey, string>;
export type MessageValues = Record<string, string | number | boolean | null | undefined>;

type BindingLabel<K extends string> =
  Extract<MessageKey, `accountAction.conflict.${K}.${string}`> extends `accountAction.conflict.${K}.${infer Label}`
    ? Label
    : never;

/** The CLI and Workbench render the same closed vocabulary, including same-kind replacements. */
export function bindingConflictText(
  t: (key: MessageKey, values?: MessageValues) => string,
  detail: {
    reason: "revision" | "version";
    baseline: "preview" | "revision" | "unknown";
    changes: readonly {
      field: BindingLabel<"field">;
      before: BindingLabel<"state">;
      current: BindingLabel<"state">;
    }[];
  },
) {
  const title = t(`accountAction.conflict.${detail.reason}`);
  const header =
    detail.baseline === "unknown"
      ? t("accountAction.conflict.unknown")
      : detail.changes.length
        ? t(`accountAction.conflict.${detail.baseline}Header`)
        : t("accountAction.conflict.noItems");
  const rows = detail.changes.map(({ field, before, current }) =>
    t(before === current ? "accountAction.conflict.changed" : "accountAction.conflict.row", {
      field: t(`accountAction.conflict.field.${field}`),
      before: t(`accountAction.conflict.state.${before}`),
      current: t(`accountAction.conflict.state.${current}`),
    }),
  );
  return { title, lines: [header, ...rows, t("accountAction.conflict.again")] };
}

export interface LocaleMeta {
  /** Canonical BCP-47 locale tag used across Ramulus. */
  readonly code: Locale;
  /** Native language name in its own script (autonym), e.g. "日本語", "简体中文", "Deutsch". */
  readonly autonym: string;
  /** Compact chip/pill label (2–4 glyphs), e.g. "简中", "繁中", "EN", "日本語", "한국어", "ES". */
  readonly shortLabel: string;
  /** English exonym for deterministic fallback and cross-language search. */
  readonly englishName: string;
  /** Catalog key for the localized exonym in the currently active UI language. */
  readonly nameKey: MessageKey;
  /** Text direction (`"ltr"` for all current locales). */
  readonly dir: LocaleDirection;
  /** Primary script family used for script-accurate font stacks. */
  readonly script: LocaleScript;
  /** Ordered catalog fallback chain when a key is absent from the active locale. */
  readonly fallbackChain: readonly Locale[];
  /** Multilingual search aliases (autonyms, exonyms, BCP-47 tags, romanizations). */
  readonly searchAliases: readonly string[];
}

export const LOCALE_META: Readonly<Record<Locale, LocaleMeta>> = {
  "zh-CN": {
    code: "zh-CN",
    autonym: "简体中文",
    shortLabel: "简中",
    englishName: "Simplified Chinese",
    nameKey: "locale.name.zh-CN",
    dir: "ltr",
    script: "hans",
    fallbackChain: ["zh-CN", "en"],
    searchAliases: [
      "zh",
      "zh-cn",
      "zh-hans",
      "zh-sg",
      "chinese",
      "simplified chinese",
      "mandarin",
      "简体中文",
      "中文",
      "汉语",
      "簡體中文",
      "中国語",
      "중국어",
      "chino",
      "chinois",
      "chinesisch",
      "chinês",
      "китайский",
    ],
  },
  "zh-TW": {
    code: "zh-TW",
    autonym: "繁體中文",
    shortLabel: "繁中",
    englishName: "Traditional Chinese",
    nameKey: "locale.name.zh-TW",
    dir: "ltr",
    script: "hant",
    fallbackChain: ["zh-TW", "zh-CN", "en"],
    searchAliases: [
      "zh-tw",
      "zh-hk",
      "zh-mo",
      "zh-hant",
      "traditional chinese",
      "taiwan",
      "hong kong",
      "繁體中文",
      "繁体中文",
      "正體中文",
      "台湾",
      "香港",
      "繁体",
      "번체",
      "chino tradicional",
      "chinois traditionnel",
      "traditionelles chinesisch",
      "chinês tradicional",
      "традиционный китайский",
    ],
  },
  en: {
    code: "en",
    autonym: "English",
    shortLabel: "EN",
    englishName: "English",
    nameKey: "locale.name.en",
    dir: "ltr",
    script: "latin",
    fallbackChain: ["en"],
    searchAliases: [
      "en",
      "en-us",
      "en-gb",
      "english",
      "英语",
      "英文",
      "英語",
      "영어",
      "inglés",
      "ingles",
      "anglais",
      "englisch",
      "inglês",
      "английский",
    ],
  },
  ja: {
    code: "ja",
    autonym: "日本語",
    shortLabel: "日",
    englishName: "Japanese",
    nameKey: "locale.name.ja",
    dir: "ltr",
    script: "jpan",
    fallbackChain: ["ja", "en"],
    searchAliases: [
      "ja",
      "ja-jp",
      "jp",
      "japanese",
      "nihongo",
      "日本語",
      "日语",
      "日文",
      "日語",
      "일본어",
      "japonés",
      "japones",
      "japonais",
      "japanisch",
      "japonês",
      "японский",
    ],
  },
  ko: {
    code: "ko",
    autonym: "한국어",
    shortLabel: "한",
    englishName: "Korean",
    nameKey: "locale.name.ko",
    dir: "ltr",
    script: "kore",
    fallbackChain: ["ko", "en"],
    searchAliases: [
      "ko",
      "ko-kr",
      "kr",
      "korean",
      "hangul",
      "한국어",
      "韩语",
      "韩文",
      "韓語",
      "韓国語",
      "coreano",
      "coréen",
      "coreen",
      "koreanisch",
      "корейский",
    ],
  },
  es: {
    code: "es",
    autonym: "Español",
    shortLabel: "ES",
    englishName: "Spanish",
    nameKey: "locale.name.es",
    dir: "ltr",
    script: "latin",
    fallbackChain: ["es", "en"],
    searchAliases: [
      "es",
      "es-es",
      "es-mx",
      "es-419",
      "spanish",
      "español",
      "espanol",
      "castellano",
      "西班牙语",
      "西班牙語",
      "スペイン語",
      "스페인어",
      "espagnol",
      "spanisch",
      "espanhol",
      "испанский",
    ],
  },
  fr: {
    code: "fr",
    autonym: "Français",
    shortLabel: "FR",
    englishName: "French",
    nameKey: "locale.name.fr",
    dir: "ltr",
    script: "latin",
    fallbackChain: ["fr", "en"],
    searchAliases: [
      "fr",
      "fr-fr",
      "fr-ca",
      "french",
      "français",
      "francais",
      "法语",
      "法文",
      "法語",
      "フランス語",
      "프랑스어",
      "francés",
      "frances",
      "französisch",
      "franzosisch",
      "francês",
      "французский",
    ],
  },
  de: {
    code: "de",
    autonym: "Deutsch",
    shortLabel: "DE",
    englishName: "German",
    nameKey: "locale.name.de",
    dir: "ltr",
    script: "latin",
    fallbackChain: ["de", "en"],
    searchAliases: [
      "de",
      "de-de",
      "de-at",
      "de-ch",
      "german",
      "deutsch",
      "德语",
      "德文",
      "德語",
      "ドイツ語",
      "독일어",
      "alemán",
      "aleman",
      "allemand",
      "alemão",
      "alemao",
      "немецкий",
    ],
  },
  "pt-BR": {
    code: "pt-BR",
    autonym: "Português (Brasil)",
    shortLabel: "PT",
    englishName: "Portuguese (Brazil)",
    nameKey: "locale.name.pt-BR",
    dir: "ltr",
    script: "latin",
    fallbackChain: ["pt-BR", "en"],
    searchAliases: [
      "pt",
      "pt-br",
      "pt-pt",
      "portuguese",
      "português",
      "portugues",
      "brasil",
      "brazil",
      "葡萄牙语",
      "葡萄牙語",
      "ポルトガル語",
      "포르투갈어",
      "portugués",
      "portugais",
      "portugiesisch",
      "португальский",
    ],
  },
  ru: {
    code: "ru",
    autonym: "Русский",
    shortLabel: "RU",
    englishName: "Russian",
    nameKey: "locale.name.ru",
    dir: "ltr",
    script: "cyrl",
    fallbackChain: ["ru", "en"],
    searchAliases: [
      "ru",
      "ru-ru",
      "russian",
      "русский",
      "russkiy",
      "俄语",
      "俄文",
      "俄語",
      "ロシア語",
      "러시아어",
      "ruso",
      "russe",
      "russisch",
      "russo",
    ],
  },
};

export const LOCALE_META_LIST: readonly LocaleMeta[] = LOCALES.map((code) => LOCALE_META[code]);

/** Generic multilingual words meaning "language" (excluding specific language names so queries like "日本語" narrow to 1 hit). */
export const GENERIC_LANGUAGE_SEARCH_KEYWORDS: readonly string[] = [
  "language",
  "locale",
  "lang",
  "i18n",
  "语言",
  "語言",
  "界面语言",
  "言語",
  "언어",
  "idioma",
  "langue",
  "sprache",
  "язык",
];

/** Cross-language search keywords for finding language controls regardless of the current UI language. */
export const LANGUAGE_SEARCH_KEYWORDS: readonly string[] = [
  ...GENERIC_LANGUAGE_SEARCH_KEYWORDS,
  "system",
  "auto",
  "中英文",
  "跟随系统",
  "跟隨系統",
  ...LOCALES,
  ...LOCALE_META_LIST.flatMap((m) => [m.autonym, m.englishName]),
];

export function getLocaleMeta(locale: Locale): LocaleMeta {
  return LOCALE_META[locale] ?? LOCALE_META[DEFAULT_LOCALE];
}

const loadedCatalogs: Partial<Record<Locale, Catalog>> = {};
const pendingCatalogs: Partial<Record<Locale, Promise<Catalog>>> = {};

const listFormatterCache = new Map<string, Intl.ListFormat | null>();

function getListFormatter(
  locale: Locale,
  type: "conjunction" | "disjunction" | "unit",
  style: "long" | "short" | "narrow",
) {
  const key = `${locale}:${type}:${style}`;
  if (listFormatterCache.has(key)) return listFormatterCache.get(key) ?? null;
  let fmt: Intl.ListFormat | null = null;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.ListFormat === "function") {
      fmt = new Intl.ListFormat(locale, { type, style });
    }
  } catch {
    fmt = null;
  }
  listFormatterCache.set(key, fmt);
  return fmt;
}

const LIST_DISJUNCTION_FALLBACK: Readonly<Record<Locale, string>> = {
  "zh-CN": "或",
  "zh-TW": "或",
  en: " or ",
  ja: "または",
  ko: " 또는 ",
  es: " o ",
  fr: " ou ",
  de: " oder ",
  "pt-BR": " ou ",
  ru: " или ",
};

/** Formats a list of items using locale-appropriate punctuation (e.g. `A、B、C` in zh-CN/zh-TW/ja, `A, B, C` in en). */
export function formatList(
  items: readonly string[],
  locale: Locale,
  options?: { type?: "conjunction" | "disjunction" | "unit"; style?: "long" | "short" | "narrow" },
): string {
  const clean = items.filter((item) => item.length > 0);
  if (clean.length === 0) return "";
  if (clean.length === 1) return clean[0] ?? "";
  const type = options?.type ?? "conjunction";
  const style = options?.style ?? "narrow";
  const fmt = getListFormatter(locale, type, style);
  if (fmt) return fmt.format(clean);
  if (type === "disjunction") return clean.join(LIST_DISJUNCTION_FALLBACK[locale] ?? " or ");
  if (locale === "zh-CN" || locale === "zh-TW" || locale === "ja") return clean.join("、");
  return clean.join(", ");
}

/** Joins prose/aria clauses using locale-appropriate comma or semicolon separators. */
export function joinLocalizedClauses(
  parts: readonly (string | null | undefined | false)[],
  locale: Locale,
  separator: "comma" | "semicolon" = "comma",
): string {
  const clean = parts.filter((p): p is string => typeof p === "string" && p.length > 0);
  if (clean.length <= 1) return clean[0] ?? "";
  if (locale === "zh-CN" || locale === "zh-TW") {
    return clean.join(separator === "semicolon" ? "；" : "，");
  }
  if (locale === "ja") {
    return clean.join(separator === "semicolon" ? "；" : "、");
  }
  return clean.join(separator === "semicolon" ? "; " : ", ");
}

/** Formats a date/time value using the active app locale instead of the browser default. */
export function formatDateTime(value: number | Date, locale: Locale, options?: Intl.DateTimeFormatOptions): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(locale, options);
}

/** Formats a time value using the active app locale instead of the browser default. */
export function formatTime(value: number | Date, locale: Locale, options?: Intl.DateTimeFormatOptions): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(locale, options);
}

/** Formats a date value using the active app locale instead of the browser default. */
export function formatDate(value: number | Date, locale: Locale, options?: Intl.DateTimeFormatOptions): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(locale, options);
}

/** Formats a numeric value using the active app locale. */
export function formatNumber(value: number, locale: Locale, options?: Intl.NumberFormatOptions): string {
  return value.toLocaleString(locale, options);
}

interface RelativeShortCopy {
  readonly now: string;
  readonly min: (n: number) => string;
  readonly hr: (n: number) => string;
  readonly day: (n: number) => string;
}

const RELATIVE_SHORT_COPY: Readonly<Record<Locale, RelativeShortCopy>> = {
  "zh-CN": { now: "刚刚", min: (n) => `${n} 分钟前`, hr: (n) => `${n} 小时前`, day: (n) => `${n} 天前` },
  "zh-TW": { now: "剛剛", min: (n) => `${n} 分鐘前`, hr: (n) => `${n} 小時前`, day: (n) => `${n} 天前` },
  en: { now: "Just now", min: (n) => `${n}m`, hr: (n) => `${n}h`, day: (n) => `${n}d` },
  ja: { now: "たった今", min: (n) => `${n}分前`, hr: (n) => `${n}時間前`, day: (n) => `${n}日前` },
  ko: { now: "방금", min: (n) => `${n}분 전`, hr: (n) => `${n}시간 전`, day: (n) => `${n}일 전` },
  es: { now: "Ahora", min: (n) => `${n} min`, hr: (n) => `${n} h`, day: (n) => `${n} d` },
  fr: { now: "À l’instant", min: (n) => `${n} min`, hr: (n) => `${n} h`, day: (n) => `${n} j` },
  de: { now: "Gerade eben", min: (n) => `${n} Min.`, hr: (n) => `${n} Std.`, day: (n) => `${n} T.` },
  "pt-BR": { now: "Agora", min: (n) => `${n} min`, hr: (n) => `${n} h`, day: (n) => `${n} d` },
  ru: { now: "Только что", min: (n) => `${n} мин`, hr: (n) => `${n} ч`, day: (n) => `${n} д` },
};

/** Formats a compact relative timestamp across all supported locales. */
export function formatRelativeShort(ts: number, locale: Locale, now = Date.now()): string {
  const copy = RELATIVE_SHORT_COPY[locale] ?? RELATIVE_SHORT_COPY[DEFAULT_LOCALE];
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return copy.now;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return copy.min(diffMin);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return copy.hr(diffHr);
  const diffDay = Math.floor(diffHr / 24);
  return copy.day(diffDay);
}

interface CountdownCopy {
  readonly minOnly: (m: number) => string;
  readonly hrOnly: (h: number) => string;
  readonly hrMin: (h: number, m: number) => string;
}

const COUNTDOWN_COPY: Readonly<Record<Locale, CountdownCopy>> = {
  "zh-CN": { minOnly: (m) => `${m} 分钟`, hrOnly: (h) => `${h} 小时`, hrMin: (h, m) => `${h} 小时 ${m} 分` },
  "zh-TW": { minOnly: (m) => `${m} 分鐘`, hrOnly: (h) => `${h} 小時`, hrMin: (h, m) => `${h} 小時 ${m} 分` },
  en: { minOnly: (m) => `${m}m`, hrOnly: (h) => `${h}h`, hrMin: (h, m) => `${h}h ${m}m` },
  ja: { minOnly: (m) => `${m}分`, hrOnly: (h) => `${h}時間`, hrMin: (h, m) => `${h}時間${m}分` },
  ko: { minOnly: (m) => `${m}분`, hrOnly: (h) => `${h}시간`, hrMin: (h, m) => `${h}시간 ${m}분` },
  es: { minOnly: (m) => `${m} min`, hrOnly: (h) => `${h} h`, hrMin: (h, m) => `${h} h ${m} min` },
  fr: { minOnly: (m) => `${m} min`, hrOnly: (h) => `${h} h`, hrMin: (h, m) => `${h} h ${m} min` },
  de: { minOnly: (m) => `${m} Min.`, hrOnly: (h) => `${h} Std.`, hrMin: (h, m) => `${h} Std. ${m} Min.` },
  "pt-BR": { minOnly: (m) => `${m} min`, hrOnly: (h) => `${h} h`, hrMin: (h, m) => `${h} h ${m} min` },
  ru: { minOnly: (m) => `${m} мин`, hrOnly: (h) => `${h} ч`, hrMin: (h, m) => `${h} ч ${m} мин` },
};

/** Formats a countdown duration in milliseconds across all supported locales. */
export function formatCountdown(ms: number, locale: Locale): string {
  const copy = COUNTDOWN_COPY[locale] ?? COUNTDOWN_COPY[DEFAULT_LOCALE];
  const totalMin = Math.max(1, Math.ceil(ms / 60_000));
  if (totalMin < 60) return copy.minOnly(totalMin);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? copy.hrMin(hrs, mins) : copy.hrOnly(hrs);
}

/** Locale-aware string comparison for user-facing alphabetical sorting. */
export function compareLocale(a: string, b: string, locale: Locale, options?: Intl.CollatorOptions): number {
  return a.localeCompare(b, locale, options);
}

/** Registers an already-loaded catalog in the shared runtime cache. */
export function registerCatalog(locale: Locale, catalog: Catalog): void {
  loadedCatalogs[locale] = catalog;
}

/** Returns a synchronously available catalog if already loaded. */
export function getLoadedCatalog(locale: Locale): Catalog | undefined {
  return loadedCatalogs[locale];
}

/** Returns true when a locale's catalog chunk is already resident in memory. */
export function hasLoadedCatalog(locale: Locale): boolean {
  return Boolean(loadedCatalogs[locale]);
}

function importLocaleCatalog(locale: Locale): Promise<Catalog> {
  switch (locale) {
    case "zh-CN":
      return import("./catalogs/zh-CN.ts").then((mod) => mod.zhCN);
    case "zh-TW":
      return import("./catalogs/zh-TW.ts").then((mod) => mod.zhTW);
    case "en":
      return import("./catalogs/en.ts").then((mod) => mod.en);
    case "ja":
      return import("./catalogs/ja.ts").then((mod) => mod.ja);
    case "ko":
      return import("./catalogs/ko.ts").then((mod) => mod.ko);
    case "es":
      return import("./catalogs/es.ts").then((mod) => mod.es);
    case "fr":
      return import("./catalogs/fr.ts").then((mod) => mod.fr);
    case "de":
      return import("./catalogs/de.ts").then((mod) => mod.de);
    case "pt-BR":
      return import("./catalogs/pt-BR.ts").then((mod) => mod.ptBR);
    case "ru":
      return import("./catalogs/ru.ts").then((mod) => mod.ru);
  }
}

/** Dynamically loads a single locale catalog chunk on demand (cached and single-flight deduplicated). */
export function loadCatalog(locale: Locale): Promise<Catalog> {
  const cached = loadedCatalogs[locale];
  if (cached) return Promise.resolve(cached);
  const inflight = pendingCatalogs[locale];
  if (inflight) return inflight;
  const loader = importLocaleCatalog(locale).then((catalog) => {
    loadedCatalogs[locale] = catalog;
    return catalog;
  });
  const tracked = loader.finally(() => {
    if (pendingCatalogs[locale] === tracked) delete pendingCatalogs[locale];
  });
  pendingCatalogs[locale] = tracked;
  return tracked;
}

const SIMPLE_PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g;

function interpolateSimple(template: string, values?: MessageValues): string {
  if (!values) return template;
  return template.replace(SIMPLE_PLACEHOLDER_RE, (match, name: string) => {
    const v = values[name];
    return v === undefined || v === null ? match : String(v);
  });
}

/** Translates a key using whichever catalogs are already loaded in memory, walking the locale's fallback chain. */
export function translateLoaded(locale: Locale, key: MessageKey, values?: MessageValues): string {
  const chain = getLocaleMeta(locale).fallbackChain;
  for (const candidate of chain) {
    const template = loadedCatalogs[candidate]?.[key];
    if (typeof template === "string") return interpolateSimple(template, values);
  }
  const fallback = loadedCatalogs[DEFAULT_LOCALE]?.[key] ?? loadedCatalogs["zh-CN"]?.[key];
  if (typeof fallback !== "string") return key;
  return interpolateSimple(fallback, values);
}

/**
 * Creates an i18next instance using only already-loaded catalogs and loads the requested or switched
 * locale chunk dynamically on demand so unused locales are never parsed at cold start.
 */
export function createLazyI18n(locale: Locale = DEFAULT_LOCALE): I18n {
  const resources: Record<string, { translation: Catalog }> = {};
  for (const loc of LOCALES) {
    const cat = loadedCatalogs[loc];
    if (cat) resources[loc] = { translation: cat };
  }
  const instance = i18next.createInstance();
  instance.use(ICU);
  void instance.init({
    lng: locale,
    fallbackLng: {
      "zh-TW": ["zh-CN", "en"],
      default: [DEFAULT_LOCALE],
    },
    supportedLngs: [...LOCALES],
    resources,
    keySeparator: false,
    nsSeparator: false,
    interpolation: { escapeValue: false },
    initAsync: false,
    returnNull: false,
  });

  let switchSeq = 0;
  const baseChangeLanguage = instance.changeLanguage.bind(instance);
  instance.changeLanguage = ((lng?: string, callback?: Parameters<I18n["changeLanguage"]>[1]) => {
    const seq = ++switchSeq;
    if (isLocale(lng) && !instance.hasResourceBundle(lng, "translation")) {
      const cached = loadedCatalogs[lng];
      if (cached) {
        instance.addResourceBundle(lng, "translation", cached, true, true);
        return baseChangeLanguage(lng, callback);
      }
      return loadCatalog(lng).then((catalog) => {
        instance.addResourceBundle(lng, "translation", catalog, true, true);
        if (seq !== switchSeq) {
          const noopT = instance.t;
          callback?.(null, noopT);
          return noopT;
        }
        return baseChangeLanguage(lng, callback);
      });
    }
    return baseChangeLanguage(lng, callback);
  }) as I18n["changeLanguage"];

  if (!loadedCatalogs[locale]) {
    void loadCatalog(locale)
      .then((catalog) => {
        if (!instance.hasResourceBundle(locale, "translation")) {
          instance.addResourceBundle(locale, "translation", catalog, true, true);
        }
        if (instance.language === locale) {
          instance.emit("languageChanged", locale);
        }
      })
      .catch(() => {});
  }

  return instance;
}

/** Loads only the target locale catalog chunk and returns a synchronously populated i18next instance. */
export async function createI18nAsync(locale: Locale = DEFAULT_LOCALE): Promise<I18n> {
  await loadCatalog(locale);
  return createLazyI18n(locale);
}

/** Fast-path translation avoiding i18next-icu IntlMessageFormat AST compilation for plain strings & simple `{var}` templates. */
function fastTranslate(instance: I18n, key: string, values?: MessageValues): string | null {
  const lng: Locale = isLocale(instance.language) ? instance.language : DEFAULT_LOCALE;
  let raw: unknown;
  for (const candidate of getLocaleMeta(lng).fallbackChain) {
    raw = instance.getResource(candidate, "translation", key);
    if (typeof raw === "string") break;
  }
  if (typeof raw !== "string") return null;
  const openBrace = raw.indexOf("{");
  if (openBrace === -1 && !raw.includes("'")) {
    return raw;
  }
  if (openBrace !== -1 && values && !raw.includes("'") && !raw.includes(",")) {
    let fallback = false;
    const formatted = raw.replace(SIMPLE_PLACEHOLDER_RE, (_m, name: string) => {
      const v = values[name];
      if (v === undefined || v === null) {
        fallback = true;
        return "";
      }
      return String(v);
    });
    if (!fallback && !formatted.includes("{") && !formatted.includes("}")) {
      return formatted;
    }
  }
  return null;
}

/** Formats a message with a given instance; unknown keys fall back to the key itself. */
export function translate(instance: I18n, key: MessageKey, values?: MessageValues): string {
  const fast = fastTranslate(instance, key, values);
  if (fast !== null) return fast;
  const t = instance.t as unknown as (key: string, options: object) => string;
  return t(key, values ?? {});
}
