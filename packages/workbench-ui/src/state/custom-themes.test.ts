import { describe, expect, it } from "vitest";
import { generateWorkbenchBootScript } from "../theme-chrome.ts";
import {
  auditCustomThemeContrast,
  autoFixCustomThemeVariant,
  buildCustomThemeCss,
  CUSTOM_THEME_BOOT_CACHE_KEY,
  CUSTOM_THEME_CODE_PREFIX,
  CUSTOM_THEME_STARTERS,
  contrastRatio,
  createCustomThemeFromPalette,
  createCustomThemeFromStarter,
  decodeCustomThemeCode,
  deriveCustomThemeTokens,
  derivePairedVariant,
  encodeCustomThemeCode,
  hexToOklch,
  normalizeHex,
  oklchToHex,
  PALETTE_SEED_ANCHORS,
  sanitizeCustomThemeList,
  syncCustomThemeBootCache,
} from "./custom-themes.ts";

describe("OKLCH custom theme engine", () => {
  it("normalizes 3-digit and 6-digit hex inputs and rejects malformed values", () => {
    expect(normalizeHex("#ABC")).toBe("#aabbcc");
    expect(normalizeHex("  #276952 ")).toBe("#276952");
    expect(normalizeHex("276952")).toBeNull();
    expect(normalizeHex("#12345")).toBeNull();
    expect(normalizeHex("rgb(0,0,0)")).toBeNull();
  });

  it("round-trips OKLCH <-> sRGB cleanly and gamut-maps extreme chroma smoothly", () => {
    for (const hex of ["#18191e", "#276952", "#8b5328", "#a13d56", "#5e4796", "#2e5c91", "#ffffff", "#000000"]) {
      const lch = hexToOklch(hex);
      const back = oklchToHex(lch.L, lch.C, lch.H);
      expect(contrastRatio(hex, back)).toBeLessThan(1.03);
    }
    // Extreme chroma outside sRGB gamut should still resolve to a valid hex at the requested lightness.
    const mapped = oklchToHex(0.65, 0.4, 150);
    expect(mapped).toMatch(/^#[0-9a-f]{6}$/);
    expect(Math.abs(hexToOklch(mapped).L - 0.65)).toBeLessThan(0.03);
  });

  it("maintains strict monotonic elevation ladders and WCAG readability across all starters, seeds and contrast extremes", () => {
    const variantsToCheck = [
      ...CUSTOM_THEME_STARTERS.flatMap((s) => [
        { label: `starter:${s.id}:light`, variant: s.light, appearance: "light" as const },
        { label: `starter:${s.id}:dark`, variant: s.dark, appearance: "dark" as const },
      ]),
      ...Object.entries(PALETTE_SEED_ANCHORS).flatMap(([id, pair]) => [
        { label: `anchor:${id}:light`, variant: pair.light, appearance: "light" as const },
        { label: `anchor:${id}:dark`, variant: pair.dark, appearance: "dark" as const },
      ]),
      // Stress-test extreme vibrant inputs (neon pink base, pure yellow accent, low/high contrast)
      {
        label: "stress:neon-dark:c0",
        variant: { base: "#ff00aa", accent: "#ffee00", contrast: 0 },
        appearance: "dark" as const,
      },
      {
        label: "stress:neon-dark:c100",
        variant: { base: "#00ff44", accent: "#1234ff", contrast: 100 },
        appearance: "dark" as const,
      },
      {
        label: "stress:neon-light:c0",
        variant: { base: "#0033ff", accent: "#ffff00", contrast: 0 },
        appearance: "light" as const,
      },
      {
        label: "stress:neon-light:c100",
        variant: { base: "#101010", accent: "#e8e8e8", contrast: 100 },
        appearance: "light" as const,
      },
    ];

    for (const item of variantsToCheck) {
      const tokens = deriveCustomThemeTokens(item.variant, item.appearance);
      const insetL = hexToOklch(tokens.inset).L;
      const sidebarL = hexToOklch(tokens.sidebar).L;
      const surfaceL = hexToOklch(tokens.surface).L;
      const raisedL = hexToOklch(tokens.raised).L;

      expect(insetL, `${item.label}: inset < sidebar`).toBeLessThan(sidebarL);
      expect(sidebarL, `${item.label}: sidebar < surface`).toBeLessThan(surfaceL);
      expect(surfaceL, `${item.label}: surface <= raised`).toBeLessThanOrEqual(raisedL + 0.002);

      const audit = auditCustomThemeContrast(tokens);
      expect(audit.issues, `${item.label} WCAG issues`).toEqual([]);
      expect(audit.textOnSurface, `${item.label} text CR`).toBeGreaterThanOrEqual(7);
      expect(audit.buttonTextOnButton, `${item.label} button CR`).toBeGreaterThanOrEqual(4.5);
      expect(audit.accentOnSurface, `${item.label} accent CR`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("audits and auto-repairs low-contrast manual slot overrides while preserving user hues", () => {
    const broken = {
      base: "#18191e",
      accent: "#84cfa8",
      contrast: 50,
      overrides: {
        surface: "#1a1b20",
        text: "#2c2e38", // terrible contrast on #1a1b20
        accent: "#28362e", // terrible contrast on #1a1b20
      },
    };
    const beforeAudit = auditCustomThemeContrast(deriveCustomThemeTokens(broken, "dark"));
    expect(beforeAudit.grade).toBe("warn");
    expect(beforeAudit.issues).toContain("text");
    expect(beforeAudit.issues).toContain("accent");

    const repaired = autoFixCustomThemeVariant(broken, "dark");
    const afterAudit = auditCustomThemeContrast(deriveCustomThemeTokens(repaired, "dark"));
    expect(afterAudit.issues).toEqual([]);
    expect(afterAudit.textOnSurface).toBeGreaterThanOrEqual(7);
    expect(afterAudit.accentOnSurface).toBeGreaterThanOrEqual(4.5);
  });

  it("synthesizes harmonious opposite-appearance variants with derivePairedVariant", () => {
    const lightSeed = { base: "#f8f2e8", accent: "#9e4b2b", contrast: 62 };
    const pairedDark = derivePairedVariant(lightSeed, "dark");
    expect(pairedDark.contrast).toBe(62);
    expect(hexToOklch(pairedDark.base).L).toBeLessThan(0.3);
    expect(auditCustomThemeContrast(deriveCustomThemeTokens(pairedDark, "dark")).issues).toEqual([]);

    const pairedLight = derivePairedVariant(pairedDark, "light");
    expect(hexToOklch(pairedLight.base).L).toBeGreaterThan(0.95);
    expect(auditCustomThemeContrast(deriveCustomThemeTokens(pairedLight, "light")).issues).toEqual([]);
  });

  it("encodes and decodes share codes and raw JSON while safely rejecting invalid payloads", () => {
    const starter = CUSTOM_THEME_STARTERS[0];
    expect(starter).toBeDefined();
    if (!starter) return;
    const original = createCustomThemeFromStarter(starter, "Midnight Pine");
    original.dark.overrides = { surface: "#121815", userMessage: "#1c2b23" };

    const code = encodeCustomThemeCode(original);
    expect(code.startsWith(CUSTOM_THEME_CODE_PREFIX)).toBe(true);

    const decoded = decodeCustomThemeCode(code);
    expect(decoded).not.toBeNull();
    expect(decoded?.name).toBe("Midnight Pine");
    expect(decoded?.dark.base).toBe(original.dark.base);
    expect(decoded?.dark.overrides?.surface).toBe("#121815");
    expect(decoded?.dark.overrides?.userMessage).toBe("#1c2b23");
    // Fresh ID minted on import so it never collides with existing presets.
    expect(decoded?.id).not.toBe(original.id);

    const fromRawJson = decodeCustomThemeCode(
      JSON.stringify({
        name: "JSON Warm",
        dark: { base: "#1d1814", accent: "#e5b578", contrast: 55 },
      }),
    );
    expect(fromRawJson?.name).toBe("JSON Warm");
    // Missing light variant is auto-synthesized from dark.
    expect(hexToOklch(fromRawJson?.light.base ?? "#000000").L).toBeGreaterThan(0.95);

    expect(decodeCustomThemeCode("not-a-theme")).toBeNull();
    expect(decodeCustomThemeCode(`${CUSTOM_THEME_CODE_PREFIX}!!!badbase64`)).toBeNull();
    expect(decodeCustomThemeCode("{}")).toBeNull();

    const deduped = sanitizeCustomThemeList([original, original, { invalid: true }]);
    expect(deduped).toHaveLength(1);
  });

  it("hydrates custom theme CSS and launch surface synchronously in the zero-FOUC boot script", () => {
    const preset = createCustomThemeFromPalette("ramulus", "Custom Pine");
    preset.dark = { base: "#141d19", accent: "#78cfa0", contrast: 60 };
    const darkTokens = deriveCustomThemeTokens(preset.dark, "dark");

    const store = new Map<string, string>();
    const storageMock = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    const cache = syncCustomThemeBootCache(preset, preset, storageMock);
    expect(cache?.css).toContain(buildCustomThemeCss(deriveCustomThemeTokens(preset.light, "light"), darkTokens));
    storageMock.setItem(
      "ramulus.workbench.v1",
      JSON.stringify({
        state: { prefs: { theme: "neutral", appearance: "dark", customThemeId: preset.id } },
      }),
    );

    const styleMap = new Map<string, string>();
    const headChildren: Array<{ id: string; textContent: string }> = [];
    const docEl = {
      dataset: {} as Record<string, string>,
      lang: "",
      style: {
        backgroundColor: "",
        zoom: "",
        setProperty: (k: string, v: string) => styleMap.set(k, v),
      },
      hasAttribute: () => false,
      removeAttribute: () => {},
    };
    const meta = { content: "" };
    const doc = {
      documentElement: docEl,
      head: { appendChild: (el: { id: string; textContent: string }) => headChildren.push(el) },
      getElementById: (id: string) => headChildren.find((c) => c.id === id) ?? null,
      createElement: () => ({ id: "", textContent: "" }),
      querySelector: () => meta,
    };

    const run = new Function("document", "window", "localStorage", "navigator", generateWorkbenchBootScript());
    run(doc, { innerWidth: 1440, innerHeight: 900, matchMedia: () => ({ matches: false }) }, storageMock, {
      language: "zh-CN",
    });

    expect(store.has(CUSTOM_THEME_BOOT_CACHE_KEY)).toBe(true);
    expect(docEl.dataset.customTheme).toBe("true");
    expect(styleMap.get("--launch-surface")).toBe(darkTokens.surface);
    expect(meta.content).toBe(darkTokens.sidebar);
    run(doc, { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: false }) }, storageMock, {
      language: "zh-CN",
    });
    expect(meta.content).toBe(darkTokens.surface);
    expect(headChildren).toHaveLength(1);
    expect(headChildren[0]?.id).toBe("ramulus-custom-theme");
    expect(headChildren[0]?.textContent).toContain(`--surface:${darkTokens.surface}`);
  });
});
