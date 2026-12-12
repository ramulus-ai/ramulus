// Single Source of Truth (SSOT) for Ramulus's 4-role typography system, curated presets,
// font stack resolution, custom font sanitization, and reading-measure contracts.
// Pure module (no React or DOM side effects) shared by ui-store, ThemeSync, Boot Scripts,
// TerminalView, Settings › Typography, and Onboarding.

const UI_FONT_PRESETS = ["system", "inter", "rounded", "humanist", "serif", "custom"] as const;
export type UiFontPreset = (typeof UI_FONT_PRESETS)[number];

const PROSE_FONT_PRESETS = ["follow-ui", "system", "inter", "editorial-serif", "book-kaiti", "custom"] as const;
export type ProseFontPreset = (typeof PROSE_FONT_PRESETS)[number];

const CODE_FONT_PRESETS = ["system-mono", "jetbrains-mono", "fira-code", "maple-mono", "custom"] as const;
export type CodeFontPreset = (typeof CODE_FONT_PRESETS)[number];

const TERMINAL_FONT_PRESETS = [
  "follow-code",
  "system-mono",
  "jetbrains-mono",
  "fira-code",
  "maple-mono",
  "custom",
] as const;
export type TerminalFontPreset = (typeof TERMINAL_FONT_PRESETS)[number];

export type BundledFontId = "inter" | "newsreader" | "jetbrains-mono" | "fira-code";

const UI_DENSITIES = ["compact", "standard", "comfortable"] as const;
export type UiDensity = (typeof UI_DENSITIES)[number];

const READING_WIDTHS = ["narrow", "standard", "wide", "full"] as const;
export type ReadingWidth = (typeof READING_WIDTHS)[number];

export const READING_WIDTH_VALUE: Record<ReadingWidth, string> = {
  narrow: "680px",
  standard: "780px",
  wide: "980px",
  full: "100%",
};

export const TEXT_SCALES = ["compact", "standard", "comfortable", "large", "xlarge"] as const;
export type TextScale = (typeof TEXT_SCALES)[number];
export const TEXT_SCALE_FACTOR: Record<TextScale, number> = {
  compact: 0.92,
  standard: 1,
  comfortable: 1.08,
  large: 1.16,
  xlarge: 1.25,
};

const FONT_SMOOTHINGS = ["antialiased", "auto"] as const;
export type FontSmoothing = (typeof FONT_SMOOTHINGS)[number];

const TYPOGRAPHY_PRESET_IDS = ["balanced", "modern", "editorial", "engineering", "comfort"] as const;
export type TypographyPresetId = (typeof TYPOGRAPHY_PRESET_IDS)[number];

const CJK_SANS_FALLBACK =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif';

const CJK_SERIF_FALLBACK =
  '"Songti SC", "STSong", "Noto Serif CJK SC", "Source Han Serif SC", "SimSun", Georgia, serif';

const CJK_MONO_FALLBACK =
  '"Sarasa Term SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans Mono CJK SC", monospace';

const LOCALE_CJK_SANS: Record<string, string> = {
  "zh-TW":
    '"PingFang TC", "Hiragino Sans CNS", "Microsoft JhengHei", "Noto Sans CJK TC", "Source Han Sans TC", "PingFang SC", sans-serif',
  ja: '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Yu Gothic", "Meiryo", "Noto Sans CJK JP", "Source Han Sans JP", sans-serif',
  ko: '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans CJK KR", "Source Han Sans KR", sans-serif',
};

const LOCALE_CJK_SERIF: Record<string, string> = {
  "zh-TW": '"Songti TC", "PMingLiU", "Noto Serif CJK TC", "Source Han Serif TC", "Songti SC", Georgia, serif',
  ja: '"Hiragino Mincho ProN", "Yu Mincho", "Noto Serif CJK JP", "Source Han Serif JP", Georgia, serif',
  ko: '"AppleMyungjo", "Batang", "Noto Serif CJK KR", "Source Han Serif KR", Georgia, serif',
};

