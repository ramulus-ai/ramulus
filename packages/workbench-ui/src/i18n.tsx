// React binding for @ramulus/i18n: re-renders on language change, OS language change, and lazy locale catalog hydration.
import {
  DEFAULT_LOCALE,
  type I18n,
  isLocale,
  type Locale,
  type LocalePreference,
  type MessageKey,
  type MessageValues,
  resolveLocalePreference,
  translate,
} from "@ramulus/i18n/runtime";
import { createContext, type ReactNode, useCallback, useContext, useSyncExternalStore } from "react";

export type T = (key: MessageKey, values?: MessageValues) => string;

const I18nContext = createContext<I18n | null>(null);

export function I18nProvider({ i18n, children }: { i18n: I18n; children: ReactNode }) {
  return <I18nContext.Provider value={i18n}>{children}</I18nContext.Provider>;
}

function useI18n(): I18n {
  const i18n = useContext(I18nContext);
  if (!i18n) throw new Error("I18nProvider missing");
  return i18n;
}

const NOOP_UNSUB = () => {};

function localeSnap(i18n: I18n): Locale {
  return isLocale(i18n.language) ? i18n.language : DEFAULT_LOCALE;
}

function localeBundleSnap(i18n: I18n): string {
  const lng = localeSnap(i18n);
  return `${lng}:${i18n.hasResourceBundle(lng, "translation") ? "1" : "0"}`;
}

function subscribeSystemLanguage(cb: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return NOOP_UNSUB;
  window.addEventListener("languagechange", cb);
  return () => window.removeEventListener("languagechange", cb);
}

function getSystemLocaleSnap(): Locale {
  return resolveLocalePreference("system");
}

/** Reactively resolves the system/browser language, updating live on browser `languagechange` events. */
export function useSystemLocale(): Locale {
  return useSyncExternalStore(subscribeSystemLanguage, getSystemLocaleSnap, () => DEFAULT_LOCALE);
}

/** Reactively resolves a `LocalePreference` (`"system" | "zh-CN" | "en"`) into the concrete `Locale`. */
export function useResolvedLocale(pref: LocalePreference): Locale {
  const sys = useSystemLocale();
  return pref === "system" ? sys : pref;
}

export function useLocale(): Locale {
  const i18n = useI18n();
  const subscribe = useCallback(
    (cb: () => void) => {
      i18n.on("languageChanged", cb);
      return () => i18n.off("languageChanged", cb);
    },
    [i18n],
  );
  const getSnapshot = useCallback((): Locale => localeSnap(i18n), [i18n]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useT(): T {
  const i18n = useI18n();
  const subscribe = useCallback(
    (cb: () => void) => {
      i18n.on("languageChanged", cb);
      return () => i18n.off("languageChanged", cb);
    },
    [i18n],
  );
  const getSnapshot = useCallback((): string => localeBundleSnap(i18n), [i18n]);
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useCallback<T>(
    (key, values) => {
      void snap;
      return translate(i18n, key, values);
    },
    [i18n, snap],
  );
}

/** Optional translator that returns null when rendered outside I18nProvider (e.g. isolated tests). */
export function useOptionalT(): T | null {
  const i18n = useContext(I18nContext);
  const subscribe = useCallback(
    (cb: () => void) => {
      if (!i18n) return NOOP_UNSUB;
      i18n.on("languageChanged", cb);
      return () => i18n.off("languageChanged", cb);
    },
    [i18n],
  );
  const getSnapshot = useCallback((): string => (i18n ? localeBundleSnap(i18n) : ""), [i18n]);
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const fn = useCallback<T>(
    (key, values) => {
      void snap;
      return i18n ? translate(i18n, key, values) : key;
    },
    [i18n, snap],
  );
  return i18n ? fn : null;
}
