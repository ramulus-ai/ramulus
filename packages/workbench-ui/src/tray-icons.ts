import { agentLogoAsset } from "./assets.ts";

export { BRAND_EMBLEM_VIEWBOX, BRAND_MARK_BRANCH_PATH, PALETTE_BRAND_MARK_COLORS } from "./brand-mark.ts";
export { ICON_PATHS } from "./icon-paths.ts";

const svgs = import.meta.glob<string>("./assets/agents/*.svg", { eager: true, import: "default", query: "?raw" });
const encodedLogoCache = new Map<string, { src: string; mono: boolean }>();

/** Tray windows can display bundled artwork without access to the Workbench's asset origin. */
export function trayExecutorLogo(executor: string): { ramulus: true } | { src: string; mono: boolean } | undefined {
  const asset = agentLogoAsset(executor);
  if (!asset) return undefined;
  if (asset.ramulus) return { ramulus: true };
  const hit = encodedLogoCache.get(asset.name);
  if (hit) return hit;
  const svg = svgs[`./assets/agents/${asset.name}.svg`];
  if (!svg) return undefined;
  const encoded = { src: `data:image/svg+xml,${encodeURIComponent(svg)}`, mono: asset.mono === true };
  encodedLogoCache.set(asset.name, encoded);
  return encoded;
}