const LOCALE_CJK_MONO: Record<string, string> = {
  "zh-TW":
    '"Sarasa Term TC", "PingFang TC", "Microsoft JhengHei", "Noto Sans Mono CJK TC", "Sarasa Term SC", monospace',
  ja: '"Sarasa Term J", "Osaka-Mono", "Hiragino Sans", "MS Gothic", "Noto Sans Mono CJK JP", monospace',
  ko: '"Sarasa Term K", "D2Coding", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans Mono CJK KR", monospace',
};

function cjkSansForLocale(locale?: string): string {
  return (locale && LOCALE_CJK_SANS[locale]) || CJK_SANS_FALLBACK;
}

function cjkSerifForLocale(locale?: string): string {
  return (locale && LOCALE_CJK_SERIF[locale]) || CJK_SERIF_FALLBACK;
}

function cjkMonoForLocale(locale?: string): string {
  return (locale && LOCALE_CJK_MONO[locale]) || CJK_MONO_FALLBACK;
}

function localizeFontStack(stack: string, locale?: string): string {
  if (!locale || (!LOCALE_CJK_SANS[locale] && !LOCALE_CJK_SERIF[locale] && !LOCALE_CJK_MONO[locale])) {
    return stack;
  }
  if (stack.includes(CJK_SANS_FALLBACK)) return stack.replace(CJK_SANS_FALLBACK, cjkSansForLocale(locale));
  if (stack.includes(CJK_SERIF_FALLBACK)) return stack.replace(CJK_SERIF_FALLBACK, cjkSerifForLocale(locale));
  if (stack.includes(CJK_MONO_FALLBACK)) return stack.replace(CJK_MONO_FALLBACK, cjkMonoForLocale(locale));
  return stack;
}

const NERD_FONT_FALLBACK = [
  '"Symbols Nerd Font Mono"',
  '"Symbols Nerd Font"',
  '"Maple Mono NF CN"',
  '"Maple Mono NF"',
  '"MesloLGS NF"',
  '"MesloLGS Nerd Font"',
  '"JetBrainsMono Nerd Font"',
  '"JetBrainsMono Nerd Font Mono"',
  '"FiraCode Nerd Font"',
  '"Hack Nerd Font"',
  '"CaskaydiaMono Nerd Font"',
  '"CaskaydiaCove Nerd Font"',
  '"SauceCodePro Nerd Font"',
  '"Iosevka Nerd Font"',
].join(", ");

/** Built-in CSS stacks keyed by preset ID — shared with ThemeSync and zero-FOUC Boot Scripts. */
export const UI_FONT_STACKS: Record<Exclude<UiFontPreset, "custom">, string> = {
  system: `-apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", ${CJK_SANS_FALLBACK}`,
  inter: `"Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", ${CJK_SANS_FALLBACK}`,
  rounded: `ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", "PingFang SC", "Microsoft YaHei", ${CJK_SANS_FALLBACK}`,
  humanist: `"SF Pro Text", "Segoe UI", "Avenir Next", "Helvetica Neue", ${CJK_SANS_FALLBACK}`,
  serif: `"Newsreader Variable", "Newsreader", "New York", Georgia, ${CJK_SERIF_FALLBACK}`,
};

export const PROSE_FONT_STACKS: Record<Exclude<ProseFontPreset, "follow-ui" | "custom">, string> = {
  system: UI_FONT_STACKS.system,
  inter: UI_FONT_STACKS.inter,
  "editorial-serif": `"Newsreader Variable", "Newsreader", "New York", Georgia, ${CJK_SERIF_FALLBACK}`,
  "book-kaiti": `"Newsreader Variable", "LXGW WenKai", "Kaiti SC", "STKaiti", "Songti SC", "Noto Serif CJK SC", Georgia, serif`,
};

