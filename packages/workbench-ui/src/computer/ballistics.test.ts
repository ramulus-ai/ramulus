import { describe, expect, it } from "vitest";
import {
  applyPointerBallistics,
  applyTargetMagnetism,
  computeBallisticsGain,
  computeEdgeAutoPan,
  stepInertialVelocity,
} from "./ballistics.ts";

describe("pointer ballistics", () => {
  it("keeps precision zone (<180 pt/s) within 0.55x..0.85x", () => {
    expect(computeBallisticsGain(0, true)).toBeCloseTo(0.55, 3);
    expect(computeBallisticsGain(90, true)).toBeGreaterThan(0.55);
    expect(computeBallisticsGain(90, true)).toBeLessThan(0.85);
    expect(computeBallisticsGain(179, true)).toBeLessThanOrEqual(0.85);
  });

  it("bridges cruise zone (180..650 pt/s) between 0.85x and 1.4x", () => {
    expect(computeBallisticsGain(180, true)).toBeCloseTo(0.85, 3);
    expect(computeBallisticsGain(220, true)).toBeCloseTo(1.0, 3);
    expect(computeBallisticsGain(435, true)).toBeCloseTo(1.2, 2);
    expect(computeBallisticsGain(650, true)).toBeCloseTo(1.4, 3);
  });

  it("accelerates cross-screen flicks (>650 pt/s) smoothly up to 2.4x", () => {
    expect(computeBallisticsGain(1000, true)).toBeGreaterThan(1.4);
    expect(computeBallisticsGain(1000, true)).toBeLessThan(2.4);
    expect(computeBallisticsGain(2000, true)).toBeCloseTo(2.4, 3);
  });

  it("respects sensitivity scaling and disabled ballistics mode", () => {
    const linear = applyPointerBallistics(10, 0, 16, { sensitivity: 1.5, enabled: false });
    expect(linear.gain).toBeCloseTo(1.5, 4);
    expect(linear.dx).toBeCloseTo(15, 4);

    const clampedHigh = applyPointerBallistics(10, 0, 16, { sensitivity: 10, enabled: false });
    expect(clampedHigh.gain).toBeCloseTo(2.5, 4);

    const clampedLow = applyPointerBallistics(10, 0, 16, { sensitivity: 0.1, enabled: false });
    expect(clampedLow.gain).toBeCloseTo(0.5, 4);
  });

  it("applies subtle target magnetism only inside small (<36px) interactive targets at low speed", () => {
    const small = { nx: 0.5, ny: 0.5, nw: 0.02, nh: 0.02 }; // 20x20 on 1000x1000
    const res = applyTargetMagnetism(0.502, 0.502, small, 1000, 1000, 80);
    expect(res.magnetized).toBe(true);
    expect(res.nx).toBeGreaterThan(0.502);
    expect(res.nx).toBeLessThan(0.51);

    // Large element (>36px) does not magnetize
    const large = { nx: 0.5, ny: 0.5, nw: 0.1, nh: 0.1 };
    expect(applyTargetMagnetism(0.51, 0.51, large, 1000, 1000, 80).magnetized).toBe(false);

    // High velocity does not magnetize
    expect(applyTargetMagnetism(0.502, 0.502, small, 1000, 1000, 500).magnetized).toBe(false);
  });

  it("computes edge auto-panning when zoomed > 115% near 18% margins", () => {
    expect(computeEdgeAutoPan(0.05, 0.5, 1.0, 16)).toEqual({ panDx: 0, panDy: 0 });
    const leftEdge = computeEdgeAutoPan(0.05, 0.5, 2.0, 16);
    expect(leftEdge.panDx).toBeLessThan(0);
    expect(leftEdge.panDy).toBe(0);
    const bottomRight = computeEdgeAutoPan(0.95, 0.92, 2.0, 16);
    expect(bottomRight.panDx).toBeGreaterThan(0);
    expect(bottomRight.panDy).toBeGreaterThan(0);
  });

  it("decays inertial scroll velocity smoothly to rest", () => {
    const s1 = stepInertialVelocity(400, -200, 16);
    expect(s1.active).toBe(true);
    expect(Math.abs(s1.vx)).toBeLessThan(400);
    const stopped = stepInertialVelocity(3, 2, 16);
    expect(stopped).toEqual({ vx: 0, vy: 0, active: false });
  });

  it("guards NaN and Infinity inputs across pointer ballistics, edge auto-pan, and target magnetism", () => {
    const bNan = applyPointerBallistics(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN, {
      sensitivity: Number.NaN,
      enabled: true,
    });
    expect(Number.isFinite(bNan.dx)).toBe(true);
    expect(Number.isFinite(bNan.dy)).toBe(true);
    expect(Number.isFinite(bNan.velocityPtPerSec)).toBe(true);
    expect(Number.isFinite(bNan.gain)).toBe(true);
    expect(bNan.dx).toBe(0);
    expect(bNan.dy).toBe(0);

    const bNegInf = applyPointerBallistics(Number.NEGATIVE_INFINITY, 10, 0, {
      sensitivity: Number.POSITIVE_INFINITY,
      enabled: true,
    });
    expect(Number.isFinite(bNegInf.dx)).toBe(true);
    expect(Number.isFinite(bNegInf.dy)).toBe(true);
    expect(bNegInf.dx).toBe(0);

    expect(computeEdgeAutoPan(Number.NaN, 0.5, 2.0, 16)).toEqual({ panDx: 0, panDy: 0 });
    expect(computeEdgeAutoPan(0.05, Number.POSITIVE_INFINITY, Number.NaN, Number.NaN)).toEqual({
      panDx: 0,
      panDy: 0,
    });
    const edgeValidZoomBadDt = computeEdgeAutoPan(0.05, 0.5, 2.0, Number.NaN);
    expect(Number.isFinite(edgeValidZoomBadDt.panDx)).toBe(true);
    expect(Number.isFinite(edgeValidZoomBadDt.panDy)).toBe(true);

    const small = { nx: 0.5, ny: 0.5, nw: 0.02, nh: 0.02 };
    const mNanCursor = applyTargetMagnetism(Number.NaN, 0.505, small, 1000, 1000, 80);
    expect(mNanCursor.magnetized).toBe(false);
    expect(Number.isFinite(mNanCursor.nx)).toBe(true);

    const mBadRect = applyTargetMagnetism(
      0.505,
      0.505,
      { nx: 0.5, ny: Number.NaN, nw: 0.02, nh: Number.POSITIVE_INFINITY },
      1000,
      1000,
      80,
    );
    expect(mBadRect).toEqual({ nx: 0.505, ny: 0.505, magnetized: false });
  });
});
