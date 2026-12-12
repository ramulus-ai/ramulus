// Radial View Transitions animation for switching color palettes and light/dark appearance,
// plus dynamic `<meta name="theme-color">` and native mobile/tablet status-bar chrome synchronization.
import { flushSync } from "react-dom";
import type { ResolvedWindowAppearance, SystemChromeOptions, WindowAppearance } from "./platform.ts";
import {
  buildCustomThemeCss,
  CUSTOM_THEME_STYLE_ID,
  deriveCustomThemeTokens,
  resolveActiveCustomThemePreset,
} from "./state/custom-themes.ts";
import type { Appearance, Palette, Prefs, UiStore } from "./state/ui-store.ts";
import { PALETTE_CHROME_COLORS, type PaletteChromeColorSet } from "./theme-chrome.ts";

export type ResolvedAppearance = ResolvedWindowAppearance;
export { PALETTE_CHROME_COLORS };

export interface SystemChromeOverride {
  id: string;
  appearance: ResolvedAppearance;
  statusBarColor: string;
  navigationBarColor?: string;
  hidden?: boolean;
}

const chromeOverrideStack: SystemChromeOverride[] = [];
let activeSystemChromeBridge: ((opts: SystemChromeOptions) => Promise<void>) | undefined;
let lastThemeState: {
  root: HTMLElement | null;
  theme: Palette;
  appearance: ResolvedAppearance;
  customChrome: PaletteChromeColorSet | null;
} = {
  root: null,
  theme: "neutral",
  appearance: "light",
  customChrome: null,
};

let lastSyncedChromeSignature: string | null = null;

export function registerSystemChromeBridge(fn: ((opts: SystemChromeOptions) => Promise<void>) | undefined): void {
  activeSystemChromeBridge = fn;
  lastSyncedChromeSignature = null;
}

/** Updates `<meta name="theme-color">` and native Capacitor StatusBar/NavigationBar to match the active palette or immersive override. */
export function syncSystemChromeColor(
  root: HTMLElement | null | undefined,
  theme: Palette,
  appearance: ResolvedAppearance,
  customChrome?: PaletteChromeColorSet | null,
): void {
  const effectiveCustomChrome = customChrome === undefined ? lastThemeState.customChrome : customChrome;
  lastThemeState = { root: root ?? lastThemeState.root, theme, appearance, customChrome: effectiveCustomChrome };
  const doc = root?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const topOverride = chromeOverrideStack[chromeOverrideStack.length - 1];
  const paletteSet =
    effectiveCustomChrome ?? PALETTE_CHROME_COLORS[theme]?.[appearance] ?? PALETTE_CHROME_COLORS.neutral[appearance];
  const tier = root?.dataset.tier;
  const baseColor = tier === "mobile" ? paletteSet.surface : paletteSet.sidebar;
  const resolvedAppearance = topOverride?.appearance ?? appearance;
  const statusBarColor = topOverride?.statusBarColor ?? baseColor;
  const navigationBarColor = topOverride?.navigationBarColor ?? paletteSet.surface;

  if (doc?.head) {
    let meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = doc.createElement("meta");
      meta.name = "theme-color";
      doc.head.appendChild(meta);
    }
    if (meta.content !== statusBarColor) {
      meta.content = statusBarColor;
    }
  }

  if (activeSystemChromeBridge) {
    const hidden = topOverride?.hidden;
    const signature = `${resolvedAppearance}|${statusBarColor}|${navigationBarColor}|1|${hidden === undefined ? "" : hidden ? "1" : "0"}`;
    if (signature !== lastSyncedChromeSignature) {
      lastSyncedChromeSignature = signature;
      void activeSystemChromeBridge({
        appearance: resolvedAppearance,
        statusBarColor,
        navigationBarColor,
        overlay: true,
        ...(hidden !== undefined ? { hidden } : {}),
      }).catch(() => {
        if (lastSyncedChromeSignature === signature) lastSyncedChromeSignature = null;
      });
    }
  }
}

/** Pushes an immersive system chrome override (e.g. dark ImageLightbox or Computer fullscreen). */
export function pushSystemChromeOverride(override: SystemChromeOverride): void {
  const idx = chromeOverrideStack.findIndex((o) => o.id === override.id);
  if (idx >= 0) chromeOverrideStack.splice(idx, 1);
  chromeOverrideStack.push(override);
  syncSystemChromeColor(
    lastThemeState.root,
    lastThemeState.theme,
    lastThemeState.appearance,
    lastThemeState.customChrome,
  );
}

/** Removes an immersive system chrome override and restores the active palette tint. */
export function popSystemChromeOverride(id: string): void {
  const idx = chromeOverrideStack.findIndex((o) => o.id === id);
  if (idx < 0) return;
  chromeOverrideStack.splice(idx, 1);
  syncSystemChromeColor(
    lastThemeState.root,
    lastThemeState.theme,
    lastThemeState.appearance,
    lastThemeState.customChrome,
  );
}

