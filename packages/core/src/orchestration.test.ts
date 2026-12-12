import { describe, expect, it } from "vitest";
import { computeCriticalPath, detectDagCycles, formatAssignmentPrompt } from "./orchestration.ts";
import { estimateTokens } from "./skills.ts";

describe("orchestration DAG rules and prompt formatting", () => {
  it("detects direct and transitive cycles cleanly", () => {
    expect(
      detectDagCycles([
        { id: "a", dependsOn: [] },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: ["a", "b"] },
      ]),
    ).toBeNull();

    const cycle = detectDagCycles([
      { id: "t1", dependsOn: ["t2"] },
      { id: "t2", dependsOn: ["t3"] },
      { id: "t3", dependsOn: ["t1"] },
    ]);
    expect(cycle).not.toBeNull();
    expect(cycle?.at(0)).toBe(cycle?.at(-1));
  });

  it("computes longest critical path on acyclic DAG", () => {
    const path = computeCriticalPath([
      { id: "explore", dependsOn: [], weight: 2 },
      { id: "api", dependsOn: ["explore"], weight: 5 },
      { id: "ui", dependsOn: ["explore"], weight: 2 },
      { id: "verify", dependsOn: ["api", "ui"], weight: 3 },
    ]);
    expect(path).toEqual(["explore", "api", "verify"]);
  });

  it("formats compact reference-first assignment prompt without duplicating full conversations", () => {
    const prompt = formatAssignmentPrompt({
      assignmentId: "asgn_1",
      coordinationId: "cord_1",
      fromAgentId: "a_coord",
      depth: 1,
      profile: "worker",
      suiteName: "coding",
      context: {
        objective: "Implement auth middleware",
        background: "Use AgentAccessService",
        decisions: ["No raw fetch in CLI"],
        constraints: ["Keep user home untouched"],
        acceptanceCriteria: ["Tests pass"],
        refs: [
          { kind: "file", workspaceId: "w_1", path: "apps/host/src/server.ts", lines: [285, 310] },
          { kind: "report", assignmentId: "asgn_0", reportId: "rpt_0" },
        ],
      },
    });
    expect(prompt).toContain("id=asgn_1");
    expect(prompt).toContain("ramulus agent reports --report rpt_0 --json");
    expect(prompt).toContain("ramulus agent report --status");
    expect(estimateTokens(prompt)).toBeLessThan(250);
  });
});
