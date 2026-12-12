import { describe, expect, it } from "vitest";
import { EXECUTOR_DISPLAY_ORDER, executorDisplayRank, sortByExecutorOrder } from "./agent-manifest.ts";

describe("canonical executor display order", () => {
  it("places codex, claude, agy, and pi first in order", () => {
    expect(EXECUTOR_DISPLAY_ORDER.slice(0, 4)).toEqual(["codex", "claude", "agy", "pi"]);
  });

  it("sorts known executors canonically, supports host-scoped ids, and keeps unknown ids stable at the end", () => {
    const input = [
      { id: "custom-b" },
      { id: "grok" },
      { id: "opencode" },
      { id: "pi" },
      { id: "remote~agy" },
      { id: "claude" },
      { id: "custom-a" },
      { id: "codex" },
    ];
    const sorted = sortByExecutorOrder(input);
    expect(sorted.map((x) => x.id)).toEqual([
      "codex",
      "claude",
      "remote~agy",
      "pi",
      "opencode",
      "grok",
      "custom-b",
      "custom-a",
    ]);
    // Input array is not mutated
    expect(input[0]?.id).toBe("custom-b");
    expect(executorDisplayRank("codex")).toBe(0);
    expect(executorDisplayRank("remote~agy")).toBe(2);
    expect(executorDisplayRank("ramulus")).toBe(EXECUTOR_DISPLAY_ORDER.length);
    expect(executorDisplayRank("unknown")).toBe(EXECUTOR_DISPLAY_ORDER.length);
  });
});