export interface Point {
  x: number;
  y: number;
}

export type ThemeTransitionOrigin =
  | Point
  | Element
  | { clientX: number; clientY: number; currentTarget?: EventTarget | null }
  | null
  | undefined;

export interface ThemeTransitionOptions {
  setWindowAppearance?: ((appearance: WindowAppearance) => Promise<ResolvedWindowAppearance>) | undefined;
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
  skipTransition?: () => void;
}

type StartViewTransition = (update: () => void | Promise<void>) => ViewTransitionLike;

const SMALL_CONTROL_MAX = 48;
const DEFAULT_DURATION_MS = 680;
const DEFAULT_EASING = "cubic-bezier(0.42, 0, 0.28, 1)";
const CLEANUP_GRACE_MS = 400;
const ENTRANCE_ANIMATION_NAMES = new Set([
  "ob-open",
  "ob-step-in",
  "ob-rpv-pop",
  "set-page-in",
  "pop-in",
  "rise",
  "fade",
  "sheet-in",
  "wiz-in",
]);

function finishInFlightEntranceAnimations(): void {
  if (typeof document === "undefined" || typeof document.getAnimations !== "function") return;
  try {
    for (const anim of document.getAnimations()) {
      if (anim.playState !== "running") continue;
      const name = (anim as CSSAnimation).animationName;
      if (typeof name === "string" && ENTRANCE_ANIMATION_NAMES.has(name)) {
        anim.finish();
      }
    }
  } catch {
    // Ignore environments with partial Web Animations implementations.
  }
}

export type ThemeTransitionPatch = Partial<
  Pick<Prefs, "theme" | "darkTheme" | "customThemeId" | "darkCustomThemeId" | "appearance">
>;

let transitionSeq = 0;
let activeTransition: ViewTransitionLike | null = null;
let activeAnimation: Animation | null = null;
let cleanupTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPatch: ThemeTransitionPatch | null = null;

function resolveAppearance(appearance: Appearance): ResolvedAppearance {
  if (appearance !== "system") return appearance;
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveEffectivePalette(
  theme: Palette,
  darkTheme: Palette | null | undefined,
  resolved: ResolvedAppearance,
): Palette {
  return resolved === "dark" && darkTheme ? darkTheme : theme;
}

let customThemeCssSeq = 0;

export function applyCustomThemeToDocument(
  root: HTMLElement,
  prefs: Prefs,
  resolved: ResolvedAppearance,
): PaletteChromeColorSet | null {
  const doc = root.ownerDocument;
  const dual = prefs.darkTheme !== null;
  const lightPreset = resolveActiveCustomThemePreset(
    prefs.customThemes,
    prefs.customThemeId,
    prefs.darkCustomThemeId,
    dual,
    "light",
  );
  const darkPreset = resolveActiveCustomThemePreset(
    prefs.customThemes,
    prefs.customThemeId,
    prefs.darkCustomThemeId,
    dual,
    "dark",
  );
  const activePreset = resolved === "dark" ? darkPreset : lightPreset;
  let styleEl = doc?.getElementById(CUSTOM_THEME_STYLE_ID) as HTMLStyleElement | null;

  if (!activePreset) {
    if (root.dataset.customTheme) {
      delete root.dataset.customTheme;
      delete root.dataset.customThemeRev;
    }
    if (styleEl && !lightPreset && !darkPreset) {
      styleEl.textContent = "";
    }
    return null;
  }

  const lightTokens = lightPreset ? deriveCustomThemeTokens(lightPreset.light, "light") : null;
  const darkTokens = darkPreset ? deriveCustomThemeTokens(darkPreset.dark, "dark") : null;
  const css = buildCustomThemeCss(lightTokens, darkTokens);
  let changed = root.dataset.customTheme !== "true";
  if (doc?.head) {
    if (!styleEl) {
      styleEl = doc.createElement("style");
      styleEl.id = CUSTOM_THEME_STYLE_ID;
      doc.head.appendChild(styleEl);
    }
    if (styleEl.textContent !== css) {
      styleEl.textContent = css;
      changed = true;
    }
  }
  root.dataset.customTheme = "true";
  if (changed) {
    customThemeCssSeq += 1;
    root.dataset.customThemeRev = String(customThemeCssSeq);
  }
  const activeTokens = resolved === "dark" ? darkTokens : lightTokens;
  if (!activeTokens) return null;
  return { surface: activeTokens.surface, sidebar: activeTokens.sidebar };
}

export function applyThemeAttributes(
  root: HTMLElement,
  theme: Palette,
  appearance: Appearance,
  resolvedOverride?: ResolvedAppearance,
  darkTheme?: Palette | null,
  customChrome?: PaletteChromeColorSet | null,
): ResolvedAppearance {
  const resolved = resolvedOverride ?? resolveAppearance(appearance);
  const effectiveTheme = resolveEffectivePalette(theme, darkTheme, resolved);
  if (root.dataset.theme !== effectiveTheme) root.dataset.theme = effectiveTheme;
  if (root.dataset.appearance !== resolved) root.dataset.appearance = resolved;
  syncSystemChromeColor(root, effectiveTheme, resolved, customChrome ?? null);
  return resolved;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function elementCenter(el: unknown): { x: number; y: number; width: number; height: number } | null {
  if (!el || typeof el !== "object" || typeof (el as Element).getBoundingClientRect !== "function") return null;
  const rect = (el as Element).getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return null;
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    width: rect.width,
    height: rect.height,
  };
}

export function resolveTransitionOrigin(origin: ThemeTransitionOrigin, vw: number, vh: number): Point {
  const fallback = { x: vw / 2, y: vh / 2 };
  if (!origin) return fallback;
  if ("x" in origin && "y" in origin) {
    return { x: clamp(origin.x, 0, vw), y: clamp(origin.y, 0, vh) };
  }
  if ("clientX" in origin && "clientY" in origin) {
    const box = elementCenter(origin.currentTarget);
    // Small circular dots and compact icon buttons look cleanest when the wave blooms concentrically from their center.
    if (box && box.width > 0 && box.width <= SMALL_CONTROL_MAX && box.height > 0 && box.height <= SMALL_CONTROL_MAX) {
      return { x: clamp(box.x, 0, vw), y: clamp(box.y, 0, vh) };
    }
    if (origin.clientX > 0 || origin.clientY > 0) {
      return { x: clamp(origin.clientX, 0, vw), y: clamp(origin.clientY, 0, vh) };
    }
    if (box) return { x: clamp(box.x, 0, vw), y: clamp(box.y, 0, vh) };
    return fallback;
  }
  const box = elementCenter(origin);
  if (box) return { x: clamp(box.x, 0, vw), y: clamp(box.y, 0, vh) };
  return fallback;
}

function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_DURATION_MS;
  if (trimmed.endsWith("ms")) {
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DURATION_MS;
  }
  if (trimmed.endsWith("s")) {
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : DEFAULT_DURATION_MS;
  }
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DURATION_MS;
}

