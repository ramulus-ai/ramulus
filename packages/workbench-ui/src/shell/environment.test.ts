import { describe, expect, it } from "vitest";
import { generateWorkbenchBootScript } from "../theme-chrome.ts";
import {
  applyThemeAttributes,
  PALETTE_CHROME_COLORS,
  popSystemChromeOverride,
  pushSystemChromeOverride,
} from "../theme-transition.ts";
import { computeSeats, resolveDisplayScale, resolveFormTier } from "./context.ts";
import {
  applyCornerClearance,
  buildDeviceEnvironment,
  getDefaultDeviceName,
  getNativeDisplayCorners,
  readSafeAreaInsets,
  resolveCornerClearance,
  resolveFormFactor,
  setNativeDisplayCorners,
  setNativeSafeAreaInsets,
} from "./environment.ts";
import { dispatchNativeKeyboardEvent, getKeyboardState } from "./keyboard.ts";

describe("three-axis DeviceEnvironment, SafeArea, ThemeColor and KeyboardController", () => {
  it("prevents tablets from flipping to mobile tier when soft keyboard shrinks viewport below 500px", () => {
    // 820x1180 iPad portrait shrinks to 820x460 when soft keyboard opens under layout resize
    expect(resolveFormTier(820, 460)).toBe("mobile");
    expect(resolveFormTier(820, 460, "medium-sheet", { keyboardOpen: true, stableHeight: 1180 })).toBe("medium-sheet");

    const seats = computeSeats(820, 460, {
      sbw: 288,
      rbw: 308,
      left: true,
      right: false,
      prevTier: "medium-sheet",
      keyboardOpen: true,
      stableHeight: 1180,
    });
    expect(seats.tier).toBe("medium-sheet");
    expect(seats.compact).toBe(false);
  });

  it("classifies native Capacitor iPad as tablet (never phone) and enables keyboardAware on all tablet tiers", () => {
    const coarse = {
      primaryPointer: "coarse" as const,
      canHover: false,
      lastInput: "touch" as const,
      keyboardMode: "virtual" as const,
    };
    expect(resolveFormFactor("wide", "mobile", "ipados", "coarse")).toBe("tablet");
    expect(resolveFormFactor("medium-sheet", "mobile", "ipados", "coarse")).toBe("tablet");
    expect(resolveFormFactor("mobile", "mobile", "ios", "coarse")).toBe("phone");

    const ipadWide = buildDeviceEnvironment("wide", "mobile", coarse, "ipados");
    expect(ipadWide.formFactor).toBe("tablet");
    expect(ipadWide.keyboardAware).toBe(true);
    expect(ipadWide.multiHostCapable).toBe(true);
    expect(getDefaultDeviceName("ipados", "tablet")).toBe("iPad");
    expect(getDefaultDeviceName("ios", "phone")).toBe("iPhone");
    expect(getDefaultDeviceName("android", "tablet")).toBe("Android Tablet");
  });

  it("resolves native SafeArea insets cleanly without NaN/0 fallback", () => {
    setNativeSafeAreaInsets({ top: 59, right: 0, bottom: 34, left: 0 });
    const insets = readSafeAreaInsets(true);
    expect(insets.top).toBe(59);
    expect(insets.bottom).toBe(34);
    expect(document.documentElement.style.getPropertyValue("--sat-native")).toBe("59px");
    document.documentElement.style.zoom = "1.25";
    try {
      expect(readSafeAreaInsets(true).top).toBeCloseTo(59 / 1.25);
    } finally {
      document.documentElement.style.zoom = "";
      setNativeSafeAreaInsets({ top: 0, right: 0, bottom: 0, left: 0 });
    }
  });

  it("synchronizes <meta name='theme-color'> across all 6 palettes and immersive overrides", () => {
    const root = document.documentElement;
    root.dataset.tier = "mobile";
    applyThemeAttributes(root, "paper", "dark");
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    expect(meta?.content).toBe(PALETTE_CHROME_COLORS.paper.dark.surface);

    pushSystemChromeOverride({ id: "test-immersive", appearance: "dark", statusBarColor: "#0c0e0d", hidden: true });
    expect(meta?.content).toBe("#0c0e0d");
    popSystemChromeOverride("test-immersive");
    expect(meta?.content).toBe(PALETTE_CHROME_COLORS.paper.dark.surface);
  });

  it("deduplicates native keyboard inset against layout viewport shrink", () => {
    dispatchNativeKeyboardEvent({ height: 320, phase: "open" });
    expect(getKeyboardState().rawHeight).toBe(320);
    expect(getKeyboardState().open).toBe(true);
    dispatchNativeKeyboardEvent({ height: 0, phase: "closed" });
    expect(getKeyboardState().inset).toBe(0);
    expect(getKeyboardState().open).toBe(false);
  });

  it("applies display size exactly once through the available zoom mechanism", () => {
    // Electron Desktop delegates zoom natively without CSS double-scaling
    expect(resolveDisplayScale(1.5, true)).toEqual({ effectiveZoom: 1.5, nativeZoom: 1.5, cssZoom: 1 });
    // Web Desktop applies CSS zoom on :root
    expect(resolveDisplayScale(1.5, false)).toEqual({ effectiveZoom: 1.5, nativeZoom: 1, cssZoom: 1.5 });
    expect(resolveDisplayScale(Number.NaN, false).cssZoom).toBe(1);
  });

  it("solves display rounded-corner clearances across Android 12+ RoundedCorner, iOS, H5 fullscreen, PWA, and presets", () => {
    // 1. Android 12+ flagship with 52dp physical corners and hidden gesture bar (sab = 0)
    const androidHiddenBar = resolveCornerClearance({
      cornerFit: "auto",
      tier: "mobile",
      runtime: "capacitor-android",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: false,
      insets: { top: 34, right: 0, bottom: 0, left: 0 },
      viewport: { w: 412, h: 915 },
      nativeCorners: { topLeft: 52, topRight: 52, bottomRight: 52, bottomLeft: 52 },
    });
    expect(androidHiddenBar.topFloor).toBe(18);
    expect(androidHiddenBar.bottomFloor).toBe(18);
    // Top bar already sits at 34dp, so top horizontal corner cut is negligible; bottom clears 52dp corner curve.
    expect(androidHiddenBar.topLeftX).toBeLessThan(androidHiddenBar.bottomLeftX);
    expect(androidHiddenBar.bottomLeftX).toBeGreaterThanOrEqual(18);
    expect(androidHiddenBar.sheetFloat).toBe(10);
    expect(androidHiddenBar.sheetBottomRadius).toBe(42); // concentric: 52 - 10

    // 2. Android 12+ square-corner device reports {0,0,0,0} authoritatively (zero wasted margin)
    const androidSquare = resolveCornerClearance({
      cornerFit: "auto",
      tier: "mobile",
      runtime: "capacitor-android",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: true,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 412, h: 915 },
      nativeCorners: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
    });
    expect(androidSquare.topFloor).toBe(0);
    expect(androidSquare.bottomFloor).toBe(0);
    expect(androidSquare.bottomLeftX).toBe(0);
    expect(androidSquare.sheetFloat).toBe(10);
    expect(androidSquare.sheetBottomRadius).toBe(28);

    // 3. Landscape single-side punch-hole: notch side (left = 36) needs 0 extra X; non-notch side (right = 0) is protected
    const androidLandscape = resolveCornerClearance({
      cornerFit: "auto",
      tier: "mobile",
      runtime: "capacitor-android",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: true,
      insets: { top: 0, right: 0, bottom: 0, left: 36 },
      viewport: { w: 915, h: 412 },
      nativeCorners: { topLeft: 48, topRight: 48, bottomRight: 48, bottomLeft: 48 },
    });
    expect(androidLandscape.topLeftX).toBe(0);
    expect(androidLandscape.bottomLeftX).toBe(0);
    expect(androidLandscape.topRightX).toBeGreaterThanOrEqual(18);
    expect(androidLandscape.bottomRightX).toBeGreaterThanOrEqual(18);
    expect(androidLandscape.sheetFloat).toBe(8);

    // 4. H5 Fullscreen on tall Android phone (no native RoundedCorner): automatic 4-corner floor activates
    const h5Fullscreen = resolveCornerClearance({
      cornerFit: "auto",
      tier: "mobile",
      runtime: "browser",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: true,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 393, h: 873 },
      nativeCorners: null,
    });
    expect(h5Fullscreen.topFloor).toBeGreaterThanOrEqual(14);
    expect(h5Fullscreen.bottomFloor).toBeGreaterThanOrEqual(14);
    expect(h5Fullscreen.topLeftX).toBeGreaterThanOrEqual(16);
    expect(h5Fullscreen.bottomRightX).toBeGreaterThanOrEqual(16);
    expect(h5Fullscreen.sheetBottomRadius).toBe(36);

    // 5. Normal non-fullscreen Android mobile browser: zero corner floor inflation
    const h5Normal = resolveCornerClearance({
      cornerFit: "auto",
      tier: "mobile",
      runtime: "browser",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: false,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 393, h: 780 },
      nativeCorners: null,
    });
    expect(h5Normal.topFloor).toBe(0);
    expect(h5Normal.bottomFloor).toBe(0);
    expect(h5Normal.topLeftX).toBe(0);
    expect(h5Normal.bottomLeftX).toBe(0);
    expect(h5Normal.sheetFloat).toBe(10);

    // 6. Android PWA standalone: protects bottom corners when gesture pill is hidden without inflating top under status bar
    const pwaAndroid = resolveCornerClearance({
      cornerFit: "auto",
      tier: "mobile",
      runtime: "pwa-standalone",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: false,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 393, h: 851 },
      nativeCorners: null,
    });
    expect(pwaAndroid.topFloor).toBe(0);
    expect(pwaAndroid.bottomFloor).toBeGreaterThanOrEqual(14);
    expect(pwaAndroid.bottomRightX).toBeGreaterThanOrEqual(16);

    // 7. iPhone 16 Pro portrait: never double-pads top/bottom safe areas, yields concentric floating sheet radius
    const iphonePortrait = resolveCornerClearance({
      cornerFit: "auto",
      tier: "mobile",
      runtime: "capacitor-ios",
      os: "ios",
      primaryPointer: "coarse",
      fullscreen: false,
      insets: { top: 59, right: 0, bottom: 34, left: 0 },
      viewport: { w: 393, h: 852 },
      nativeCorners: null,
    });
    expect(iphonePortrait.topLeftX).toBe(0);
    expect(iphonePortrait.topRightX).toBe(0);
    expect(iphonePortrait.sheetBottomRadius).toBe(42);

    // 8. Explicit presets: `large` pushes concentric geometry; `off` zeroes everything including floating sheets
    const largePreset = resolveCornerClearance({
      cornerFit: "large",
      tier: "mobile",
      runtime: "browser",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: false,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 390, h: 844 },
    });
    expect(largePreset.radii.bottomLeft).toBe(54);
    expect(largePreset.sheetBottomRadius).toBe(44);

    const offPreset = resolveCornerClearance({
      cornerFit: "off",
      tier: "mobile",
      runtime: "browser",
      os: "android",
      primaryPointer: "coarse",
      fullscreen: true,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 390, h: 844 },
      nativeCorners: { topLeft: 54, topRight: 54, bottomRight: 54, bottomLeft: 54 },
    });
    expect(offPreset.topFloor).toBe(0);
    expect(offPreset.bottomFloor).toBe(0);
    expect(offPreset.sheetFloat).toBe(0);
    expect(offPreset.sheetBottomRadius).toBe(0);

    // Native corner setter & DOM application round-trip
    setNativeDisplayCorners({ topLeft: 50, topRight: 50, bottomRight: 50, bottomLeft: 50 });
    expect(getNativeDisplayCorners()).toEqual({ topLeft: 50, topRight: 50, bottomRight: 50, bottomLeft: 50 });
    applyCornerClearance(largePreset, "large");
    expect(document.documentElement.dataset.cornerFit).toBe("large");
    expect(document.documentElement.dataset.sheetFloat).toBe("on");
    expect(document.documentElement.style.getPropertyValue("--sheet-bottom-r-raw")).toBe("44px");
    applyCornerClearance(offPreset, "off");
    expect(document.documentElement.dataset.cornerFit).toBe("off");
    expect(document.documentElement.dataset.sheetFloat).toBeUndefined();
    setNativeDisplayCorners(null);
    expect(getNativeDisplayCorners()).toBeNull();
  });

  it("classifies wide landscape Android Desktop-site tablets as tablet and applies corner clearance on tablet PWA standalone", () => {
    // Landscape Android >=10" Chrome "Desktop site" reports Linux UA with coarse pointer and no hover
    expect(resolveFormFactor("wide", "web", "linux", "coarse", false)).toBe("tablet");
    expect(resolveFormFactor("wide", "web", "linux", "fine", true)).toBe("desktop");

    // Landscape iPadOS PWA standalone (1180x820) and Android tablet PWA standalone (1280x800) clear bezel corners
    const ipadPwa = resolveCornerClearance({
      cornerFit: "auto",
      tier: "wide",
      runtime: "pwa-standalone",
      os: "ipados",
      primaryPointer: "coarse",
      fullscreen: false,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 1180, h: 820 },
      nativeCorners: null,
    });
    expect(ipadPwa.bottomFloor).toBeGreaterThan(0);
    expect(ipadPwa.bottomLeftX).toBeGreaterThan(0);

    const androidTabletPwa = resolveCornerClearance({
      cornerFit: "auto",
      tier: "wide",
      runtime: "pwa-standalone",
      os: "linux",
      primaryPointer: "coarse",
      fullscreen: false,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 1280, h: 800 },
      nativeCorners: null,
    });
    expect(androidTabletPwa.bottomFloor).toBeGreaterThan(0);
    expect(androidTabletPwa.bottomLeftX).toBeGreaterThan(0);

    // Non-fullscreen desktop browser still gets zero corner inflation
    const desktopBrowser = resolveCornerClearance({
      cornerFit: "auto",
      tier: "wide",
      runtime: "browser",
      os: "macos",
      primaryPointer: "fine",
      fullscreen: false,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      viewport: { w: 1440, h: 900 },
      nativeCorners: null,
    });
    expect(desktopBrowser.bottomFloor).toBe(0);
    expect(desktopBrowser.bottomLeftX).toBe(0);
  });

  it("emits sidebar theme-color on tablet/desktop cold boot and surface theme-color on mobile", () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }
    const script = generateWorkbenchBootScript();
    try {
      const runBoot = new Function(script);
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 640 });
      runBoot();
      expect(meta.content).toBe(PALETTE_CHROME_COLORS.neutral.light.sidebar);

      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
      runBoot();
      expect(meta.content).toBe(PALETTE_CHROME_COLORS.neutral.light.surface);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
    }
  });
});
