import { describe, expect, it } from "vitest";
import { buildInlineDiffRows } from "./InlineDiff.tsx";
import { diffLineArrays } from "./preview/diff.ts";

describe("diffLineArrays & buildInlineDiffRows", () => {
  it("renders plain native creations, deletions and headerless patches as actual changes", () => {
    const diff = { path: "x", oldText: null, newText: "", patch: "one\r\n++two\r\n" };
    expect(buildInlineDiffRows({ ...diff, changeKind: "create" }).rows).toMatchObject([
      { kind: "add", lineNo: 1, text: "one" },
      { kind: "add", lineNo: 2, text: "++two" },
    ]);
    expect(buildInlineDiffRows({ ...diff, changeKind: "delete" }).rows.every((row) => row.kind === "del")).toBe(true);
    const clipped = buildInlineDiffRows({ ...diff, patch: "--- a/x\n+++ b/x\n---old\n+++new\n…[diff truncated]" });
    expect(clipped.truncated).toBe(true);
    expect(clipped.rows).toMatchObject([
      { kind: "del", text: "--old" },
      { kind: "add", text: "++new" },
    ]);
  });

  it("keeps CRLF and truncation markers out of native diff lines", () => {
    const diff = { path: "x", oldText: null, newText: "", changeKind: "create" as const };
    for (const patch of ["+one\r\n+two\r\n", "@@ -0,0 +1,2 @@\r\n+one\r\n+two\r\n", "+one\n+two\n…[diff truncated]"]) {
      expect(buildInlineDiffRows({ ...diff, patch }).rows).toMatchObject([
        { kind: "add", lineNo: 1, text: "one" },
        { kind: "add", lineNo: 2, text: "two" },
      ]);
    }
  });

  it("computes minimal separated hunks for 838-line files with two far-apart edits (no fake red lines)", () => {
    const beforeLines = Array.from({ length: 838 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
    beforeLines[36] = 'import { resolveUserShellEnv } from "./shell-env.ts";';
    beforeLines[288] = "  const spawnEnv = await resolveUserShellEnv(env);";

    const afterLines = [...beforeLines];
    afterLines[36] = 'import { resolveUserShellEnv, sanitizeTempDirEnv } from "./shell-env.ts";';
    afterLines[288] = "  const spawnEnv = sanitizeTempDirEnv(await resolveUserShellEnv(env));";

    const { rows, truncated } = buildInlineDiffRows({
      path: "packages/host-service/src/client.ts",
      oldText: `${beforeLines.join("\n")}\n`,
      newText: `${afterLines.join("\n")}\n`,
    });

    expect(truncated).toBe(false);
    const dels = rows.filter((r) => r.kind === "del");
    const adds = rows.filter((r) => r.kind === "add");
    const gaps = rows.filter((r) => r.kind === "gap");
    expect(dels).toHaveLength(2);
    expect(adds).toHaveLength(2);
    expect(gaps).toHaveLength(1);
    expect(dels.map((r) => r.lineNo)).toEqual([37, 289]);
    expect(adds.map((r) => r.lineNo)).toEqual([37, 289]);
    expect(adds[0]?.segments?.some((s) => s.changed && s.text.includes("sanitizeTempDirEnv"))).toBe(true);
    expect(adds[1]?.segments?.some((s) => s.changed && s.text.includes("sanitizeTempDirEnv"))).toBe(true);
  });

  it("shows both red and green lines for a 437-line file with top edit + large lower insertion", () => {
    const beforeLines = Array.from({ length: 437 }, (_, i) => `// line ${i + 1}`);
    beforeLines[2] = 'import { constants } from "node:fs";';

    const insertedBlock = Array.from({ length: 63 }, (_, i) => `export function helper_${i}() { return ${i}; }`);
    const afterLines = [
      ...beforeLines.slice(0, 2),
      'import { accessSync, constants, statSync } from "node:fs";',
      'import { homedir, tmpdir } from "node:os";',
      ...beforeLines.slice(3, 209),
      ...insertedBlock,
      ...beforeLines.slice(209),
    ];

    const { rows, truncated } = buildInlineDiffRows({
      path: "packages/agents/src/internal/process.ts",
      oldText: `${beforeLines.join("\n")}\n`,
      newText: `${afterLines.join("\n")}\n`,
    });

    expect(truncated).toBe(true);
    expect(rows.length).toBeLessThanOrEqual(48);
    expect(rows.filter((r) => r.kind === "del")).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "add").length).toBeGreaterThan(30);
    expect(rows.some((r) => r.kind === "del" && r.text.includes("constants"))).toBe(true);
    expect(rows.some((r) => r.kind === "add" && r.text.includes("accessSync"))).toBe(true);
    expect(rows.some((r) => r.kind === "add" && r.text.includes("helper_0"))).toBe(true);
  });

  it("balances large contiguous replacement blocks so deleted lines never starve added lines", () => {
    const beforeLines = ["header", ...Array.from({ length: 80 }, (_, i) => `oldImpl(${i});`), "footer"];
    const afterLines = ["header", ...Array.from({ length: 80 }, (_, i) => `newImpl(${i});`), "footer"];

    const { rows, truncated } = buildInlineDiffRows({
      path: "src/rewrite.ts",
      oldText: beforeLines.join("\n"),
      newText: afterLines.join("\n"),
    });

    expect(truncated).toBe(true);
    expect(rows.length).toBe(48);
    expect(rows.filter((r) => r.kind === "del").length).toBeGreaterThanOrEqual(10);
    expect(rows.filter((r) => r.kind === "add").length).toBeGreaterThanOrEqual(10);
    expect(rows.some((r) => r.kind === "gap")).toBe(true);
  });

  it("keeps pure large deletions as deleted rows without synthesizing fake additions", () => {
    const beforeLines = ["keepTop", ...Array.from({ length: 70 }, (_, i) => `removed_${i}`), "keepBottom"];
    const afterLines = ["keepTop", "keepBottom"];

    const { rows, truncated } = buildInlineDiffRows({
      path: "src/delete-only.ts",
      oldText: beforeLines.join("\n"),
      newText: afterLines.join("\n"),
    });

    expect(truncated).toBe(true);
    expect(rows.filter((r) => r.kind === "del").length).toBeGreaterThan(40);
    expect(rows.filter((r) => r.kind === "add")).toHaveLength(0);
  });

  it("handles CRLF line endings cleanly and satisfies reconstruction invariants across randomized sequences", () => {
    const crlf = buildInlineDiffRows({
      path: "src/win.ts",
      oldText: "a\r\nb\r\nc\r\n",
      newText: "a\r\nB\r\nc\r\n",
    });
    expect(crlf.truncated).toBe(false);
    expect(crlf.rows.every((r) => !r.text.includes("\r"))).toBe(true);
    expect(crlf.rows.filter((r) => r.kind === "del").map((r) => r.text)).toEqual(["b"]);
    expect(crlf.rows.filter((r) => r.kind === "add").map((r) => r.text)).toEqual(["B"]);

    // Deterministic PRNG property check over asymmetric lengths & scattered mutations.
    let seed = 0x51a7c3;
    const nextInt = (max: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % max;
    };
    const alphabet = ["A", "B", "C", "D", "E", "F", "G"];
    for (let trial = 0; trial < 120; trial++) {
      const lenA = nextInt(22);
      const lenB = nextInt(22);
      const a = Array.from({ length: lenA }, () => alphabet[nextInt(alphabet.length)]!);
      const b = Array.from({ length: lenB }, () => alphabet[nextInt(alphabet.length)]!);
      const ops = diffLineArrays(a, b);
      const reconstructedA = ops.filter((o) => o.kind !== "add").map((o) => o.text);
      const reconstructedB = ops.filter((o) => o.kind !== "del").map((o) => o.text);
      expect(reconstructedA).toEqual(a);
      expect(reconstructedB).toEqual(b);

      // Verify monotonic 1-based line numbers.
      let expectedOld = 1;
      let expectedNew = 1;
      for (const op of ops) {
        if (op.kind === "equal") {
          expect(op.oldLine).toBe(expectedOld++);
          expect(op.newLine).toBe(expectedNew++);
        } else if (op.kind === "del") {
          expect(op.oldLine).toBe(expectedOld++);
          expect(op.newLine).toBeNull();
        } else {
          expect(op.oldLine).toBeNull();
          expect(op.newLine).toBe(expectedNew++);
        }
      }
    }
  });
});
