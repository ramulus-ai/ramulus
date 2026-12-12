import { describe, expect, it } from "vitest";
import {
  canonicalEffortRank,
  canonicalizeEffort,
  normalizeCanonicalEfforts,
  splitFastEffortToken,
} from "./model-effort.ts";

describe("model-effort canonicalization", () => {
  it("maps diverse native effort dialects into one canonical vocabulary", () => {
    expect(canonicalizeEffort("none")).toBe("off");
    expect(canonicalizeEffort("off")).toBe("off");
    expect(canonicalizeEffort("disabled")).toBe("off");
    expect(canonicalizeEffort("default")).toBe("auto");
    expect(canonicalizeEffort("auto")).toBe("auto");
    expect(canonicalizeEffort("thinking")).toBe("on");
    expect(canonicalizeEffort("enabled")).toBe("on");
    expect(canonicalizeEffort("extra-high")).toBe("xhigh");
    expect(canonicalizeEffort("very_high")).toBe("xhigh");
    expect(canonicalizeEffort("maximum")).toBe("max");
    expect(canonicalizeEffort("extreme")).toBe("ultra");
    expect(canonicalizeEffort("custom-tier")).toBe("custom-tier");
  });

  it("splits combined fast effort tokens only when the base is a known effort", () => {
    expect(splitFastEffortToken("high-fast")).toEqual({ effort: "high", fast: true });
    expect(splitFastEffortToken("ultra_fast")).toEqual({ effort: "ultra", fast: true });
    expect(splitFastEffortToken("none-priority")).toEqual({ effort: "off", fast: true });
    expect(splitFastEffortToken("xhigh-lightning")).toEqual({ effort: "xhigh", fast: true });
    expect(splitFastEffortToken("default-fast")).toEqual({ effort: "auto", fast: true });
    expect(splitFastEffortToken("fast")).toEqual({ effort: "fast", fast: false });
    expect(splitFastEffortToken("high")).toEqual({ effort: "high", fast: false });
  });

  it("factors OpenCode's 13-stop *-fast array into 7 canonical efforts + supportsFast", () => {
    const res = normalizeCanonicalEfforts(
      [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultra",
        "low-fast",
        "medium-fast",
        "high-fast",
        "xhigh-fast",
        "max-fast",
        "ultra-fast",
        "default",
      ],
      "default",
    );
    expect(res).toEqual({
      efforts: ["auto", "low", "medium", "high", "xhigh", "max", "ultra"],
      defaultEffort: "auto",
      supportsFast: true,
      defaultFast: false,
    });
  });

  it("normalizes binary thinking models and empty-as-auto sentinels cleanly", () => {
    expect(normalizeCanonicalEfforts(["none", "thinking", "default"], "default")).toEqual({
      efforts: ["off", "auto", "on"],
      defaultEffort: "auto",
      supportsFast: false,
      defaultFast: false,
    });
    expect(normalizeCanonicalEfforts(["", "high", "low"], "", { emptyIsAuto: true })).toEqual({
      efforts: ["auto", "low", "high"],
      defaultEffort: "auto",
      supportsFast: false,
      defaultFast: false,
    });
    expect(normalizeCanonicalEfforts(["high-fast", "low"], "high-fast")).toEqual({
      efforts: ["low", "high"],
      defaultEffort: "high",
      supportsFast: true,
      defaultFast: true,
    });
  });

  it("maps enabled/on to auto inside graded effort lists (CodeBuddy) while keeping binary on", () => {
    expect(
      normalizeCanonicalEfforts(["disabled", "minimal", "low", "medium", "high", "xhigh", "max", "enabled"], "enabled"),
    ).toEqual({
      efforts: ["off", "auto", "minimal", "low", "medium", "high", "xhigh", "max"],
      defaultEffort: "auto",
      supportsFast: false,
      defaultFast: false,
    });
    expect(normalizeCanonicalEfforts(["disabled", "enabled"], "enabled")).toEqual({
      efforts: ["off", "on"],
      defaultEffort: "on",
      supportsFast: false,
      defaultFast: false,
    });
  });

  it("orders canonical levels monotonically", () => {
    const levels = ["off", "auto", "minimal", "low", "medium", "on", "high", "xhigh", "max", "ultra"];
    for (let i = 1; i < levels.length; i++) {
      expect(canonicalEffortRank(levels[i]!)).toBeGreaterThan(canonicalEffortRank(levels[i - 1]!));
    }
  });
});
