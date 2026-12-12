// Development & fixture-only URL query parameter overrides for automated acceptance runs.
// Lets isolated Dev H5 (`import.meta.env.DEV`) and `fixtures.html` jump directly to a target
// state (`?skipOnboarding=1&appearance=dark&locale=en&palette=iris`) without manual clicks or
// localStorage hacks, while remaining completely inert in production Web/H5 builds.

import { type LocalePreference, parseLocalePreferenceInput } from "@ramulus/i18n/runtime";

export type DevBootAppearance = "light" | "dark" | "system";
export type DevBootLocale = LocalePreference;
export type DevBootPalette = "ramulus" | "paper" | "rose" | "iris" | "slate" | "neutral";

export interface DevBootOverrides {
  skipOnboarding: boolean;
  appearance: DevBootAppearance | null;
  locale: DevBootLocale | null;
  palette: DevBootPalette | null;
}

const VALID_APPEARANCES = new Set<string>(["light", "dark", "system"]);
const VALID_PALETTES = new Set<string>(["ramulus", "paper", "rose", "iris", "slate", "neutral"]);

function isTruthyFlag(value: string | null): boolean {
  if (value === null) return false;
  const norm = value.trim().toLowerCase();
  return norm === "" || norm === "1" || norm === "true" || norm === "yes";
}

function normalizeLocale(raw: string | null): DevBootLocale | null {
  return parseLocalePreferenceInput(raw);
}

export function parseDevBootParams(search: string): DevBootOverrides {
  const params = new URLSearchParams(search);
  const skipOnboarding =
    (params.has("skipOnboarding") && isTruthyFlag(params.get("skipOnboarding"))) ||
    (params.has("onboarded") && isTruthyFlag(params.get("onboarded")));

  const rawAppearance = params.get("appearance")?.trim().toLowerCase() ?? null;
  const appearance =
    rawAppearance && VALID_APPEARANCES.has(rawAppearance) ? (rawAppearance as DevBootAppearance) : null;

  const locale = normalizeLocale(params.get("locale"));

  const rawPalette = params.get("palette")?.trim().toLowerCase() ?? null;
  const palette = rawPalette && VALID_PALETTES.has(rawPalette) ? (rawPalette as DevBootPalette) : null;

  return { skipOnboarding, appearance, locale, palette };
}

export function hasAnyDevBootOverride(overrides: DevBootOverrides): boolean {
  return Boolean(overrides.skipOnboarding || overrides.appearance || overrides.locale || overrides.palette);
}

export function applyDevBootParams(
  search: string,
  storageKey: string | null,
  options: {
    enabled: boolean;
    storage?: Pick<Storage, "getItem" | "setItem"> | null;
  },
): DevBootOverrides {
  if (!options.enabled) {
    return { skipOnboarding: false, appearance: null, locale: null, palette: null };
  }
  const overrides = parseDevBootParams(search);
  if (!storageKey || !hasAnyDevBootOverride(overrides)) return overrides;

  const storage = options.storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!storage) return overrides;

  try {
    const raw = storage.getItem(storageKey);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    const root: Record<string, unknown> =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
    const existingState =
      root.state && typeof root.state === "object" && !Array.isArray(root.state)
        ? { ...(root.state as Record<string, unknown>) }
        : { ...root };
    const existingPrefs =
      existingState.prefs && typeof existingState.prefs === "object" && !Array.isArray(existingState.prefs)
        ? { ...(existingState.prefs as Record<string, unknown>) }
        : {};

    if (overrides.skipOnboarding) existingState.onboarded = true;
    if (overrides.appearance) existingPrefs.appearance = overrides.appearance;
    if (overrides.locale) existingPrefs.locale = overrides.locale;
    if (overrides.palette) existingPrefs.palette = overrides.palette;

    existingState.prefs = existingPrefs;
    storage.setItem(storageKey, JSON.stringify({ state: existingState }));
  } catch {
    // Ignore restricted/corrupted storage.
  }

  return overrides;
}
