// Local system font enumeration (via standard Local Font Access API on Desktop & Chromium Web)
// plus fast Canvas width-differential availability probing for Safari / Firefox / Mobile fallback.
import { COMMON_LOCAL_FONT_CANDIDATES, sanitizeFontFamilyInput } from "./typography.ts";

export interface LocalFontEntry {
  family: string;
  isMono: boolean;
  isCjk: boolean;
  source: "system-api" | "probed";
}

export interface LocalFontQueryResult {
  status: "ok" | "denied" | "unsupported";
  fonts: LocalFontEntry[];
}

interface QueryLocalFontsFontData {
  family?: string;
  fullName?: string;
  postscriptName?: string;
  style?: string;
}

type WindowWithLocalFonts = Window & {
  queryLocalFonts?: () => Promise<QueryLocalFontsFontData[]>;
};

const MONO_NAME_RE =
  /\b(mono|code|consolas|menlo|monaco|courier|iosevka|hack|meslo|cascadia|sarasa\s+term|fira\s*code|inconsolata|victor|anonymous|input\s+mono|sf\s+mono|ubuntu\s+mono|dejavu\s+sans\s+mono|maple|nerd\s+font|NF)\b/i;

const CJK_NAME_RE =
  /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|\b(pingfang|songti|heiti|kaiti|fangsong|hiragino|yahei|simsun|simhei|kaiti|dengxian|noto\s+(?:sans|serif)\s+(?:sc|tc|cjk|jp|kr)|source\s+han|han\s+sans|han\s+serif|wenkai|lxgw|sarasa|harmonyos|misans|alibaba|oppo|vivo|smiley\s+sans|yozai|maple\s+mono\s+(?:nf\s+)?cn)\b/i;

const availabilityCache = new Map<string, boolean>();
const monoCache = new Map<string, boolean>();
let cachedSystemFonts: LocalFontEntry[] | null = null;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    return canvas.getContext("2d");
  } catch {
    return null;
  }
}

const BUNDLED_FAMILY_NAMES = new Set([
  "inter variable",
  "newsreader variable",
  "jetbrains mono variable",
  "fira code variable",
]);

/** Checks whether a font family is likely installed/loaded on the current device. */
export function probeFontInstalled(rawFamily: string): boolean {
  const family = sanitizeFontFamilyInput(rawFamily).split(",")[0]?.trim() ?? "";
  if (!family) return false;
  const key = family.toLowerCase();
  if (BUNDLED_FAMILY_NAMES.has(key)) return true;
  if (availabilityCache.has(key)) return availabilityCache.get(key) === true;

  const ctx = getMeasureContext();
  if (!ctx) {
    // In happy-dom or non-canvas environments, avoid false negative warnings.
    return true;
  }

  const probeText = "mmmmmmmmmmlli10OQWM\u6c49\u5b57\u6d4b\u8bd5";
  const baselines = ["monospace", "sans-serif", "serif"] as const;
  let detected = false;
  for (const base of baselines) {
    ctx.font = `72px ${base}`;
    const baseW = ctx.measureText(probeText).width;
    ctx.font = `72px "${family}", ${base}`;
    const testW = ctx.measureText(probeText).width;
    if (Math.abs(testW - baseW) > 0.5) {
      detected = true;
      break;
    }
  }
  availabilityCache.set(key, detected);
  return detected;
}

/** Detects whether an installed font renders as monospace (by name hint + `i` vs `W` advance width). */
function isLikelyMonoFont(family: string): boolean {
  const key = family.toLowerCase();
  if (monoCache.has(key)) return monoCache.get(key) === true;
  if (MONO_NAME_RE.test(family)) {
    monoCache.set(key, true);
    return true;
  }
  const ctx = getMeasureContext();
  if (!ctx) return false;
  ctx.font = `48px "${family}", sans-serif`;
  const wNarrow = ctx.measureText("iiiiii").width;
  const wWide = ctx.measureText("WWWWWW").width;
  const mono = wNarrow > 0 && Math.abs(wNarrow - wWide) < 0.8;
  monoCache.set(key, mono);
  return mono;
}

function isLikelyCjkFont(family: string): boolean {
  return CJK_NAME_RE.test(family);
}

export function supportsLocalFontApi(): boolean {
  return typeof window !== "undefined" && typeof (window as WindowWithLocalFonts).queryLocalFonts === "function";
}

export function getCachedSystemFonts(): LocalFontEntry[] | null {
  return cachedSystemFonts;
}

/** Probes curated common OS/CJK/coding fonts as an instant zero-permission fallback. */
export function probeCommonInstalledFonts(): LocalFontEntry[] {
  const out: LocalFontEntry[] = [];
  for (const item of COMMON_LOCAL_FONT_CANDIDATES) {
    if (probeFontInstalled(item.family)) {
      out.push({
        family: item.family,
        isMono: item.category === "mono",
        isCjk: Boolean(item.cjk),
        source: "probed",
      });
    }
  }
  return out;
}

/** Queries all locally installed font families using Chromium/Electron Local Font Access API. */
export async function querySystemFonts(forceRefresh = false): Promise<LocalFontQueryResult> {
  if (!forceRefresh && cachedSystemFonts) {
    return { status: "ok", fonts: cachedSystemFonts };
  }
  const queryLocalFonts = (window as WindowWithLocalFonts).queryLocalFonts;
  if (!queryLocalFonts) {
    return { status: "unsupported", fonts: probeCommonInstalledFonts() };
  }
  try {
    const rawList = await queryLocalFonts.call(window);
    const seen = new Map<string, LocalFontEntry>();
    for (const item of rawList) {
      const fam = sanitizeFontFamilyInput(item.family ?? "");
      if (!fam || fam.startsWith(".")) continue; // Skip hidden macOS internal `.SF...` families
      const key = fam.toLowerCase();
      if (seen.has(key)) continue;
      seen.set(key, {
        family: fam,
        isMono: isLikelyMonoFont(fam),
        isCjk: isLikelyCjkFont(fam),
        source: "system-api",
      });
    }
    const sorted = [...seen.values()].sort((a, b) => a.family.localeCompare(b.family));
    cachedSystemFonts = sorted;
    return { status: "ok", fonts: sorted };
  } catch {
    return { status: "denied", fonts: probeCommonInstalledFonts() };
  }
}
