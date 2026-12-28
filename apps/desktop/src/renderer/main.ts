// Minimal renderer entry point: stays free of heavy static imports so module or bridge errors
// always render a recoverable error state rather than freezing on static HTML.
import type { RamulusDesktopBridge } from "../preload/index.ts";
import { runDesktopBoot } from "./boot.ts";

declare global {
  interface Window {
    ramulusDesktop?: RamulusDesktopBridge;
  }
}

const root = document.getElementById("root");
const shell = root?.querySelector<HTMLElement>(".boot-shell");
const status = document.getElementById("startup-status");
const retry = document.getElementById("startup-retry");
if (!root || !shell || !status || !(retry instanceof HTMLButtonElement)) {
  throw new Error("Desktop renderer entry is incomplete");
}

// React schedules its first render. Keep the launch surface styled until that
// commit replaces it, including while a slow start or a retry is visible.
const bootObserver = new MutationObserver(() => {
  if (root.contains(shell)) return;
  bootObserver.disconnect();
  document.documentElement.removeAttribute("data-booting");
});
bootObserver.observe(root, { childList: true });

void runDesktopBoot({
  elements: {
    root,
    shell,
    status,
    detail: document.getElementById("startup-detail"),
    retry,
  },
  documentElement: document.documentElement,
  win: {
    get ramulusDesktop() {
      return window.ramulusDesktop;
    },
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    localStorage: window.localStorage,
    navigator: window.navigator,
    matchMedia: window.matchMedia?.bind(window),
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    reload: () => location.reload(),
  },
  loadApp: (locale) =>
    Promise.all([
      import("./bootstrap.ts"),
      import("@ramulus/i18n/runtime").then((mod) => mod.loadCatalog(locale)).catch(() => {}),
    ]).then(([mod]) => mod),
});