export const CODE_FONT_STACKS: Record<Exclude<CodeFontPreset, "custom">, string> = {
  "system-mono": `ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, "Cascadia Mono", Consolas, ${CJK_MONO_FALLBACK}`,
  "jetbrains-mono": `"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, ${CJK_MONO_FALLBACK}`,
  "fira-code": `"Fira Code Variable", "Fira Code", ui-monospace, "SF Mono", Menlo, Consolas, ${CJK_MONO_FALLBACK}`,
  "maple-mono": `"Maple Mono NF CN", "Maple Mono CN", "Maple Mono", "JetBrains Mono Variable", ui-monospace, Menlo, ${CJK_MONO_FALLBACK}`,
};

export interface FontOptionMeta<Id extends string> {
  id: Id;
  source: "follow" | "bundled" | "system";
  bundledFontId: BundledFontId | null;
  previewStack: string;
  sampleKind: "ui" | "prose" | "code" | "follow-ui" | "follow-code";
}

export const UI_FONT_OPTIONS: readonly FontOptionMeta<Exclude<UiFontPreset, "custom">>[] = [
  {
    id: "system",
    source: "system",
    bundledFontId: null,
    previewStack: UI_FONT_STACKS.system,
    sampleKind: "ui",
  },
  {
    id: "inter",
    source: "bundled",
    bundledFontId: "inter",
    previewStack: UI_FONT_STACKS.inter,
    sampleKind: "ui",
  },
  {
    id: "rounded",
    source: "system",
    bundledFontId: null,
    previewStack: UI_FONT_STACKS.rounded,
    sampleKind: "ui",
  },
  {
    id: "humanist",
    source: "system",
    bundledFontId: null,
    previewStack: UI_FONT_STACKS.humanist,
    sampleKind: "ui",
  },
  {
    id: "serif",
    source: "bundled",
    bundledFontId: "newsreader",
    previewStack: UI_FONT_STACKS.serif,
    sampleKind: "ui",
  },
];

export const PROSE_FONT_OPTIONS: readonly FontOptionMeta<Exclude<ProseFontPreset, "custom">>[] = [
  {
    id: "follow-ui",
    source: "follow",
    bundledFontId: null,
    previewStack: "var(--font-sans)",
    sampleKind: "follow-ui",
  },
  {
    id: "system",
    source: "system",
    bundledFontId: null,
    previewStack: PROSE_FONT_STACKS.system,
    sampleKind: "prose",
  },
  {
    id: "inter",
    source: "bundled",
    bundledFontId: "inter",
    previewStack: PROSE_FONT_STACKS.inter,
    sampleKind: "prose",
  },
  {
    id: "editorial-serif",
    source: "bundled",
    bundledFontId: "newsreader",
    previewStack: PROSE_FONT_STACKS["editorial-serif"],
    sampleKind: "prose",
  },
  {
    id: "book-kaiti",
    source: "bundled",
    bundledFontId: "newsreader",
    previewStack: PROSE_FONT_STACKS["book-kaiti"],
    sampleKind: "prose",
  },
];

export const CODE_FONT_OPTIONS: readonly FontOptionMeta<Exclude<CodeFontPreset, "custom">>[] = [
  {
    id: "system-mono",
    source: "system",
    bundledFontId: null,
    previewStack: CODE_FONT_STACKS["system-mono"],
    sampleKind: "code",
  },
  {
    id: "jetbrains-mono",
    source: "bundled",
    bundledFontId: "jetbrains-mono",
    previewStack: CODE_FONT_STACKS["jetbrains-mono"],
    sampleKind: "code",
  },
  {
    id: "fira-code",
    source: "bundled",
    bundledFontId: "fira-code",
    previewStack: CODE_FONT_STACKS["fira-code"],
    sampleKind: "code",
  },
  {
    id: "maple-mono",
    source: "system",
    bundledFontId: "jetbrains-mono",
    previewStack: CODE_FONT_STACKS["maple-mono"],
    sampleKind: "code",
  },
];

export const TERMINAL_FONT_OPTIONS: readonly FontOptionMeta<Exclude<TerminalFontPreset, "custom">>[] = [
  {
    id: "follow-code",
    source: "follow",
    bundledFontId: null,
    previewStack: "var(--font-mono)",
    sampleKind: "follow-code",
  },
  ...CODE_FONT_OPTIONS,
];

