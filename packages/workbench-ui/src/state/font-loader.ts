// On-demand lazy loader for bundled open-source variable fonts (@fontsource-variable/*).
// Selecting "system" fonts incurs 0 KB of font CSS/woff2 loading; bundled fonts load only when
// chosen or when opening the Typography Studio / Onboarding Typography step for specimen previews.
import type { BundledFontId } from "./typography.ts";

const loaded = new Set<BundledFontId>();
const inFlight = new Map<BundledFontId, Promise<void>>();

export const FONTS_LOADED_EVENT = "ramulus:fonts-loaded";

async function importBundledFont(id: BundledFontId): Promise<void> {
  switch (id) {
    case "inter":
      await Promise.all([import("@fontsource-variable/inter"), import("@fontsource-variable/inter/wght-italic.css")]);
      return;
    case "newsreader":
      await Promise.all([
        import("@fontsource-variable/newsreader"),
        import("@fontsource-variable/newsreader/wght-italic.css"),
      ]);
      return;
    case "jetbrains-mono":
      await Promise.all([
        import("@fontsource-variable/jetbrains-mono"),
        import("@fontsource-variable/jetbrains-mono/wght-italic.css"),
      ]);
      return;
    case "fira-code":
      await import("@fontsource-variable/fira-code");
      return;
  }
}

function loadBundledFont(id: BundledFontId): Promise<void> {
  if (loaded.has(id)) return Promise.resolve();
  const existing = inFlight.get(id);
  if (existing) return existing;
  const promise = importBundledFont(id)
    .then(async () => {
      loaded.add(id);
      if (typeof document !== "undefined" && document.fonts?.ready) {
        try {
          await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]);
        } catch {
          // Ignore font-ready errors in synthetic DOM environments
        }
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(FONTS_LOADED_EVENT, { detail: { id } }));
      }
    })
    .catch(() => {
      // Never break rendering if a lazy chunk fails; fallback stacks remain active.
    })
    .finally(() => {
      inFlight.delete(id);
    });
  inFlight.set(id, promise);
  return promise;
}

export function ensureBundledFontsLoaded(ids: readonly BundledFontId[]): Promise<void> {
  if (ids.length === 0) return Promise.resolve();
  return Promise.all(ids.map((id) => loadBundledFont(id))).then(() => undefined);
}

const ALL_BUNDLED_FONTS: readonly BundledFontId[] = ["inter", "newsreader", "jetbrains-mono", "fira-code"];

export function preloadAllBundledFonts(): Promise<void> {
  return ensureBundledFontsLoaded(ALL_BUNDLED_FONTS);
}
