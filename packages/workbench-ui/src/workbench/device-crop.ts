export type Region = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };
export const entireScreen: Region = { x: 0, y: 0, width: 1, height: 1 };
export function regionBetween(start: Point, end: Point): Region {
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  const x = clamp(start.x),
    y = clamp(start.y),
    right = clamp(end.x),
    bottom = clamp(end.y);
  return { x: Math.min(x, right), y: Math.min(y, bottom), width: Math.abs(x - right), height: Math.abs(y - bottom) };
}
export function cropPixels(r: Region, width: number, height: number): Region {
  const x = Math.min(width - 1, Math.floor(r.x * width)),
    y = Math.min(height - 1, Math.floor(r.y * height));
  return {
    x,
    y,
    width: Math.max(1, Math.min(width, Math.ceil((r.x + r.width) * width)) - x),
    height: Math.max(1, Math.min(height, Math.ceil((r.y + r.height) * height)) - y),
  };
}
