import { describe, expect, it } from "vitest";
import { effortCompactLabel, effortTierLevel, resolveEffortTier } from "./effort-tier.ts";

describe("effort tier mapping", () => {
  it("maps canonical and routed native effort IDs to semantic visual tiers", () => {
    expect(resolveEffortTier("off")).toBe("off");
    expect(resolveEffortTier("none")).toBe("off");
    expect(resolveEffortTier("auto")).toBe("medium");
    expect(resolveEffortTier("on")).toBe("high");
    expect(resolveEffortTier("thinking")).toBe("high");
    expect(resolveEffortTier("minimal")).toBe("minimal");
    expect(resolveEffortTier("low")).toBe("low");
    expect(resolveEffortTier("medium")).toBe("medium");
    expect(resolveEffortTier("high")).toBe("high");
    expect(resolveEffortTier("xhigh")).toBe("xhigh");
    expect(resolveEffortTier("extra-high")).toBe("xhigh");
    expect(resolveEffortTier("max")).toBe("max");
    expect(resolveEffortTier("ultra")).toBe("max");
  });

  it("distributes unrecognized native effort names smoothly by position", () => {
    expect(resolveEffortTier("tier-a", 0, 4)).toBe("minimal");
    expect(resolveEffortTier("tier-b", 1, 4)).toBe("medium");
    expect(resolveEffortTier("tier-c", 2, 4)).toBe("high");
    expect(resolveEffortTier("tier-d", 3, 4)).toBe("max");
    expect(resolveEffortTier("solo", 0, 1)).toBe("medium");
  });

  it("returns monotonic numeric intensity levels", () => {
    const levels = (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).map(effortTierLevel);
    expect(levels).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("compacts verbose English labels only on dense scales while keeping CJK labels intact", () => {
    expect(effortCompactLabel("Extra high", "xhigh", true)).toBe("XHigh");
    expect(effortCompactLabel("Minimal", "minimal", true)).toBe("Min");
    expect(effortCompactLabel("Medium", "medium", true)).toBe("Med");
    expect(effortCompactLabel("Extra high", "xhigh", false)).toBe("Extra high");
    expect(effortCompactLabel("超高", "xhigh", true)).toBe("超高");
    expect(effortCompactLabel("最少", "minimal", true)).toBe("最少");
  });
});
