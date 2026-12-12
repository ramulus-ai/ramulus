import { useSyncExternalStore } from "react";
import { useT } from "../i18n.tsx";
import type { FullscreenControl, WindowHints } from "../platform.ts";
import { useShell } from "./context.ts";

const subscribeNone = () => () => {};
const getInactive = () => false;
const getUnavailable = () => null;

function subscribeDisplayFullscreen(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mq = window.matchMedia("(display-mode: fullscreen)");
  mq.addEventListener?.("change", onChange);
  return () => mq.removeEventListener?.("change", onChange);
}

function isDisplayFullscreen(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(display-mode: fullscreen)").matches;
  } catch {
    return false;
  }
}

function useWindowFullscreen(fullscreen?: FullscreenControl) {
  return useSyncExternalStore(fullscreen?.subscribe ?? subscribeNone, fullscreen?.isActive ?? getInactive);
}

/** True when either the browser/window Fullscreen API or CSS `(display-mode: fullscreen)` is active. */
export function useDisplayFullscreen(fullscreen?: FullscreenControl): boolean {
  const apiActive = useWindowFullscreen(fullscreen);
  const mediaActive = useSyncExternalStore(subscribeDisplayFullscreen, isDisplayFullscreen, getInactive);
  return apiActive || mediaActive;
}

export function useWindowTrafficLights(windowHints?: WindowHints) {
  const fullscreen = useWindowFullscreen(windowHints?.trafficLights ? windowHints.fullscreen : undefined);
  return windowHints?.trafficLights === true && !fullscreen;
}

export function useFullscreenAction() {
  const { platform, overlays } = useShell();
  const t = useT();
  const fullscreen = platform.window?.fullscreen;
  const active = useWindowFullscreen(fullscreen);
  if (!fullscreen) return null;
  return {
    active,
    label: t(active ? "fullscreen.exit" : "fullscreen.enter"),
    icon: active ? ("fullscreenExit" as const) : ("fullscreen" as const),
    run: () => {
      void fullscreen.toggle().catch(() => overlays.toast(t("fullscreen.failed"), { kind: "err" }));
    },
  };
}

export function useWebAppInstallation() {
  const { platform, overlays } = useShell();
  const t = useT();
  const installation = platform.webApp;
  const state = useSyncExternalStore(
    installation?.subscribe ?? subscribeNone,
    installation?.getState ?? getUnavailable,
  );
  return {
    state,
    prompt: () => {
      void installation?.prompt().catch(() => overlays.toast(t("webApp.installFailed"), { kind: "err" }));
    },
  };
}
