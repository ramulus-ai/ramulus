// Single source of truth for the Ramulus brand mark vector geometry and in-app palette tokens.
import type { ResolvedWindowAppearance } from "./platform.ts";
import type { Palette } from "./state/ui-store.ts";

export const BRAND_MARK_VIEWBOX = "0 0 100 100";

/** Tightly cropped square viewBox centered directly around BRAND_MARK_BRANCH_PATH for borderless inline emblems. */
export const BRAND_EMBLEM_VIEWBOX = "15 14 72 72";

/** Continuous Apple-grade superellipse squircle container. */
export const BRAND_MARK_SQUIRCLE_PATH =
  "M 50 2 C 92 2, 98 8, 98 50 C 98 92, 92 98, 50 98 C 8 98, 2 92, 2 50 C 2 8, 8 2, 50 2 Z";

/** Concentric inner specular rim inset cleanly inside the superellipse edge. */
export const BRAND_MARK_RIM_PATH =
  "M 50 2.9 C 91.1 2.9, 97.1 8.9, 97.1 50 C 97.1 91.1, 91.1 97.1, 50 97.1 C 8.9 97.1, 2.9 91.1, 2.9 50 C 2.9 8.9, 8.9 2.9, 50 2.9 Z";

/** Architectural sculpted branch emblem: rising main stem + negative-space offshoot. */
export const BRAND_MARK_BRANCH_PATH =
  "M 46.8 80 C 43.4 80, 41.2 77.6, 41.4 73.6 C 41.9 59, 45.6 43.2, 53.6 32.4 C 59.4 24.6, 67.2 20.8, 76.2 19.6 C 77.8 19.4, 78.7 20.4, 78.4 22 C 76.4 33.8, 70.6 44.4, 61.8 50.8 C 55.2 55.6, 51.6 60.4, 51.2 73.6 C 51 77.6, 49.4 80, 46.8 80 Z M 37 54.6 C 29.4 49.8, 24 40.4, 23.4 28.4 C 23.3 26.8, 24.4 25.8, 26 26.2 C 35.4 28.8, 41.2 35.8, 41.8 46.8 C 42 51.4, 39.8 56.2, 37 54.6 Z";

export interface BrandMarkColors {
  bg: string;
  fg: string;
}

/** Fallback polarity table matching styles/palettes.css (`--brand-accent` + light `--surface` / dark `--button-text`). */
export const PALETTE_BRAND_MARK_COLORS: Record<Palette, Record<ResolvedWindowAppearance, BrandMarkColors>> = {
  ramulus: {
    light: { bg: "#276952", fg: "#fbfcfa" },
    dark: { bg: "#84cfa8", fg: "#121815" },
  },
  paper: {
    light: { bg: "#8b5328", fg: "#fdfbf7" },
    dark: { bg: "#e2b77b", fg: "#1a1510" },
  },
  rose: {
    light: { bg: "#a13d56", fg: "#fdfafb" },
    dark: { bg: "#eaa5b6", fg: "#1c1419" },
  },
  iris: {
    light: { bg: "#5e4796", fg: "#fbfafd" },
    dark: { bg: "#c0adf2", fg: "#171422" },
  },
  slate: {
    light: { bg: "#2e5c91", fg: "#f9fbfd" },
    dark: { bg: "#93bef2", fg: "#121923" },
  },
  neutral: {
    light: { bg: "#2e3138", fg: "#ffffff" },
    dark: { bg: "#d5dae5", fg: "#141519" },
  },
};
