import { Capacitor } from "@capacitor/core";
import { SplashScreen } from "@capacitor/splash-screen";

if (Capacitor.getPlatform() === "ios") {
  // #client-boot already renders the identical centered branch mark, so hand off immediately without double-fading.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => void SplashScreen.hide({ fadeOutDuration: 0 }).catch(() => {}));
  });
} else if (Capacitor.isNativePlatform()) {
  // Android's launch screen can hold the pre-draw pass until hide() is called.
  void SplashScreen.hide().catch(() => {});
}

const localePromise = import("@ramulus/i18n/runtime")
  .then((mod) => mod.loadCatalog(mod.resolveSavedLocale()))
  .catch(() => {});
const mainPromise = import("./main.ts");

// Start loading saved Host bindings, IDB caches, snapshot revalidation, and active-thread prefetch
// immediately in parallel with the lazy locale catalog chunk; `<Workbench>` mounts once `localePromise` settles.
void mainPromise.then(({ startMobileWorkbench }) => {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing #root mount element");
  void startMobileWorkbench(root, { catalogReady: localePromise });
});