function computeDurationMs(endRadius: number, baseMs: number): number {
  const scaled = baseMs * (0.82 + endRadius / 5600);
  return Math.round(clamp(scaled, baseMs * 0.88, baseMs * 1.15));
}

function clearWatchdog() {
  if (cleanupTimer !== null) {
    clearTimeout(cleanupTimer);
    cleanupTimer = null;
  }
}

function finishTransition(seq: number, root: HTMLElement) {
  if (seq !== transitionSeq) return;
  clearWatchdog();
  pendingPatch = null;
  activeAnimation = null;
  activeTransition = null;
  if (root.dataset.themeTransition === "radial") delete root.dataset.themeTransition;
}

function runRadialTransition(
  ui: UiStore,
  patch: ThemeTransitionPatch,
  point: Point,
  vw: number,
  vh: number,
  resolvedOverride?: ResolvedAppearance,
): void {
  const prev = ui.getState().prefs;
  const mergedPatch: ThemeTransitionPatch = {
    ...(pendingPatch ?? {}),
    ...patch,
  };
  const nextPrefs: Prefs = { ...prev, ...mergedPatch };
  const nextTheme = nextPrefs.theme;
  const nextDarkTheme = nextPrefs.darkTheme;
  const nextAppearance = nextPrefs.appearance;
  const prevResolved =
    typeof document !== "undefined" &&
    (document.documentElement.dataset.appearance === "light" || document.documentElement.dataset.appearance === "dark")
      ? document.documentElement.dataset.appearance
      : resolveAppearance(prev.appearance);
  const nextResolved = resolvedOverride ?? resolveAppearance(nextAppearance);
  const prevEffective = resolveEffectivePalette(prev.theme, prev.darkTheme, prevResolved);
  const nextEffective = resolveEffectivePalette(nextTheme, nextDarkTheme, nextResolved);
  const prevCustomId = prevResolved === "dark" && prev.darkTheme !== null ? prev.darkCustomThemeId : prev.customThemeId;
  const nextCustomId =
    nextResolved === "dark" && nextPrefs.darkTheme !== null ? nextPrefs.darkCustomThemeId : nextPrefs.customThemeId;
  const visualChange =
    nextEffective !== prevEffective || nextResolved !== prevResolved || nextCustomId !== prevCustomId;

  const commit = (sync: boolean) => {
    pendingPatch = null;
    const applyStore = () => ui.getState().set((s) => ({ prefs: { ...s.prefs, ...mergedPatch } }));
    if (sync) {
      try {
        flushSync(applyStore);
      } catch {
        applyStore();
      }
    } else {
      applyStore();
    }
    if (typeof document !== "undefined") {
      const latestPrefs = ui.getState().prefs;
      const customChrome = applyCustomThemeToDocument(document.documentElement, latestPrefs, nextResolved);
      applyThemeAttributes(
        document.documentElement,
        latestPrefs.theme,
        latestPrefs.appearance,
        resolvedOverride,
        latestPrefs.darkTheme,
        customChrome,
      );
    }
  };

  if (!visualChange || typeof document === "undefined" || typeof window === "undefined") {
    commit(false);
    return;
  }

  if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    commit(false);
    return;
  }

  const root = document.documentElement;
  const startViewTransition = (document as Document & { startViewTransition?: StartViewTransition })
    .startViewTransition;
  if (typeof startViewTransition !== "function" || typeof root.animate !== "function") {
    commit(false);
    return;
  }

  // Settle any previous in-flight theme wave cleanly before starting a new one.
  clearWatchdog();
  activeAnimation?.cancel();
  activeAnimation = null;
  activeTransition?.skipTransition?.();
  activeTransition = null;

  const { x, y } = point;
  const endRadius = Math.hypot(Math.max(x, vw - x), Math.max(y, vh - y));
  const styles = globalThis.getComputedStyle?.(root);
  const easing = styles?.getPropertyValue("--ease-theme").trim() || DEFAULT_EASING;
  const duration = computeDurationMs(endRadius, parseDurationMs(styles?.getPropertyValue("--motion-theme") ?? ""));

  pendingPatch = mergedPatch;
  const seq = ++transitionSeq;
  finishInFlightEntranceAnimations();
  root.dataset.themeTransition = "radial";

  let transition: ViewTransitionLike;
  try {
    transition = startViewTransition.call(document, async () => {
      // If a newer click already superseded this transition before its callback ran, skip without clobbering state.
      if (seq !== transitionSeq) return;
      commit(true);
      // Let MutationObserver listeners (e.g. TerminalView) flush before the new snapshot is captured.
      await Promise.resolve();
    });
  } catch {
    finishTransition(seq, root);
    commit(false);
    return;
  }

  activeTransition = transition;
  // Guarantee cleanup even if the browser/Electron compositor drops or stalls `finished`.
  cleanupTimer = setTimeout(() => {
    if (seq !== transitionSeq) return;
    activeAnimation?.cancel();
    activeTransition?.skipTransition?.();
    finishTransition(seq, root);
  }, duration + CLEANUP_GRACE_MS);

  void transition.ready
    .then(() => {
      if (seq !== transitionSeq) return;
      activeAnimation = root.animate(
        {
          clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${endRadius}px at ${x}px ${y}px)`],
        },
        {
          duration,
          easing,
          fill: "both",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    })
    .catch(() => {
      // Transition was skipped or interrupted.
    });

  void transition.finished
    .catch(() => {})
    .finally(() => {
      finishTransition(seq, root);
    });
}

/**
 * Updates theme / appearance prefs with a radial View Transitions reveal spreading outward from `origin`.
 * Synchronizes native window vibrancy appearance when running inside Electron Desktop.
 */
export function transitionThemePrefs(
  ui: UiStore,
  patch: ThemeTransitionPatch,
  origin?: ThemeTransitionOrigin,
  options?: ThemeTransitionOptions,
): void {
  const prev = ui.getState().prefs;
  const vw = typeof window !== "undefined" ? window.innerWidth || document.documentElement.clientWidth || 1 : 1;
  const vh = typeof window !== "undefined" ? window.innerHeight || document.documentElement.clientHeight || 1 : 1;
  const point = resolveTransitionOrigin(origin, vw, vh);

  const setWindowAppearance = options?.setWindowAppearance;
  if (patch.appearance === "system" && prev.appearance !== "system" && setWindowAppearance) {
    // Switching back to "system" on Desktop restores nativeTheme.themeSource first so we know the real OS mode.
    const pendingSeq = ++transitionSeq;
    void setWindowAppearance("system")
      .then((resolved) => {
        if (pendingSeq !== transitionSeq) return;
        runRadialTransition(ui, patch, point, vw, vh, resolved);
      })
      .catch(() => {
        if (pendingSeq !== transitionSeq) return;
        runRadialTransition(ui, patch, point, vw, vh);
      });
    return;
  }

  if (patch.appearance && patch.appearance !== prev.appearance && setWindowAppearance) {
    void setWindowAppearance(patch.appearance).catch(() => {});
  }

  runRadialTransition(ui, patch, point, vw, vh);
}
