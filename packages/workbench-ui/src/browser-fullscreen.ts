import type { FullscreenControl } from "./platform.ts";

type WebKitDocument = Document & {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};

type WebKitRoot = HTMLElement & { webkitRequestFullscreen?: () => void };

export function createBrowserFullscreen(doc: WebKitDocument): FullscreenControl | undefined {
  const root: WebKitRoot = doc.documentElement;
  const standard =
    doc.fullscreenEnabled && typeof root.requestFullscreen === "function" && typeof doc.exitFullscreen === "function";
  const webkit =
    doc.webkitFullscreenEnabled &&
    typeof root.webkitRequestFullscreen === "function" &&
    typeof doc.webkitExitFullscreen === "function";
  if (!standard && !webkit) return undefined;

  const event = standard ? "fullscreenchange" : "webkitfullscreenchange";
  const isActive = () => Boolean(standard ? doc.fullscreenElement : doc.webkitFullscreenElement);
  return {
    isActive,
    subscribe(onChange) {
      doc.addEventListener(event, onChange);
      return () => doc.removeEventListener(event, onChange);
    },
    async toggle() {
      if (standard) {
        if (isActive()) await doc.exitFullscreen();
        else await root.requestFullscreen({ navigationUI: "hide" });
      } else if (isActive()) {
        doc.webkitExitFullscreen?.();
      } else {
        root.webkitRequestFullscreen?.();
      }
    },
  };
}
