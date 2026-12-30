/** Time-based shaping for ordered TCP trials. The endpoints never see the
 * shaping profile. All rates are decimal Mbps and times are monotonic ms. */
export function serializedAt(
  at: number,
  bytes: number,
  mbps: number,
  from: number,
  duration: number,
  reducedMbps: number,
  teeth = 0,
) {
  if (!mbps) return at;
  const normal = mbps * 125;
  if (!reducedMbps || !Number.isFinite(from)) return at + bytes / normal;
  // A zero count selects a flat trough. A tooth starts at the reduced
  // rate and climbs to capacity over eight equal time slices.
  const steps = teeth ? 8 : 1;
  const count = Math.max(1, teeth) * steps;
  const until = from + duration * Math.max(1, teeth);
  if (at >= until) return at + bytes / normal;
  if (at < from) {
    const available = (from - at) * normal;
    if (bytes <= available) return at + bytes / normal;
    at = from;
    bytes -= available;
  }
  for (let i = 0; i < count; i++) {
    const end = from + ((i + 1) * duration) / steps;
    if (end <= at) continue;
    const rate = (reducedMbps + (mbps - reducedMbps) * ((i % steps) / steps)) * 125;
    const available = (end - at) * rate;
    if (bytes <= available) return at + bytes / rate;
    at = end;
    bytes -= available;
  }
  return at + bytes / normal;
}

// Keep the timing independent of the sender's number of records. Each
// 150 ms interval uses a reproducible delay, including clear intervals.
export function burstDelay(elapsed: number, seed: number, leg: number, maximum: number) {
  if (!maximum || elapsed < 0 || !Number.isFinite(elapsed)) return 0;
  const slot = Math.floor(elapsed / 150);
  let x = Math.imul(slot + 1, 0x9e3779b1) ^ Math.imul(leg + 1, 0x85ebca6b) ^ seed;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  const ratio = ((x ^ (x >>> 16)) >>> 0) / 4294967296;
  return ratio < 0.75 ? 0 : maximum * (ratio - 0.75) * 4;
}
