import { describe, expect, it } from "vitest";
import type { ExecutorInfo } from "./agent-protocol.ts";
import {
  compactFileDiff,
  compactToolInput,
  computeFileDiffLineStats,
  INLINE_DIFF_TEXT_MAX_CHARS,
  MAX_COMPACT_PATCH_CHARS,
  mergeExecutorModels,
  preserveHydratedExecutorModels,
  projectCompactExecutor,
  projectCompactSnapshotAgent,
  projectCompactToolCallItem,
  projectReadItem,
  stripRedundantEditToolInput,
} from "./diff-compact.ts";
import type { ItemOf } from "./items.ts";
import { diffLineRanges } from "./line-diff.ts";
import type { Agent } from "./model.ts";

describe("file line counts", () => {
  it.each([
    [null, "one\ntwo\n", 2, 0],
    ["", "one", 1, 0],
    ["\n\n", "", 0, 2],
    ["same\r\n", "same", 0, 0],
    ["a\r\nb\r\nc\r\n", "a\nB\nc\n", 1, 1],
    ["a\nb\na\n", "a\na\nb\n", 1, 1],
    ["a\nb\nc", "a\nb\n\nc", 1, 0],
  ] as const)("compares %j with %j as ordered logical lines", (oldText, newText, addedLines, removedLines) => {
    const diff = { path: "x", oldText, newText };
    expect(computeFileDiffLineStats(diff)).toEqual({ addedLines, removedLines });
    const compact = compactFileDiff(diff, { inlineMaxChars: 0 });
    expect(computeFileDiffLineStats(compact)).toEqual({ addedLines, removedLines });
    expect(computeFileDiffLineStats({ path: "x", oldText: null, newText: "", patch: compact.patch ?? null })).toEqual({
      addedLines,
      removedLines,
    });
  });

  it("distinguishes file headers from source lines beginning with + or -", () => {
    const diff = { path: "a", oldText: null, newText: "" };
    const body = "--- a/a\r\n+++ b/a\r\n@@ -1 +1 @@\r\n--- old\r\n+++ new\r\n\\ No newline at end of file\r\n";
    const patch = `${body}diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1,2 @@\n a\n+`;
    expect(computeFileDiffLineStats({ ...diff, patch })).toEqual({ addedLines: 2, removedLines: 1 });
    expect(computeFileDiffLineStats({ ...diff, patch: "---old\n+++new\n" })).toEqual({
      addedLines: 1,
      removedLines: 1,
    });
    expect(computeFileDiffLineStats({ ...diff, patch: "--- src\n+++ dst\n-a\n+b\n+c" })).toEqual({
      addedLines: 2,
      removedLines: 1,
    });
  });

  it("handles native create/delete bodies and preserves precomputed totals", () => {
    const diff = { path: "a", oldText: null, newText: "", patch: "let i = 0;\n++i;\n--i;\n" };
    expect(computeFileDiffLineStats({ ...diff, changeKind: "create" })).toEqual({ addedLines: 3, removedLines: 0 });
    expect(computeFileDiffLineStats({ ...diff, changeKind: "delete" })).toEqual({ addedLines: 0, removedLines: 3 });
    expect(computeFileDiffLineStats({ ...diff, addedLines: 0, removedLines: 15 })).toEqual({
      addedLines: 0,
      removedLines: 15,
    });
  });

  it("ignores binary notices and clipping markers in older create and delete events", () => {
    const diff = { path: "a", oldText: null, newText: "", changeKind: "create" as const };
    for (const patch of ["Binary files /dev/null and b/a differ\n", "GIT binary patch\nliteral 123\nA01234"]) {
      expect(computeFileDiffLineStats({ ...diff, patch })).toEqual({ addedLines: 0, removedLines: 0 });
    }
    expect(computeFileDiffLineStats({ ...diff, patch: "first\nsecond\n…[diff truncated]" })).toEqual({
      addedLines: 2,
      removedLines: 0,
    });
  });

  it("counts every native hunk before clipping, including those beyond the preview", () => {
    const patch = `@@ -1 +1,9000 @@\n-old\n${"+const a = 0;\n".repeat(9000)}@@ -10 +9009 @@\n-last\n+final`;
    const diff = compactFileDiff({ path: "a", oldText: null, newText: "", patch });
    expect(diff.patch).toContain("…[diff truncated]");
    expect(diff.patch).not.toContain("+final");
    expect(diff).toMatchObject({ addedLines: 9001, removedLines: 2 });
    expect(compactFileDiff(diff)).toBe(diff);
    expect(computeFileDiffLineStats({ ...diff, patch: null })).toEqual({ addedLines: 9001, removedLines: 2 });
  });

  it("keeps unchanged regions between distant edits beyond the search budget", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `row ${i}`);
    const changed = ["start", ...lines, ...Array<string>(2000).fill("end")];
    const diff = { path: "large", oldText: lines.join("\n"), newText: changed.join("\n") };
    expect(computeFileDiffLineStats(diff)).toEqual({ addedLines: 2001, removedLines: 0 });
    const compact = compactFileDiff(diff, { maxPatchChars: 250 });
    expect(compact).toMatchObject({ addedLines: 2001, removedLines: 0 });
    expect(compact.patch).not.toContain("row 2500");
    expect(compact.patch).toContain("@@ -4998,3 +4999,2003 @@");
    expect(compact.patch).toContain("…[diff truncated]");
    expect(compact.patch!.length).toBeLessThanOrEqual(250);
    expect(compactFileDiff(compact, { maxPatchChars: 250 })).toBe(compact);
  });

  it("matches an independent longest common subsequence on repeated lines", () => {
    let seed = 27;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    const sample = () => Array.from({ length: random(22) }, () => String(random(5)));
    for (let i = 0; i < 160; i++) {
      const a = sample();
      const b = sample();
      const lengths = new Uint32Array(b.length + 1);
      for (const line of a) {
        let previous = 0;
        for (let j = 1; j <= b.length; j++) {
          const prior = lengths[j]!;
          lengths[j] = line === b[j - 1] ? previous + 1 : Math.max(prior, lengths[j - 1]!);
          previous = prior;
        }
      }
      const common = lengths[b.length]!;
      expect(computeFileDiffLineStats({ path: "a", oldText: a.join("\n"), newText: b.join("\n") })).toEqual({
        addedLines: b.length - common,
        removedLines: a.length - common,
      });
      // Also force the linear fallback and check that all the untouched spans actually match.
      let x = 0;
      let y = 0;
      for (const change of diffLineRanges(a, b, 1)) {
        expect(a.slice(x, change.oldStart)).toEqual(b.slice(y, change.newStart));
        x = change.oldEnd;
        y = change.newEnd;
      }
      expect(a.slice(x)).toEqual(b.slice(y));
    }
  });
});