export interface TypographyPrefs {
  uiFont: UiFontPreset;
  uiFontCustom: string;
  proseFont: ProseFontPreset;
  proseFontCustom: string;
  codeFont: CodeFontPreset;
  codeFontCustom: string;
  terminalFont: TerminalFontPreset;
  terminalFontCustom: string;
  terminalNerdFallback: boolean;
  codeLigatures: boolean;
  /** Reading prose body size in px (13–22, default 15). */
  proseSize: number;
  /** Reading prose line-height ratio (1.45–1.95, default 1.65). */
  proseLineHeight: number;
  /** Inline & conversation code block size in px (11–18, default 13). */
  monoSize: number;
  /** When enabled, adjusting primary code size synchronizes conversation code, editor, and terminal sizes. */
  syncCodeSizes: boolean;
  /** Global interface density (`compact` | `standard` | `comfortable`). */
  density: UiDensity;
  /** Maximum reading column width (`narrow` | `standard` | `wide` | `full`). */
  readingWidth: ReadingWidth;
}

function isUiFontPreset(v: unknown): v is UiFontPreset {
  return typeof v === "string" && (UI_FONT_PRESETS as readonly string[]).includes(v);
}

function isProseFontPreset(v: unknown): v is ProseFontPreset {
  return typeof v === "string" && (PROSE_FONT_PRESETS as readonly string[]).includes(v);
}

function isCodeFontPreset(v: unknown): v is CodeFontPreset {
  return typeof v === "string" && (CODE_FONT_PRESETS as readonly string[]).includes(v);
}

function isTerminalFontPreset(v: unknown): v is TerminalFontPreset {
  return typeof v === "string" && (TERMINAL_FONT_PRESETS as readonly string[]).includes(v);
}

function isUiDensity(v: unknown): v is UiDensity {
  return typeof v === "string" && (UI_DENSITIES as readonly string[]).includes(v);
}

function isReadingWidth(v: unknown): v is ReadingWidth {
  return typeof v === "string" && (READING_WIDTHS as readonly string[]).includes(v);
}

export function isTextScale(v: unknown): v is TextScale {
  return typeof v === "string" && (TEXT_SCALES as readonly string[]).includes(v);
}

export function isFontSmoothing(v: unknown): v is FontSmoothing {
  return typeof v === "string" && (FONT_SMOOTHINGS as readonly string[]).includes(v);
}

export function defaultTypographyPrefs(): TypographyPrefs {
  return {
    uiFont: "system",
    uiFontCustom: "",
    proseFont: "follow-ui",
    proseFontCustom: "",
    codeFont: "system-mono",
    codeFontCustom: "",
    terminalFont: "follow-code",
    terminalFontCustom: "",
    terminalNerdFallback: true,
    codeLigatures: true,
    proseSize: 15,
    proseLineHeight: 1.65,
    monoSize: 13,
    syncCodeSizes: false,
    density: "standard",
    readingWidth: "standard",
  };
}

