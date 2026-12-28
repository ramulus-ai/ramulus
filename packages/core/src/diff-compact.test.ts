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
import type { Agent } from "./model.ts";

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
    expect(created.patch!.length).toBeLessThanOrEqual(MAX_COMPACT_PATCH_CHARS + 32);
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
