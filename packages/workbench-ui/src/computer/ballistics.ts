// Piecewise S-curve pointer ballistics, edge auto-panning, target magnetism, and inertial scroll math
// for the shared Mobile & Touchpad Gesture-Cursor Engine (120Hz/rAF deterministic).

export interface BallisticsOptions {
  /** User sensitivity multiplier (0.5..2.5, default 1.0). */
  sensitivity: number;
  /** Whether adaptive S-curve acceleration is enabled (false = linear 1.0x * sensitivity). */
  enabled: boolean;
}

export interface BallisticsDelta {
  dx: number;
  dy: number;
  velocityPtPerSec: number;
  gain: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function finiteOrZero(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Computes piecewise S-curve gain from finger velocity (pt/s):
 * - Precision zone (<180 pt/s): 0.55x .. 0.85x
 * - Cruise zone (180..650 pt/s): 1.0x .. 1.4x (smooth bridge from 0.85 -> 1.0 across 150..210)
 * - Cross-screen flick (>650 pt/s): 1.4x .. 2.4x (asymptotic S-curve cap at 2.4x around 1600 pt/s)
 */
export function computeBallisticsGain(velocityPtPerSec: number, enabled = true): number {
  if (!enabled) return 1.0;
  const v = Math.max(0, Number.isFinite(velocityPtPerSec) ? velocityPtPerSec : 0);
  if (v < 180) {
    // 0 -> 0.55, 180 -> 0.85 (with smooth transition into cruise at 180)
    return 0.55 + 0.3 * smoothstep(0, 180, v);
  }
  if (v <= 650) {
    // Smoothly connect from 0.85 at 180 -> 1.0 by ~220 -> 1.4 at 650
    if (v < 220) {
      return 0.85 + 0.15 * smoothstep(180, 220, v);
    }
    return 1.0 + 0.4 * smoothstep(220, 650, v);
  }
  // Flick zone > 650 pt/s: accelerate smoothly from 1.4x up to 2.4x
  return 1.4 + 1.0 * smoothstep(650, 1650, v);
}

/**
 * Applies pointer ballistics to a raw touch displacement `(rawDx, rawDy)` over `dtMs`.
 * Deterministic and unthrottled (including under `prefers-reduced-motion`).
 */
export function applyPointerBallistics(
  rawDx: number,
  rawDy: number,
  dtMs: number,
  options: BallisticsOptions,
): BallisticsDelta {
  const safeDx = finiteOrZero(rawDx);
  const safeDy = finiteOrZero(rawDy);
  const safeDtMs = Number.isFinite(dtMs) ? dtMs : 16;
  const dtSec = Math.max(0.001, Math.min(0.2, safeDtMs / 1000));
  const rawDist = Math.hypot(safeDx, safeDy);
  const dist = Number.isFinite(rawDist) ? rawDist : 0;
  const rawVelocity = dist / dtSec;
  const velocityPtPerSec = Number.isFinite(rawVelocity) ? rawVelocity : 0;
  const sens = clamp(Number.isFinite(options.sensitivity) ? options.sensitivity : 1.0, 0.5, 2.5);
  const gain = computeBallisticsGain(velocityPtPerSec, options.enabled) * sens;
  return {
    dx: safeDx * gain,
    dy: safeDy * gain,
    velocityPtPerSec,
    gain,
  };
}

/**
 * Optional subtle attraction toward small (<36px) interactive target centers when moving slowly.
 */
export function applyTargetMagnetism(
  cursorNx: number,
  cursorNy: number,
  elementRect: { nx: number; ny: number; nw: number; nh: number } | null,
  viewportW: number,
  viewportH: number,
  velocityPtPerSec: number,
): { nx: number; ny: number; magnetized: boolean } {
  const safeNx = Number.isFinite(cursorNx) ? cursorNx : 0;
  const safeNy = Number.isFinite(cursorNy) ? cursorNy : 0;
  if (
    !Number.isFinite(cursorNx) ||
    !Number.isFinite(cursorNy) ||
    !Number.isFinite(viewportW) ||
    !Number.isFinite(viewportH) ||
    !Number.isFinite(velocityPtPerSec) ||
    !elementRect ||
    !Number.isFinite(elementRect.nx) ||
    !Number.isFinite(elementRect.ny) ||
    !Number.isFinite(elementRect.nw) ||
    !Number.isFinite(elementRect.nh) ||
    viewportW <= 0 ||
    viewportH <= 0 ||
    velocityPtPerSec > 220
  ) {
    return { nx: safeNx, ny: safeNy, magnetized: false };
  }
  const pxW = elementRect.nw * viewportW;
  const pxH = elementRect.nh * viewportH;
  if (pxW <= 0 || pxH <= 0 || Math.max(pxW, pxH) >= 36) {
    return { nx: safeNx, ny: safeNy, magnetized: false };
  }
  const cx = elementRect.nx + elementRect.nw / 2;
  const cy = elementRect.ny + elementRect.nh / 2;
  const inside =
    safeNx >= elementRect.nx &&
    safeNx <= elementRect.nx + elementRect.nw &&
    safeNy >= elementRect.ny &&
    safeNy <= elementRect.ny + elementRect.nh;
  if (!inside) {
    return { nx: safeNx, ny: safeNy, magnetized: false };
  }
  // Subtle 22% pull toward center so edges feel cushioned without snapping away user control.
  return {
    nx: clamp(safeNx + (cx - safeNx) * 0.22, 0, 1),
    ny: clamp(safeNy + (cy - safeNy) * 0.22, 0, 1),
    magnetized: true,
  };
}

/**
 * Computes edge auto-pan delta (normalized 0..1 space) when zoomed > 115% and cursor nears the 18% margin.
 */
export function computeEdgeAutoPan(
  cursorViewFracX: number,
  cursorViewFracY: number,
  zoom: number,
  dtMs: number,
): { panDx: number; panDy: number } {
  if (
    !Number.isFinite(cursorViewFracX) ||
    !Number.isFinite(cursorViewFracY) ||
    !Number.isFinite(zoom) ||
    zoom <= 1.15
  ) {
    return { panDx: 0, panDy: 0 };
  }
  const margin = 0.18;
  const safeDtMs = Number.isFinite(dtMs) ? dtMs : 16;
  const dtSec = Math.max(0.001, Math.min(0.05, safeDtMs / 1000));
  const speed = 0.55 * dtSec;

  let panDx = 0;
  if (cursorViewFracX < margin) {
    panDx = -speed * ((margin - cursorViewFracX) / margin);
  } else if (cursorViewFracX > 1 - margin) {
    panDx = speed * ((cursorViewFracX - (1 - margin)) / margin);
  }

  let panDy = 0;
  if (cursorViewFracY < margin) {
    panDy = -speed * ((margin - cursorViewFracY) / margin);
  } else if (cursorViewFracY > 1 - margin) {
    panDy = speed * ((cursorViewFracY - (1 - margin)) / margin);
  }

  return { panDx, panDy };
}

/**
 * Advances inertial scroll velocity with frame-rate-independent exponential friction.
 */
export function stepInertialVelocity(
  vx: number,
  vy: number,
  dtMs: number,
  frictionPerSecond = 6.5,
): { vx: number; vy: number; active: boolean } {
  const dtSec = Math.max(0.001, Math.min(0.05, dtMs / 1000));
  const decay = Math.exp(-frictionPerSecond * dtSec);
  const nextVx = vx * decay;
  const nextVy = vy * decay;
  const active = Math.hypot(nextVx, nextVy) >= 8;
  return active ? { vx: nextVx, vy: nextVy, active: true } : { vx: 0, vy: 0, active: false };
}
