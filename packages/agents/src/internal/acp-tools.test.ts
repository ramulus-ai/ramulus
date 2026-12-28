import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AcpToolOutput,
  acpOutputFrame,
  classifyAcpToolKind,
  extractAcpContentText,
  extractAcpRawOutput,
  extractAcpToolContentText,
  parseAcpPlanUpdate,
} from "./acp-tools.ts";

describe("acp-tools", () => {
  describe("classifyAcpToolKind", () => {
    it("prioritizes subagent and MCP conventions before generic ACP kinds", () => {
      expect(classifyAcpToolKind({ isSubagent: true, kind: "other", name: "task" })).toBe("agent");
      expect(classifyAcpToolKind({ name: "mcp__github__list_issues", kind: "other" })).toBe("mcp");
      expect(classifyAcpToolKind({ name: "mcp/linear/search", kind: "search" })).toBe("mcp");
      expect(classifyAcpToolKind({ title: "mcp:db:query" })).toBe("mcp");
      expect(classifyAcpToolKind({ name: "read_mcp_resource" })).toBe("mcp");
      expect(classifyAcpToolKind({ name: "list_mcp_resources_templates" })).toBe("mcp");
    });

    it("maps explicit ACP kinds directly", () => {
      expect(classifyAcpToolKind({ kind: "read" })).toBe("read");
      expect(classifyAcpToolKind({ kind: "edit" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "delete" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "move" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "write" })).toBe("write");
      expect(classifyAcpToolKind({ kind: "search" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "execute" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "fetch" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "mcp" })).toBe("mcp");
      expect(classifyAcpToolKind({ kind: "agent" })).toBe("agent");
    });

    it("classifies accurately from tool name/title/rawInput when kind is missing, other, think, or switch_mode", () => {
      expect(classifyAcpToolKind({ kind: "other", name: "read_file" })).toBe("read");
      expect(classifyAcpToolKind({ kind: undefined, name: "viewFile" })).toBe("read");
      expect(classifyAcpToolKind({ kind: "other", title: "cat package.json" })).toBe("read");

      expect(classifyAcpToolKind({ kind: "other", name: "write_file" })).toBe("write");
      expect(classifyAcpToolKind({ kind: "other", name: "write_to_file" })).toBe("write");
      expect(classifyAcpToolKind({ kind: undefined, name: "createFile" })).toBe("write");

      expect(classifyAcpToolKind({ kind: "other", name: "edit_file" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "other", name: "search_replace" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "other", name: "apply_patch" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "other", name: "replace_file_content" })).toBe("edit");

      expect(classifyAcpToolKind({ kind: "other", name: "grep" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "ripgrep" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "glob" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "find_by_name" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "web_search" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "think", name: "tool_search" })).toBe("search");

      expect(classifyAcpToolKind({ kind: "other", name: "bash" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "other", name: "run_command" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "other", name: "powershell" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "switch_mode", name: "terminal" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "other", title: "Step 1", rawInput: { command: "pnpm test" } })).toBe(
        "execute",
      );

      expect(classifyAcpToolKind({ kind: "other", name: "web_fetch" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "fetch_url" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "open_url" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "read_url_content" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "browser" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", title: "Inspect", rawInput: { url: "https://example.com" } })).toBe(
        "fetch",
      );

      expect(classifyAcpToolKind({ kind: "other", name: "invoke_subagent" })).toBe("agent");
      expect(classifyAcpToolKind({ kind: "other", name: "spawn_agent" })).toBe("agent");
      expect(classifyAcpToolKind({ kind: "other", title: "Delegate research" })).toBe("agent");

      expect(classifyAcpToolKind({ kind: "other", name: "custom_unknown_widget" })).toBe("other");
    });
  });

  describe("content and rawOutput extraction", () => {
    it("extracts all ACP ContentBlock variants cleanly", () => {
      expect(extractAcpContentText({ type: "text", text: "hello" })).toBe("hello");
      expect(
        extractAcpContentText({
          type: "resource",
          resource: { uri: "file:///a.ts", text: "export const x = 1;" },
        }),
      ).toBe("export const x = 1;");
      expect(
        extractAcpContentText({
          type: "resource",
          resource: { uri: "file:///doc.pdf", mimeType: "application/pdf" },
        }),
      ).toBe("[Resource: file:///doc.pdf (application/pdf)]");
      expect(
        extractAcpContentText({
          type: "resource_link",
          name: "Spec",
          uri: "https://example.com/spec",
        }),
      ).toBe("[Spec](https://example.com/spec)");
      expect(extractAcpContentText({ type: "image", mimeType: "image/png" })).toBe("[Image: image/png]");
      expect(extractAcpContentText({ type: "audio", mimeType: "audio/wav" })).toBe("[Audio: audio/wav]");
      // Media labels are suppressed when text blocks are already present in an array.
      expect(
        extractAcpContentText([
          { type: "text", text: "Screenshot captured" },
          { type: "image", mimeType: "image/png" },
        ]),
      ).toBe("Screenshot captured");
    });

    it("extracts ToolCallContent including terminal blocks and skips diffs", () => {
      expect(
        extractAcpToolContentText([
          { type: "diff", path: "a.ts", oldText: "a", newText: "b" },
          { type: "content", content: { type: "text", text: "applied" } },
          { type: "terminal", terminalId: "term-1" },
          { type: "terminal", terminalId: "term-2", output: "PASS 4 tests" },
        ]),
      ).toBe("applied\n[Terminal: term-1]\nPASS 4 tests");
    });

    it("extracts rawOutput from combinedOutput, stdout/stderr, result fields, and bounded JSON fallback", () => {
      expect(extractAcpRawOutput({ combined_output: "all out", stdout: "ignored" })).toBe("all out");
      expect(extractAcpRawOutput({ stdout: "hello", stderr: "warn", exitCode: 0 })).toBe("hello\nwarn");
      expect(extractAcpRawOutput({ stderr: "boom", exit_code: 1 })).toBe("boom");
      expect(extractAcpRawOutput({ result: "ok" })).toBe("ok");
      expect(extractAcpRawOutput({ summary: "3 matches" })).toBe("3 matches");
      expect(extractAcpRawOutput({ exitCode: 0 })).toBeNull();
      expect(extractAcpRawOutput({})).toBeNull();
      expect(extractAcpRawOutput({ files: ["a.ts", "b.ts"], count: 2 })).toContain('"files"');
      const huge = extractAcpRawOutput({ payload: "x".repeat(500) }, 64);
      expect(huge).toBeTruthy();
      expect(huge!.endsWith("…")).toBe(true);
      expect(huge!.length).toBeLessThanOrEqual(66);
    });
  });

  describe("AcpToolOutput", () => {
    it.each([127999, 128000, 128001, 144001])("checks all %i prefix units before delivering the suffix", async (n) => {
      const stream = new AcpToolOutput();
      const first = `初${"尾".repeat(n - 1)}`;
      const snapshot = (text: string) => stream.push({ mode: "snapshot", text });
      expect(snapshot(first)).toBe(first);
      expect(snapshot(first)).toBeNull();
      expect(snapshot(`${first}字`)).toBe("字");
      expect(snapshot(`${first}字`)).toBeNull();
      expect(stream.correcting).toBe(false);
      expect(stream.summary.length).toBeLessThanOrEqual(128000);
      const rewritten = `新${first.slice(1)}字`;
      expect(await snapshot(rewritten)).toBeNull();
      expect(await stream.finish()).toBe(rewritten);
      expect(stream.work.retainedUnits).toBe(0);
    });

    it("compares every prefix but only copies new units over 1024 one-byte appends", async () => {
      const stream = new AcpToolOutput();
      const snapshot = (text: string) => stream.push(acpOutputFrame(undefined, { combinedOutput: text }, false)!);
      const n = 144001;
      const count = 1024;
      const frames = `A${"b".repeat(n - 1)}${"!".repeat(count)}`;
      expect(snapshot(frames.slice(0, n))).toBe(frames.slice(0, n));
      for (let i = 1; i <= count; i++) {
        expect(snapshot(frames.slice(0, n + i))).toBe("!");
      }
      expect(stream.work).toEqual({
        comparedUnits: n * count + (count * (count - 1)) / 2,
        hashedUnits: 0,
        copiedUnits: n + count,
        retainedUnits: n + count,
        blocks: 1,
      });
      expect(snapshot(frames)).toBeNull();
      expect(stream.work.copiedUnits).toBe(n + count);
      expect(stream.summary).toBe(frames.slice(-2048));
      const middle = Math.floor(n / 2);
      const changed = `${frames.slice(0, middle)}c${frames.slice(middle + 1)}?`;
      expect(await snapshot(changed)).toBeNull();
      expect(stream.correcting).toBe(true);
      expect(await stream.finish()).toBe(changed);
      expect(stream.work.retainedUnits).toBe(0);
    });

    it("checks inner blocks across a split surrogate pair, then releases the prefix on truncation", async () => {
      const budget = { units: 0 };
      const stream = new AcpToolOutput(tmpdir, budget);
      const snapshot = (text: string) => stream.push({ mode: "snapshot", text });
      const start = `${"界".repeat(127999)}\ud83d`;
      expect(snapshot(start)).toBe(start);
      const head = `${start}\ude0a`;
      expect(snapshot(head)).toBe("\ude0a");
      const middle = "字".repeat(2048);
      const end = "😊".repeat(1024);
      expect(stream.push({ mode: "chunk", text: middle })).toBe(middle);
      expect(snapshot(head + middle + end)).toBe(end);
      expect(snapshot(head + middle + end)).toBeNull();
      expect(stream.work.blocks).toBe(3);
      expect(stream.summary).toBe(end);
      expect(await snapshot(`${head}改${middle.slice(1)}${end}!`)).toBeNull();
      expect(stream.correcting).toBe(true);
      expect(stream.work.hashedUnits).toBe(0);
      expect(await snapshot("短")).toBeNull();
      expect(budget.units).toBe(0);
      expect(stream.work.retainedUnits).toBe(1);
      expect(await snapshot("短😊")).toBeNull();
      expect(await stream.finish()).toBe("短😊");
      expect(stream.summary).toBe("");
    });

    it("avoids allocating a full prefix that cannot grow even once", async () => {
      const stream = new AcpToolOutput();
      const full = "界".repeat(1024 * 1024);
      expect(stream.push({ mode: "snapshot", text: full })).toBe(full);
      expect(stream.work).toMatchObject({ retainedUnits: 2048, copiedUnits: 2048, blocks: 0 });
      expect(stream.push({ mode: "snapshot", text: `${full}!` })).toBe("!");
      expect(stream.push({ mode: "snapshot", text: `${full}!` })).toBeNull();
      expect(await stream.finish()).toBeNull();
    });

    it("bounds the session across calls and verifies the whole prefix even on overflow", async () => {
      const budget = { units: 0 };
      const first = new AcpToolOutput(tmpdir, budget);
      const other = new AcpToolOutput(tmpdir, budget);
      const isolated = new AcpToolOutput();
      const limit = 1024 * 1024;
      const large = "a".repeat(limit - 2);
      const small = "b".repeat(144001);
      expect(first.push({ mode: "snapshot", text: large })).toBe(large);
      expect(first.push({ mode: "chunk", text: "😊" })).toBe("😊");
      expect(budget.units).toBe(limit);
      expect(other.push({ mode: "snapshot", text: small })).toBe(small);
      expect(other.push({ mode: "snapshot", text: small })).toBeNull();
      expect(other.work).toMatchObject({ retainedUnits: 2048, hashedUnits: 2 * small.length, blocks: 0 });
      expect(isolated.push({ mode: "snapshot", text: small })).toBe(small);
      expect(isolated.work.retainedUnits).toBe(small.length);
      expect(await isolated.finish()).toBeNull();
      expect(isolated.work.retainedUnits).toBe(0);
      expect(budget.units).toBe(limit);

      const overflow = `${large}😊!`;
      expect(first.push({ mode: "snapshot", text: overflow })).toBe("!");
      expect(budget.units).toBe(0);
      expect(first.push({ mode: "snapshot", text: overflow })).toBeNull();
      expect(first.work).toMatchObject({ retainedUnits: 2048, hashedUnits: 2 * overflow.length, blocks: 0 });
      expect(other.push({ mode: "snapshot", text: small })).toBeNull();
      expect(budget.units).toBe(small.length);
      expect(other.push({ mode: "snapshot", text: `${small}?` })).toBe("?");
      expect(other.work.hashedUnits).toBe(3 * small.length);
      expect(budget.units).toBe(small.length + 1);
      const changed = `${overflow.slice(0, limit / 2)}z${overflow.slice(limit / 2 + 1)}.`;
      expect(await first.push({ mode: "snapshot", text: changed })).toBeNull();
      expect(first.correcting).toBe(true);
      expect(other.correcting).toBe(false);
      expect(await first.finish()).toBe(changed);
      expect(first.work.retainedUnits).toBe(0);
      expect(budget.units).toBe(small.length + 1);
      await other.dispose();
      await other.dispose();
      expect(budget.units).toBe(0);
      expect(other.work.retainedUnits).toBe(0);
    });

    it("retains identical explicit chunks and does not guess a snapshot from their contents", async () => {
      const stream = new AcpToolOutput();
      for (const chunk of ["line", "line", "lineline"]) {
        expect(stream.push(acpOutputFrame(undefined, { outputDelta: chunk }, false)!)).toBe(chunk);
      }
      expect(stream.summary).toBe("linelinelineline");
      expect(stream.push({ mode: "snapshot", text: `${stream.summary}!` })).toBe("!");
      expect(acpOutputFrame([], { exitCode: 0 }, true)).toBeNull();
      expect(acpOutputFrame([], { stdout: "", stderr: "", exitCode: 0 }, true)).toBeNull();
      expect(stream.push(acpOutputFrame([], undefined, false)!)).toBeNull();
      expect(await stream.finish()).toBe("");
    });

    it("bounds tracking after a clear and replays repeated chunks across split UTF-16 pairs", async () => {
      const dir = mkdtempSync(join(tmpdir(), "acp-correction-"));
      const stream = new AcpToolOutput(() => dir);
      try {
        expect(stream.push({ mode: "snapshot", text: "old" })).toBe("old");
        expect(stream.push(acpOutputFrame([], undefined, false)!)).toBeNull();
        const head = `${"界".repeat(128000)}\ud83d`;
        expect(await stream.push({ mode: "chunk", text: head })).toBeNull();
        const part = "次".repeat(1024);
        expect(await stream.push({ mode: "chunk", text: "\ude0a" })).toBeNull();
        for (let i = 0; i < 512; i++) {
          expect(await stream.push({ mode: "chunk", text: part })).toBeNull();
        }
        const full = `${head}\ude0a${part.repeat(512)}`;
        expect(await stream.push({ mode: "snapshot", text: full })).toBeNull();
        expect(await stream.push({ mode: "snapshot", text: `${full}!` })).toBeNull();
        expect(stream.summary).toBe(`${full}!`.slice(-2048));
        expect(readdirSync(dir)).toHaveLength(1);
        expect(await stream.finish()).toBe(`${full}!`);
        expect(readdirSync(dir)).toEqual([]);
      } finally {
        await stream.dispose();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("discards a superseded spill and accepts a shorter correction or an explicit terminal clear", async () => {
      const dir = mkdtempSync(join(tmpdir(), "acp-superseded-"));
      try {
        for (const end of ["short", "rewrite", "clear", "dispose"]) {
          const stream = new AcpToolOutput(() => dir);
          const snapshot = (text: string) => stream.push({ mode: "snapshot", text });
          expect(snapshot("old")).toBe("old");
          expect(await snapshot("a".repeat(144001))).toBeNull();
          if (end === "short") {
            expect(await snapshot("短")).toBeNull();
            expect(await snapshot("短😊")).toBeNull();
            expect(await stream.finish()).toBe("短😊");
          } else if (end === "rewrite") {
            const next = `新${"a".repeat(144000)}`;
            expect(await snapshot(next)).toBeNull();
            expect(await stream.finish()).toBe(next);
          } else if (end === "clear") {
            expect(await stream.finish("")).toBe("");
          } else {
            await stream.dispose();
          }
          expect(readdirSync(dir)).toEqual([]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("preserves compatible append fallback for untagged raw output", () => {
      const stream = new AcpToolOutput();
      const push = (text: string) => stream.push(acpOutputFrame(null, text, false)!);
      expect(push("a")).toBe("a");
      expect(push("ab")).toBe("b");
      expect(push("ab")).toBeNull();
      expect(push("c")).toBe("c");
      expect(stream.summary).toBe("abc");
    });
  });

  describe("parseAcpPlanUpdate", () => {
    it("parses structured items, markdown checklists, and file URIs", () => {
      expect(
        parseAcpPlanUpdate({
          type: "items",
          planId: "p1",
          entries: [
            { content: "Audit protocol", status: "completed" },
            { content: "Write tests", status: "in_progress" },
            { content: "Ship", status: "pending" },
          ],
        }),
      ).toEqual([
        { text: "Audit protocol", status: "completed" },
        { text: "Write tests", status: "in_progress" },
        { text: "Ship", status: "pending" },
      ]);

      expect(
        parseAcpPlanUpdate({
          type: "markdown",
          planId: "p2",
          content: "# Plan\n- [x] Read code\n- [-] Implement fix\n- [ ] Verify build\n",
        }),
      ).toEqual([
        { text: "Read code", status: "completed" },
        { text: "Implement fix", status: "in_progress" },
        { text: "Verify build", status: "pending" },
      ]);

      expect(
        parseAcpPlanUpdate({
          type: "file",
          planId: "p3",
          uri: "file:///workspace/PLAN.md",
        }),
      ).toEqual([{ text: "Plan: /workspace/PLAN.md", status: "in_progress" }]);

      expect(parseAcpPlanUpdate({ type: "items", entries: [] })).toEqual([]);
      expect(parseAcpPlanUpdate(null)).toBeNull();
    });
  });
});
