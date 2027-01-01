import { describe, expect, it } from "vitest";
import { type SkillActivityItem, skillSignals } from "./skill-activity.ts";

const tool = {
  kind: "tool_call",
  toolKind: "other",
  status: "completed",
  title: "Tool",
  input: {},
  locations: [],
  exitCode: null,
} as const;
const call = (overrides: Partial<Extract<SkillActivityItem, { kind: "tool_call" }>>) =>
  skillSignals({ ...tool, locations: [], ...overrides });

describe("skill signals across native and custom runtimes", () => {
  it("keeps a structured user selection separate from execution", () => {
    expect(
      skillSignals({
        kind: "user_message",
        mentions: [
          { kind: "skill", ref: "review", label: "/review" },
          { kind: "command", ref: "goal", label: "/goal" },
        ],
      }),
    ).toEqual([{ name: "review", kind: "requested" }]);
  });
  it.each([
    ["Skill: review", { skill: "review" }],
    ["load_skill", { name: "review" }],
    ["activate_skill", { skill_name: "review" }],
    ["skill", { name: "review" }],
  ])("recognizes successful %s tools", (title, input) => {
    expect(call({ title, input })).toEqual([{ name: "review", kind: "invoked" }]);
    expect(call({ title, input, status: "failed" })).toEqual([]);
  });
  it("uses read targets and deduplicates redundant ACP locations", () => {
    const path = "C:\\repo\\.agents\\skills\\review\\SKILL.md";
    expect(call({ toolKind: "read", input: { file_path: path }, locations: [{ path, line: null }] })).toEqual([
      { name: "review", kind: "read" },
    ]);
  });
  it.each([
    { command: ["zsh", "-lc", 'cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/review/SKILL.md"'] },
    { command: "/bin/zsh -lc 'cat /my/skills/review/SKILL.md'" },
    { cmd: 'Get-Content "C:\\My Skills\\review\\SKILL.md"' },
    { command: 'cat "path with space/review/SKILL.md"' },
    { command: "sed -n '1,150p' .agents/skills/review/SKILL.md" },
  ])("recognizes a direct shell read of a guide %j", (input) => {
    expect(call({ toolKind: "execute", input })).toEqual([{ name: "review", kind: "read" }]);
    expect(call({ toolKind: "execute", input, exitCode: 1 })).toEqual([]);
  });
  it("accepts successful nested reads and ignores unrelated text", () => {
    expect(
      call({
        nestedCalls: [
          { id: "a", name: "read", toolKind: "read", summary: "skills/a/SKILL.md", status: "completed" },
          { id: "b", name: "read", toolKind: "read", summary: "skills/b/SKILL.md", status: "cancelled" },
        ],
      }),
    ).toEqual([{ name: "a", kind: "read" }]);
    for (const command of [
      "echo cat skills/a/SKILL.md",
      "rg review skills/b/SKILL.md",
      "cat skills/a/SKILL.md || true",
      "cat skills/a/references/x.md",
    ]) {
      expect(call({ title: "search", input: { command, skill: "review" } })).toEqual([]);
    }
    expect(call({ toolKind: "edit", locations: [{ path: "skills/a/SKILL.md", line: null }] })).toEqual([]);
  });
});