/** Sanitizes user-supplied font family input against CSS injection and control characters. */
export function sanitizeFontFamilyInput(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control chars from user font names
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\burl\s*\(/gi, " ")
    .replace(/[;{}()\\<>`"'@]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const parts = cleaned
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.length <= 64)
    .slice(0, 4);
  return parts.join(", ").slice(0, 120);
}

const GENERIC_CSS_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
]);

/** Converts a sanitized user font string into safe CSS font-family tokens. */
function formatCustomFontTokens(sanitized: string): string {
  if (!sanitized) return "";
  return sanitized
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((name) => (GENERIC_CSS_FAMILIES.has(name.toLowerCase()) ? name.toLowerCase() : `"${name}"`))
    .join(", ");
}

export function sanitizeTypographyPrefs(
  raw: unknown,
  fallback: TypographyPrefs = defaultTypographyPrefs(),
): TypographyPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const r = raw as Partial<TypographyPrefs>;
  return {
    uiFont: isUiFontPreset(r.uiFont) ? r.uiFont : fallback.uiFont,
    uiFontCustom: typeof r.uiFontCustom === "string" ? sanitizeFontFamilyInput(r.uiFontCustom) : fallback.uiFontCustom,
    proseFont: isProseFontPreset(r.proseFont) ? r.proseFont : fallback.proseFont,
    proseFontCustom:
      typeof r.proseFontCustom === "string" ? sanitizeFontFamilyInput(r.proseFontCustom) : fallback.proseFontCustom,
    codeFont: isCodeFontPreset(r.codeFont) ? r.codeFont : fallback.codeFont,
    codeFontCustom:
      typeof r.codeFontCustom === "string" ? sanitizeFontFamilyInput(r.codeFontCustom) : fallback.codeFontCustom,
    terminalFont: isTerminalFontPreset(r.terminalFont) ? r.terminalFont : fallback.terminalFont,
    terminalFontCustom:
      typeof r.terminalFontCustom === "string"
        ? sanitizeFontFamilyInput(r.terminalFontCustom)
        : fallback.terminalFontCustom,
    terminalNerdFallback:
      typeof r.terminalNerdFallback === "boolean" ? r.terminalNerdFallback : fallback.terminalNerdFallback,
    codeLigatures: typeof r.codeLigatures === "boolean" ? r.codeLigatures : fallback.codeLigatures,
    proseSize:
      typeof r.proseSize === "number" && Number.isFinite(r.proseSize)
        ? Math.max(13, Math.min(22, Math.round(r.proseSize)))
        : fallback.proseSize,
    proseLineHeight:
      typeof r.proseLineHeight === "number" && Number.isFinite(r.proseLineHeight)
        ? Math.round(Math.max(1.45, Math.min(1.95, r.proseLineHeight)) * 100) / 100
        : fallback.proseLineHeight,
    monoSize:
      typeof r.monoSize === "number" && Number.isFinite(r.monoSize)
        ? Math.max(11, Math.min(18, Math.round(r.monoSize)))
        : fallback.monoSize,
    syncCodeSizes: typeof r.syncCodeSizes === "boolean" ? r.syncCodeSizes : fallback.syncCodeSizes,
    density: isUiDensity(r.density) ? r.density : fallback.density,
    readingWidth: isReadingWidth(r.readingWidth) ? r.readingWidth : fallback.readingWidth,
  };
}

export function resolveUiFontStack(t: TypographyPrefs, locale?: string): string {
  const baseSystem = localizeFontStack(UI_FONT_STACKS.system, locale);
  if (t.uiFont === "custom") {
    const custom = formatCustomFontTokens(sanitizeFontFamilyInput(t.uiFontCustom));
    return custom ? `${custom}, ${baseSystem}` : baseSystem;
  }
  return localizeFontStack(UI_FONT_STACKS[t.uiFont], locale);
}

export function resolveProseFontStack(t: TypographyPrefs, locale?: string): string {
  if (t.proseFont === "follow-ui") return resolveUiFontStack(t, locale);
  if (t.proseFont === "custom") {
    const custom = formatCustomFontTokens(sanitizeFontFamilyInput(t.proseFontCustom));
    return custom ? `${custom}, ${localizeFontStack(UI_FONT_STACKS.system, locale)}` : resolveUiFontStack(t, locale);
  }
  return localizeFontStack(PROSE_FONT_STACKS[t.proseFont], locale);
}

export function resolveCodeFontStack(t: TypographyPrefs, locale?: string): string {
  const baseMono = localizeFontStack(CODE_FONT_STACKS["system-mono"], locale);
  if (t.codeFont === "custom") {
    const custom = formatCustomFontTokens(sanitizeFontFamilyInput(t.codeFontCustom));
    return custom ? `${custom}, ${baseMono}` : baseMono;
  }
  return localizeFontStack(CODE_FONT_STACKS[t.codeFont], locale);
}

/**
 * Resolves the effective xterm.js font stack: starts with the chosen terminal or code font,
 * optionally interleaves Nerd Font / Powerline icon fallbacks (so prompts never show tofu boxes),
 * and ends with script-accurate CJK monospace fallbacks.
 */
export function resolveTerminalFontStack(t: TypographyPrefs, locale?: string): string {
  const effectivePreset: CodeFontPreset = t.terminalFont === "follow-code" ? t.codeFont : t.terminalFont;
  const effectiveCustom = t.terminalFont === "follow-code" ? t.codeFontCustom : t.terminalFontCustom;

  const baseLead =
    effectivePreset === "custom"
      ? formatCustomFontTokens(sanitizeFontFamilyInput(effectiveCustom))
      : effectivePreset === "jetbrains-mono"
        ? '"JetBrains Mono Variable", "JetBrains Mono"'
        : effectivePreset === "fira-code"
          ? '"Fira Code Variable", "Fira Code"'
          : effectivePreset === "maple-mono"
            ? '"Maple Mono NF CN", "Maple Mono CN", "Maple Mono", "JetBrains Mono Variable"'
            : 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, "Cascadia Mono", Consolas';

  const parts: string[] = [];
  if (baseLead) parts.push(baseLead);
  if (effectivePreset !== "system-mono") {
    parts.push('ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, "Cascadia Mono", Consolas');
  }
  if (t.terminalNerdFallback) {
    parts.push(NERD_FONT_FALLBACK);
  }
  parts.push(cjkMonoForLocale(locale));
  return parts.join(", ");
}

/** Lists only the bundled variable fonts actively referenced by the current typography preferences. */
export function requiredBundledFonts(t: TypographyPrefs): BundledFontId[] {
  const needed = new Set<BundledFontId>();
  const addForUi = (preset: UiFontPreset) => {
    if (preset === "inter") needed.add("inter");
    else if (preset === "serif") needed.add("newsreader");
  };
  const addForProse = (preset: ProseFontPreset) => {
    if (preset === "inter") needed.add("inter");
    else if (preset === "editorial-serif" || preset === "book-kaiti") needed.add("newsreader");
  };
  const addForCode = (preset: CodeFontPreset) => {
    if (preset === "jetbrains-mono" || preset === "maple-mono") needed.add("jetbrains-mono");
    else if (preset === "fira-code") needed.add("fira-code");
  };
  addForUi(t.uiFont);
  if (t.proseFont !== "follow-ui") addForProse(t.proseFont);
  addForCode(t.codeFont);
  if (t.terminalFont !== "follow-code") addForCode(t.terminalFont);
  return [...needed];
}

export interface TypographyPresetDef {
  id: TypographyPresetId;
  previewUiStack: string;
  previewProseStack: string;
  previewCodeStack: string;
  typography: TypographyPrefs;
  editorFontSize: number;
  editorLineHeight: number;
  terminalFontSize: number;
  terminalLineHeight: number;
  textScale: TextScale;
}

export const TYPOGRAPHY_PRESETS: readonly TypographyPresetDef[] = [
  {
    id: "balanced",
    previewUiStack: UI_FONT_STACKS.system,
    previewProseStack: UI_FONT_STACKS.system,
    previewCodeStack: CODE_FONT_STACKS["system-mono"],
    typography: defaultTypographyPrefs(),
    editorFontSize: 13,
    editorLineHeight: 1.65,
    terminalFontSize: 13,
    terminalLineHeight: 1.35,
    textScale: "standard",
  },
  {
    id: "modern",
    previewUiStack: UI_FONT_STACKS.inter,
    previewProseStack: UI_FONT_STACKS.inter,
    previewCodeStack: CODE_FONT_STACKS["jetbrains-mono"],
    typography: {
      ...defaultTypographyPrefs(),
      uiFont: "inter",
      proseFont: "follow-ui",
      codeFont: "jetbrains-mono",
      terminalFont: "follow-code",
      codeLigatures: true,
      proseSize: 15,
      proseLineHeight: 1.66,
      monoSize: 13,
      density: "standard",
      readingWidth: "standard",
    },
    editorFontSize: 13,
    editorLineHeight: 1.65,
    terminalFontSize: 13,
    terminalLineHeight: 1.38,
    textScale: "standard",
  },
  {
    id: "editorial",
    previewUiStack: UI_FONT_STACKS.inter,
    previewProseStack: PROSE_FONT_STACKS["editorial-serif"],
    previewCodeStack: CODE_FONT_STACKS["jetbrains-mono"],
    typography: {
      ...defaultTypographyPrefs(),
      uiFont: "inter",
      proseFont: "editorial-serif",
      codeFont: "jetbrains-mono",
      terminalFont: "follow-code",
      codeLigatures: true,
      proseSize: 16,
      proseLineHeight: 1.78,
      monoSize: 13,
      density: "comfortable",
      readingWidth: "standard",
    },
    editorFontSize: 13,
    editorLineHeight: 1.68,
    terminalFontSize: 13,
    terminalLineHeight: 1.4,
    textScale: "standard",
  },
  {
    id: "engineering",
    previewUiStack: UI_FONT_STACKS.system,
    previewProseStack: UI_FONT_STACKS.system,
    previewCodeStack: CODE_FONT_STACKS["jetbrains-mono"],
    typography: {
      ...defaultTypographyPrefs(),
      uiFont: "system",
      proseFont: "follow-ui",
      codeFont: "jetbrains-mono",
      terminalFont: "follow-code",
      codeLigatures: true,
      proseSize: 14,
      proseLineHeight: 1.56,
      monoSize: 12,
      density: "compact",
      readingWidth: "wide",
    },
    editorFontSize: 12,
    editorLineHeight: 1.55,
    terminalFontSize: 12,
    terminalLineHeight: 1.28,
    textScale: "standard",
  },
  {
    id: "comfort",
    previewUiStack: UI_FONT_STACKS.inter,
    previewProseStack: UI_FONT_STACKS.inter,
    previewCodeStack: CODE_FONT_STACKS["fira-code"],
    typography: {
      ...defaultTypographyPrefs(),
      uiFont: "inter",
      proseFont: "follow-ui",
      codeFont: "fira-code",
      terminalFont: "follow-code",
      codeLigatures: true,
      proseSize: 17,
      proseLineHeight: 1.75,
      monoSize: 14,
      density: "comfortable",
      readingWidth: "standard",
    },
    editorFontSize: 14,
    editorLineHeight: 1.7,
    terminalFontSize: 14,
    terminalLineHeight: 1.42,
    textScale: "comfortable",
  },
];

export function getTypographyPreset(id: TypographyPresetId): TypographyPresetDef {
  const found = TYPOGRAPHY_PRESETS.find((p) => p.id === id) ?? TYPOGRAPHY_PRESETS[0];
  if (!found) throw new Error("TYPOGRAPHY_PRESETS must not be empty");
  return found;
}

/** Detects whether the active typography & scale settings match one of the curated presets. */
export function detectTypographyPreset(
  t: TypographyPrefs,
  textScale: TextScale,
  editorFontSize: number,
  terminalFontSize: number,
): TypographyPresetId | "custom" {
  for (const preset of TYPOGRAPHY_PRESETS) {
    const pt = preset.typography;
    if (
      t.uiFont === pt.uiFont &&
      t.proseFont === pt.proseFont &&
      t.codeFont === pt.codeFont &&
      t.terminalFont === pt.terminalFont &&
      t.proseSize === pt.proseSize &&
      Math.abs(t.proseLineHeight - pt.proseLineHeight) < 0.015 &&
      t.monoSize === pt.monoSize &&
      t.density === pt.density &&
      t.readingWidth === pt.readingWidth &&
      textScale === preset.textScale &&
      editorFontSize === preset.editorFontSize &&
      terminalFontSize === preset.terminalFontSize
    ) {
      return preset.id;
    }
  }
  return "custom";
}

export function isTypographyCustomized(t: TypographyPrefs): boolean {
  const def = defaultTypographyPrefs();
  return (
    t.uiFont !== def.uiFont ||
    t.uiFontCustom !== def.uiFontCustom ||
    t.proseFont !== def.proseFont ||
    t.proseFontCustom !== def.proseFontCustom ||
    t.codeFont !== def.codeFont ||
    t.codeFontCustom !== def.codeFontCustom ||
    t.terminalFont !== def.terminalFont ||
    t.terminalFontCustom !== def.terminalFontCustom ||
    t.terminalNerdFallback !== def.terminalNerdFallback ||
    t.codeLigatures !== def.codeLigatures ||
    t.proseSize !== def.proseSize ||
    Math.abs(t.proseLineHeight - def.proseLineHeight) >= 0.005 ||
    t.monoSize !== def.monoSize ||
    t.syncCodeSizes !== def.syncCodeSizes ||
    t.density !== def.density ||
    t.readingWidth !== def.readingWidth
  );
}

/** Curated local font candidates probed as fallback when Local Font Access API is unavailable. */
export const COMMON_LOCAL_FONT_CANDIDATES: readonly {
  family: string;
  category: "sans" | "serif" | "mono";
  cjk?: boolean;
}[] = [
  // Sans & CJK
  { family: "PingFang SC", category: "sans", cjk: true },
  { family: "PingFang TC", category: "sans", cjk: true },
  { family: "Hiragino Sans GB", category: "sans", cjk: true },
  { family: "Hiragino Sans", category: "sans", cjk: true },
  { family: "Apple SD Gothic Neo", category: "sans", cjk: true },
  { family: "HarmonyOS Sans SC", category: "sans", cjk: true },
  { family: "MiSans", category: "sans", cjk: true },
  { family: "Noto Sans SC", category: "sans", cjk: true },
  { family: "Noto Sans TC", category: "sans", cjk: true },
  { family: "Noto Sans JP", category: "sans", cjk: true },
  { family: "Noto Sans KR", category: "sans", cjk: true },
  { family: "Source Han Sans SC", category: "sans", cjk: true },
  { family: "Microsoft YaHei", category: "sans", cjk: true },
  { family: "Microsoft JhengHei", category: "sans", cjk: true },
  { family: "Yu Gothic UI", category: "sans", cjk: true },
  { family: "Malgun Gothic", category: "sans", cjk: true },
  { family: "SF Pro Text", category: "sans" },
  { family: "SF Pro Rounded", category: "sans" },
  { family: "Avenir Next", category: "sans" },
  { family: "IBM Plex Sans", category: "sans" },
  { family: "Geist", category: "sans" },
  { family: "Segoe UI", category: "sans" },
  // Serif & Literary CJK
  { family: "Songti SC", category: "serif", cjk: true },
  { family: "Kaiti SC", category: "serif", cjk: true },
  { family: "LXGW WenKai", category: "serif", cjk: true },
  { family: "LXGW WenKai Screen", category: "serif", cjk: true },
  { family: "Noto Serif SC", category: "serif", cjk: true },
  { family: "Source Han Serif SC", category: "serif", cjk: true },
  { family: "New York", category: "serif" },
  { family: "Georgia", category: "serif" },
  { family: "Charter", category: "serif" },
  { family: "Iowan Old Style", category: "serif" },
  // Monospace & Nerd Fonts
  { family: "SF Mono", category: "mono" },
  { family: "Menlo", category: "mono" },
  { family: "Maple Mono NF CN", category: "mono", cjk: true },
  { family: "Maple Mono CN", category: "mono", cjk: true },
  { family: "Sarasa Mono SC", category: "mono", cjk: true },
  { family: "Sarasa Term SC", category: "mono", cjk: true },
  { family: "JetBrainsMono Nerd Font", category: "mono" },
  { family: "JetBrains Mono", category: "mono" },
  { family: "FiraCode Nerd Font", category: "mono" },
  { family: "Fira Code", category: "mono" },
  { family: "Cascadia Code", category: "mono" },
  { family: "Cascadia Mono", category: "mono" },
  { family: "Geist Mono", category: "mono" },
  { family: "IBM Plex Mono", category: "mono" },
  { family: "MesloLGS NF", category: "mono" },
  { family: "Hack Nerd Font", category: "mono" },
  { family: "Iosevka", category: "mono" },
  { family: "Consolas", category: "mono" },
];
