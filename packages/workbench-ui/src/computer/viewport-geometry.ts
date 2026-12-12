export type ComputerScaleMode = "fit" | "fill" | "actual";

export function computerFrameRect(
  viewportWidth: number,
  viewportHeight: number,
  frameWidth: number,
  frameHeight: number,
  mode: ComputerScaleMode,
  pixelsPerLayoutUnit: number,
) {
  if (viewportWidth <= 0 || viewportHeight <= 0 || frameWidth <= 0 || frameHeight <= 0) return null;
  const xScale = viewportWidth / frameWidth;
  const yScale = viewportHeight / frameHeight;
  const density = Number.isFinite(pixelsPerLayoutUnit) && pixelsPerLayoutUnit > 0 ? pixelsPerLayoutUnit : 1;
  const scale = mode === "actual" ? 1 / density : mode === "fill" ? Math.max(xScale, yScale) : Math.min(xScale, yScale);
  const snap = (v: number) => Math.round(v * density) / density;
  const width = Math.max(1 / density, snap(frameWidth * scale));
  const height = Math.max(1 / density, snap(frameHeight * scale));
  return { left: snap((viewportWidth - width) / 2), top: snap((viewportHeight - height) / 2), width, height };
}

export function computerFramePoint(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  frame: { left: number; top: number; width: number; height: number },
  zoom: number,
  panX: number,
  panY: number,
) {
  const cx = viewportWidth / 2;
  const cy = viewportHeight / 2;
  const nx = ((x - panX * viewportWidth - cx) / zoom + cx - frame.left) / frame.width;
  const ny = ((y - panY * viewportHeight - cy) / zoom + cy - frame.top) / frame.height;
  return {
    nx: Math.max(0, Math.min(1, nx)),
    ny: Math.max(0, Math.min(1, ny)),
    inside: nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1,
  };
}
