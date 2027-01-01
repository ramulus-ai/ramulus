import { expect, it } from "vitest";
import { allowsStagedSource, safePluginText } from "./source-policy.ts";

it("confines staged previews to ordinary source names", () => {
  for (const path of ["src/a.test.ts", "src/图表.tsx", "a/notes.md"]) expect(allowsStagedSource(path)).toBe(true);
  for (const path of [
    "secrets/project.ts",
    ".key/a.ts",
    "readme.md\u202e.ts",
    "user/password.ts",
    `src/ghp_${"0".repeat(30)}.ts`,
    "a\u200b.ts",
  ])
    expect(allowsStagedSource(path)).toBe(false);
});
it("refuses credential-shaped text even inside a patch or final PR body", () => {
  for (const text of [
    "+api_key = 'example-value'",
    `-Authorization: Bearer ${"1".repeat(30)}`,
    `github_pat_${"0".repeat(30)}`,
    `AKIA${"0".repeat(16)}`,
    `sk-proj-${"a".repeat(32)}`,
    "\u2067review",
    "auth\rmessage",
    "--\u0000--",
  ])
    expect(safePluginText(text)).toBe(false);
  expect(safePluginText("Fix token count\n\n+let tokens = count(files)")).toBe(true);
});