describe("compactFileDiff & compactToolInput", () => {
  it.each([
    [null, "one\ntwo\n", 2, 0],
    [null, "one\r\ntwo\r\n", 2, 0],
    ["", "one\n", 1, 0],
    ["one\ntwo\n", "", 0, 2],
    ["one\n", "one\n\n", 1, 0],
    [null, "\n", 1, 0],
    [null, "", 0, 0],
  ] as const)("counts content lines in %j → %j", (oldText, newText, addedLines, removedLines) => {
    expect(computeFileDiffLineStats({ path: "test.ts", oldText, newText })).toEqual({ addedLines, removedLines });
  });

  it("preserves small inline diffs verbatim", () => {
    const diff = {
      path: "src/app.ts",
      changeKind: "edit" as const,
      oldText: "const a = 1;\n",
      newText: "const a = 2;\n",
    };
    expect(compactFileDiff(diff)).toBe(diff);
  });

  it("compacts a huge full-file edit into a tiny unified patch with context lines", () => {
    const lines = Array.from({ length: 8_000 }, (_, i) => `export const line_${i} = "padding_${"x".repeat(60)}";`);
    const oldText = `${lines.join("\n")}\n`;
    const edited = [...lines];
    edited[4000] = 'export const line_4000 = "MODIFIED_VALUE";';
    const newText = `${edited.join("\n")}\n`;
    expect(oldText.length + newText.length).toBeGreaterThan(1_000_000);

    const compacted = compactFileDiff({
      path: "packages/i18n/src/en.ts",
      changeKind: "edit",
      oldText,
      newText,
    });

    expect(compacted.oldText).toBeNull();
    expect(compacted.newText).toBe("");
    expect(compacted.changeKind).toBe("edit");
    expect(compacted.patch).toBeTruthy();
    expect(compacted.patch!.length).toBeLessThan(2_000);
    expect(compacted.patch).toContain("@@ -3998,7 +3998,7 @@");
    expect(compacted.patch).toContain('-export const line_4000 = "padding_');
    expect(compacted.patch).toContain('+export const line_4000 = "MODIFIED_VALUE";');
  });

  it("bounds huge file creation and deletion diffs under MAX_COMPACT_PATCH_CHARS", () => {
    const huge = Array.from({ length: 4_000 }, (_, i) => `line ${i} ${"z".repeat(40)}`).join("\n");
    const created = compactFileDiff({
      path: "big-new.txt",
      changeKind: "create",
      oldText: null,
      newText: huge,
    });
    expect(created.changeKind).toBe("create");
    expect(created.oldText).toBeNull();
    expect(created.newText).toBe("");
    expect(created.patch!.length).toBeLessThanOrEqual(MAX_COMPACT_PATCH_CHARS);
    expect(created.patch).toContain("@@ -0,0 +1,4000 @@");
    expect(created.patch).toContain("…[diff truncated]");

    const deleted = compactFileDiff({
      path: "big-old.txt",
      changeKind: "delete",
      oldText: huge,
      newText: "",
    });
    expect(deleted.changeKind).toBe("delete");
    expect(deleted.oldText).toBeNull();
    expect(deleted.newText).toBe("");
    expect(deleted.patch).toContain("@@ -1,4000 +0,0 @@");
  });

  it("bounds oversized tool_call.input strings without mutating small inputs", () => {
    const small = { path: "a.ts", content: "hello" };
    expect(compactToolInput(small)).toBe(small);

    const hugeInput = { path: "big.ts", content: "a".repeat(INLINE_DIFF_TEXT_MAX_CHARS * 10) };
    const bounded = compactToolInput(hugeInput, 1024);
    expect(bounded.path).toBe("big.ts");
    expect((bounded.content as string).length).toBeLessThan(1200);
    expect(bounded.content).toContain("…[truncated");
  });

  it("strips duplicated edit/write input payloads once authoritative diffs are attached", () => {
    const diffs = [{ path: "src/app.ts", changeKind: "edit" as const, oldText: "a", newText: "b" }];
    const editInput = {
      Path: "/repo/src/app.ts",
      Edits: [
        { Target: "old block 1", Replacement: "new block 1" },
        { Target: "old block 2", Replacement: "new block 2" },
      ],
    };
    expect(stripRedundantEditToolInput("edit", editInput, diffs)).toEqual({
      Path: "/repo/src/app.ts",
      editsCount: 2,
    });

    const writeInput = { file_path: "src/new.ts", content: "x".repeat(40_000), Overwrite: true };
    expect(stripRedundantEditToolInput("write", writeInput, diffs)).toEqual({
      file_path: "src/new.ts",
      Overwrite: true,
    });

    // Keeps input intact when no diffs exist yet or for non-edit/write tools.
    expect(stripRedundantEditToolInput("edit", editInput, [])).toBe(editInput);
    const execInput = { command: "echo hi", content: "keep me" };
    expect(stripRedundantEditToolInput("execute", execInput, diffs)).toBe(execInput);

    // Strips large raw patch strings once diffs exist.
    expect(stripRedundantEditToolInput("edit", `*** Begin Patch\n${"+a\n".repeat(400)}`, diffs)).toBeNull();
  });

  it("preserves the JSON preview threshold for escapes, Unicode and nested values", () => {
    const base: ItemOf<"tool_call"> = {
      id: "tool",
      agentId: "agent",
      turnId: "turn",
      order: 1,
      createdAt: 1,
      completedAt: 2,
      kind: "tool_call",
      callId: "call",
      toolKind: "edit",
      title: "edit",
      status: "completed",
      input: null,
      output: "",
      exitCode: 0,
      locations: [],
      diffs: [],
    };
    for (const text of ["\n\r\t\b\f", "\u0000", "\ud800", "\udfff", "😺", "字", '"\\']) {
      const input = { nested: [text, true, null, 12], content: "" };
      input.content = "a".repeat(512 - JSON.stringify(input).length);
      expect(projectCompactToolCallItem({ ...base, input }).input).toEqual(input);
      expect(projectCompactToolCallItem({ ...base, input: { ...input, content: `${input.content}!` } })).toMatchObject({
        detailOmitted: true,
        input: null,
      });
    }
  });

  it("computes exact line stats and projects settled tool_call items compactly while keeping running items intact", () => {
    const baseLines = Array.from({ length: 3_000 }, (_, i) => `const k_${i} = ${i};`);
    const nextLines = [...baseLines];
    nextLines[1_500] = "const k_1500 = 9999;";
    nextLines.splice(1_501, 0, "const extra_a = true;", "const extra_b = false;");
    const oldText = `${baseLines.join("\n")}\n`;
    const newText = `${nextLines.join("\n")}\n`;

    const stats = computeFileDiffLineStats({ path: "src/big.ts", changeKind: "edit", oldText, newText });
    expect(stats).toEqual({ addedLines: 3, removedLines: 1 });

    const settled: ItemOf<"tool_call"> = {
      id: "tc-1",
      agentId: "a1",
      turnId: "t1",
      order: 1,
      createdAt: 10,
      completedAt: 20,
      kind: "tool_call",
      callId: "call-tc-1",
      toolKind: "edit",
      title: "Edit src/big.ts",
      status: "completed",
      input: { path: "src/big.ts", old_string: "o".repeat(1_000), new_string: "n".repeat(1_000) },
      output: "R".repeat(2_000),
      exitCode: 0,
      locations: [{ path: "src/big.ts", line: 1500 }],
      diffs: [{ path: "src/big.ts", changeKind: "edit", oldText, newText }],
    };

    const compact = projectCompactToolCallItem(settled);
    expect(compact.detailOmitted).toBe(true);
    expect(compact.diffs[0]).toEqual({
      path: "src/big.ts",
      changeKind: "edit",
      oldText: null,
      newText: "",
      addedLines: 3,
      removedLines: 1,
    });
    expect(compact.input).toEqual({ path: "src/big.ts" });
    expect(compact.output.length).toBeLessThanOrEqual(520);

    // Full read projection still compacts legacy full-file diffs without omitting details.
    const full = projectReadItem(settled, { compact: false });
    expect(full.kind === "tool_call" && full.detailOmitted).toBeUndefined();
    expect(full.kind === "tool_call" && full.diffs[0]?.patch).toContain("+const extra_a = true;");
    expect(full.kind === "tool_call" && full.diffs[0]?.addedLines).toBe(3);
    expect(full.kind === "tool_call" && full.diffs[0]?.removedLines).toBe(1);

    // Running tool calls are never stripped by compact projection.
    const running: ItemOf<"tool_call"> = { ...settled, id: "tc-run", status: "running", completedAt: undefined };
    const projectedRunning = projectCompactToolCallItem(running);
    expect(projectedRunning.detailOmitted).toBeUndefined();
    expect(projectedRunning.output).toBe(running.output);

    // Small settled tool calls stay untouched without detailOmitted.
    const tiny: ItemOf<"tool_call"> = {
      ...settled,
      id: "tc-tiny",
      input: { path: "a.ts" },
      output: "ok",
      diffs: [{ path: "a.ts", changeKind: "edit", oldText: "a", newText: "b" }],
    };
    const projectedTiny = projectCompactToolCallItem(tiny);
    expect(projectedTiny.detailOmitted).toBeUndefined();
  });

  it("compacts, merges, and preserves hydrated executor models and strips archived snapshot agent bloat", () => {
    const fullExec: ExecutorInfo = {
      id: "opencode",
      name: "OpenCode",
      kind: "external",
      protocol: "ACP",
      readiness: {
        status: "ready",
        version: "1.2.3",
        binary: "/usr/local/bin/opencode",
        message: null,
        loginCommand: null,
        models: [
          { id: "m-def", label: "Default", efforts: ["low", "high"], defaultEffort: "low", isDefault: true },
          { id: "m-active", label: "Active", efforts: ["medium"], defaultEffort: "medium", isDefault: false },
          { id: "m-other-1", label: "Other 1", efforts: [], defaultEffort: null, isDefault: false },
          { id: "m-other-2", label: "Other 2", efforts: [], defaultEffort: null, isDefault: false },
        ],
      },
      capabilities: {
        permissionRequests: true,
        permissionModes: ["ask", "auto"],
        questions: true,
        plans: true,
        cancel: true,
        steer: true,
        resume: true,
        fork: true,
        modelCatalog: true,
      },
    };

    const compactExec = projectCompactExecutor(fullExec, new Set(["m-active"]));
    expect(compactExec.readiness.models.map((m) => m.id)).toEqual(["m-def", "m-active"]);
    expect(compactExec.readiness.modelsOmitted).toBe(true);
    expect(compactExec.readiness.modelCount).toBe(4);

    // Full merge restores all models and clears modelsOmitted.
    const merged = mergeExecutorModels([compactExec], { opencode: fullExec.readiness.models });
    expect(merged[0]?.readiness.models).toHaveLength(4);
    expect(merged[0]?.readiness.modelsOmitted).toBeUndefined();
    expect(merged[0]?.readiness.modelCount).toBe(4);

    // Preserves hydrated RAM catalog when incoming compact snapshot has matching probe + modelCount.
    const preserved = preserveHydratedExecutorModels(merged, [compactExec]);
    expect(preserved[0]?.readiness.models).toHaveLength(4);
    expect(preserved[0]?.readiness.modelsOmitted).toBeUndefined();
    const renamed = { ...compactExec, readiness: { ...compactExec.readiness, modelRevision: "next" } };
    expect(preserveHydratedExecutorModels(merged, [renamed])[0]?.readiness.modelsOmitted).toBe(true);

    // Drops stale RAM catalog when incoming compact snapshot reports a changed modelCount.
    const changedCompact: ExecutorInfo = {
      ...compactExec,
      readiness: { ...compactExec.readiness, modelCount: 5 },
    };
    const refreshed = preserveHydratedExecutorModels(merged, [changedCompact]);
    expect(refreshed[0]?.readiness.models).toHaveLength(2);
    expect(refreshed[0]?.readiness.modelsOmitted).toBe(true);

    // Archived agent snapshot projection strips heavy historical session/usage fields while keeping active agents intact.
    const baseAgent: Agent = {
      id: "a-arch",
      workspaceId: "ws-1",
      title: "Archived Chat",
      executor: "opencode",
      model: "m-active",
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: true,
      archivedAt: 1000,
      pinned: false,
      nativeRef: { executor: "opencode", nativeId: "s-1" },
      nativeSessions: [{ executor: "opencode", nativeId: "s-1", lastSyncedTurnIndex: 3, updatedAt: 1000 }],
      lastContextUsage: {
        inputTokens: 10000,
        outputTokens: 2000,
        contextTokens: 12000,
        contextWindow: 128000,
        updatedAt: 1000,
      },
      usage: { inputTokens: 10000, outputTokens: 2000, contextWindow: 128000, updatedAt: 1000 },
      createdAt: 100,
      updatedAt: 1000,
    };
    const compactArchived = projectCompactSnapshotAgent(baseAgent);
    expect(compactArchived.nativeSessions).toBeUndefined();
    expect(compactArchived.lastContextUsage).toBeUndefined();
    expect(compactArchived.usage).toBeUndefined();
    expect(compactArchived.title).toBe("Archived Chat");

    const activeAgent: Agent = { ...baseAgent, id: "a-live", archived: false, archivedAt: null };
    expect(projectCompactSnapshotAgent(activeAgent)).toBe(activeAgent);
  });
});
