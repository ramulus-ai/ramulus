// Keep response cursors local to the exact decoded projection. A copy or a new
// result from an older Host carries no proof that it absorbed an observation.
const cursors = new WeakMap<object, number>();

export function recordResourceCursor(data: object, header: string | null): void {
  if (!header || !/^\d+$/.test(header)) return;
  const seq = Number(header);
  if (Number.isSafeInteger(seq)) cursors.set(data, seq);
}

export function resourceCursor(data: object): number | undefined {
  return cursors.get(data);
}

export function coversEvent(data: unknown, seq: number): boolean {
  return typeof data === "object" && data !== null && (resourceCursor(data) ?? -1) >= seq;
}
