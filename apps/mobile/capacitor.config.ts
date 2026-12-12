// Capacitor 8 runtime configuration for @ramulus/mobile (iOS / iPadOS / Android).
// Typed directly against official `@capacitor/cli` + installed `@capacitor/*` plugin augmentations
// so dead keys and schema mismatches fail at compile time.
import type { CapacitorConfig } from "@capacitor/cli";
import { KeyboardResize } from "@capacitor/keyboard";

const config: CapacitorConfig = {
  appId: "dev.ramulus.mobile",
  appName: "Ramulus",
  webDir: "dist",
  backgroundColor: "#ffffff",
  ios: {
    contentInset: "never",
    preferredContentMode: "recommended",
    allowsLinkPreview: false,
  },
  android: {
    // Allow private LAN http:// Host pairing/connections from the bundled https://localhost WebView.
    // Outbound routes remain strictly constrained by HostRoute in @ramulus/core (private/local LAN only).
    allowMixedContent: true,
  },
  server: {
    androidScheme: "https",
    iosScheme: "capacitor",
  },
  plugins: {
    SystemBars: {
      // On Android, first-party RamulusNativeChrome owns edge-to-edge WindowInsets + frame-synced IME
      // animation so decorView is never resized/padded on keyboard open (zero 100dvh thrash or double-offset).
      // SystemBars.setStyle / show / hide remain active on both iOS and Android.
      insetsHandling: "disable",
      initialViewportFitValueHint: "cover",
    },
    StatusBar: {
      overlaysWebView: true,
    },
    Keyboard: {
      resize: KeyboardResize.None,
      resizeOnFullScreen: false,
      // Disable per-show `getComputedStyle(document.body)` JS eval; Ramulus owns window canvas tinting natively.
      autoBackdropColor: "off",
    },
    SplashScreen: {
      // The HTML entry dismisses this immediately. The native timeout also works if JS fails.
      launchAutoHide: true,
      launchShowDuration: 15000,
      launchFadeOutDuration: 180,
    },
    PushNotifications: {
      presentationOptions: ["badge", "sound", "alert"],
    },
    LocalNotifications: {
      smallIcon: "ic_stat_ramulus",
      iconColor: "#2f6b55",
    },
  },
};

export default config;
