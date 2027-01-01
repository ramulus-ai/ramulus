import type { BrowserDriverViewportSpec } from "./driver.ts";

export function resolveViewportPixels(spec: BrowserDriverViewportSpec): { width: number; height: number } | null {
  if (typeof spec.width === "number" && typeof spec.height === "number" && spec.width > 0 && spec.height > 0) {
    return { width: Math.round(spec.width), height: Math.round(spec.height) };
  }
  const preset = spec.viewport;
  if (!preset || preset === "responsive") return null;
  let dims: { width: number; height: number } | null = null;
  if (preset === "custom" && spec.customViewport) {
    dims = { width: spec.customViewport.width, height: spec.customViewport.height };
  } else if (preset === "desktop") dims = { width: 1440, height: 900 };
  else if (preset === "laptop") dims = { width: 1280, height: 800 };
  else if (preset === "tablet") dims = { width: 820, height: 1180 };
  else if (preset === "phone") dims = { width: 390, height: 844 };
  if (!dims) return null;
  return spec.rotated ? { width: dims.height, height: dims.width } : dims;
}
