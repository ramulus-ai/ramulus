import { describe, expect, it } from "vitest";
import {
  buildCommentAnchor,
  buildUnifiedDiff,
  extractDocumentLinks,
  extractSectionBySlug,
  parseDocumentStructure,
  parseFrontmatter,
  reattachCommentAnchor,
  resolveSourceDocLinks,
  toggleMarkdownTask,
  updateFrontmatter,
  validateMermaidCode,
} from "./index.ts";

describe("@ramulus/documents", () => {
  it("parses and updates YAML frontmatter losslessly while preserving untouched keys, comments and CRLF", () => {
    const src = [
      "---",
      "# keep comment",
      'title: "Host Architecture"',
      "ownership: generated",
      "sourceGlobs:",
      "  - apps/host/src/**",
      "  - packages/core/src/model.ts",
      "generatedBy:",
      "  executor: codex",
      "  model: gpt-6-luna",
      "---",
      "# Body Heading",
      "",
      "Untouched body text.",
    ].join("\r\n");

    const parsed = parseFrontmatter(src);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.data.title).toBe("Host Architecture");
    expect(parsed.data.ownership).toBe("generated");
    expect(parsed.data.sourceGlobs).toEqual(["apps/host/src/**", "packages/core/src/model.ts"]);
    expect(parsed.data.generatedBy).toEqual({ executor: "codex", model: "gpt-6-luna" });
    expect(parsed.eol).toBe("\r\n");

    const updated = updateFrontmatter(src, { ownership: "hybrid", sourceCommit: "abc1234" });
    expect(updated).toContain("# keep comment");
    expect(updated).toContain("ownership: hybrid");
    expect(updated).toContain("sourceCommit: abc1234");
    expect(updated).toContain("Untouched body text.");
    expect(updated.includes("\r\n")).toBe(true);
    const reparsed = parseFrontmatter(updated);
    expect(reparsed.data.ownership).toBe("hybrid");
    expect(reparsed.data.sourceCommit).toBe("abc1234");
    expect(reparsed.data.sourceGlobs).toEqual(["apps/host/src/**", "packages/core/src/model.ts"]);
    expect(reparsed.body).toBe(parsed.body);
  });

  it("extracts headings, tasks, mermaid validation, sections, and toggles checkboxes surgically", () => {
    const doc = [
      "---",
      "title: Feature Spec",
      "---",
      "# Feature Spec",
      "",
      "## Goals",
      "Build fast search 支持中文.",
      "",
      "```mermaid",
      "flowchart LR",
      '  A["Source"] --> B["Index"]',
      "```",
      "",
      "```mermaid",
      "gantt",
      "  section Bad",
      "```",
      "",
      "## Tasks",
      "- [ ] [#T1] Implement FTS5 index",
      "- [x] Wire CLI command",
      "  - [ ] Add unit tests",
    ].join("\n");

    const structure = parseDocumentStructure(doc);
    expect(structure.title).toBe("Feature Spec");
    expect(structure.headings.map((h) => h.id)).toEqual(["feature-spec", "goals", "tasks"]);
    expect(structure.tasks).toHaveLength(3);
    expect(structure.tasks[0]?.key).toBe("T1");
    expect(structure.tasks[0]?.checked).toBe(false);
    expect(structure.tasks[1]?.checked).toBe(true);
    expect(structure.mermaidBlocks).toHaveLength(2);
    expect(structure.mermaidBlocks[0]?.valid).toBe(true);
    expect(structure.mermaidBlocks[1]?.valid).toBe(false);
    expect(structure.words).toBeGreaterThan(10);

    const toggled = toggleMarkdownTask(doc, { taskKey: "T1" }, true);
    expect(toggled.updated).toBe(true);
    expect(toggled.content.split("\n")).toHaveLength(doc.split("\n").length);
    expect(toggled.content).toContain("- [x] [#T1] Implement FTS5 index");
    expect(toggled.content).toContain("  - [ ] Add unit tests");

    const section = extractSectionBySlug(doc, "goals");
    expect(section?.heading).toBe("Goals");
    expect(section?.content).toContain("Build fast search");
    expect(section?.content).not.toContain("Implement FTS5");
  });

  it("extracts relative links, wikilinks, and code anchors while ignoring code spans/fences", () => {
    const md = [
      "# Architecture",
      "",
      "See [Overview](./overview.md#intro) and [[Scheduling|Plans]].",
      "Implementation in [host.ts#L10-L42](apps/host/src/host.ts#L10-L42), [README.md#L1-L12](README.md#L1-L12), and [missing.md](./missing.md).",
      "Inline example `[fake.ts#L1](fake.ts#L1)` must be ignored.",
      "```ts",
      "// [also-ignored](ignored.ts#L2)",
      "```",
    ].join("\n");

    const { links, codeAnchors } = extractDocumentLinks(md, "docs/architecture.md");
    expect(codeAnchors).toHaveLength(2);
    expect(codeAnchors[0]).toMatchObject({
      targetPath: "apps/host/src/host.ts",
      lineStart: 10,
      lineEnd: 42,
    });
    expect(codeAnchors[1]).toMatchObject({
      targetPath: "README.md",
      lineStart: 1,
      lineEnd: 12,
    });

    const resolved = resolveSourceDocLinks(links, new Set(["docs/overview.md", "docs/scheduling.md"]));
    const overview = resolved.find((l) => l.label === "Overview");
    const wiki = resolved.find((l) => l.kind === "wikilink");
    const readmeAnchor = resolved.find((l) => l.label === "README.md#L1-L12");
    const missing = resolved.find((l) => l.label === "missing.md");
    expect(overview).toMatchObject({ targetPath: "docs/overview.md", broken: false });
    expect(wiki).toMatchObject({ targetPath: "docs/scheduling.md", broken: false });
    expect(readmeAnchor).toMatchObject({ kind: "code_anchor", targetPath: "README.md", broken: false });
    expect(missing).toMatchObject({ broken: true });
  });

  it("reattaches inline comment anchors accurately across edits and marks deleted text orphaned", () => {
    const original = [
      "# Proposal",
      "",
      "Intro paragraph before target.",
      "The Host enforces strict path fencing for all writes.",
      "Outro paragraph after target.",
    ].join("\n");

    const anchor = buildCommentAnchor(original, 4, 4, "strict path fencing");
    expect(reattachCommentAnchor(original, anchor).confidence).toBe("exact");

    const shifted = `# Proposal\n\nNew section line 1\nNew section line 2\n\n${original.split("\n").slice(2).join("\n")}`;
    const moved = reattachCommentAnchor(shifted, anchor);
    expect(moved.matched).toBe(true);
    expect(moved.confidence).toBe("relocated");
    expect(moved.anchor.lineStart).toBe(7);

    const deleted = original.replace("strict path fencing", "completely rewritten wording");
    const orphaned = reattachCommentAnchor(deleted, anchor);
    expect(orphaned.matched).toBe(false);
    expect(orphaned.confidence).toBe("orphaned");
  });

  it("property invariants: frontmatter update round-trip and unified diff accuracy", () => {
    for (let i = 0; i < 20; i++) {
      const body = `# Doc ${i}\n\nLine A ${i}\nLine B ${i}\n`;
      const withFm = updateFrontmatter(body, { title: `Title: #${i}`, tags: ["a", `tag-${i}`] });
      const parsed = parseFrontmatter(withFm);
      expect(parsed.body).toBe(body);
      expect(parsed.data.title).toBe(`Title: #${i}`);
      expect(parsed.data.tags).toEqual(["a", `tag-${i}`]);

      const noDiff = buildUnifiedDiff("doc.md", withFm, withFm);
      expect(noDiff.status).toBe("unchanged");
      expect(noDiff.additions).toBe(0);
      expect(noDiff.deletions).toBe(0);

      const modified = withFm.replace(`Line B ${i}`, `Line B updated ${i}\nLine C ${i}`);
      const diff = buildUnifiedDiff("doc.md", withFm, modified);
      expect(diff.status).toBe("modified");
      expect(diff.additions).toBe(2);
      expect(diff.deletions).toBe(1);
      expect(diff.patch).toContain(`+Line C ${i}`);
    }
    expect(validateMermaidCode('sequenceDiagram\n  A->>B: "ok"').valid).toBe(true);
    expect(validateMermaidCode('flowchart TD\n  A["unclosed]').valid).toBe(false);
  });

  it("produces minimal scattered hunks for large multi-hundred-line documents without whole-file dumps", () => {
    const beforeLines = Array.from({ length: 1000 }, (_, i) => `Line ${i + 1}: stable content ${i * 7}`);
    const afterLines = [...beforeLines];
    afterLines[25] = "Line 26: updated top section";
    afterLines[940] = "Line 941: updated bottom section";
    const diff = buildUnifiedDiff("spec.md", beforeLines.join("\n"), afterLines.join("\n"));
    expect(diff.status).toBe("modified");
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(2);
    expect(diff.patch.match(/^@@ /gm)?.length).toBe(2);
    expect(diff.patch).toContain("+Line 26: updated top section");
    expect(diff.patch).toContain("+Line 941: updated bottom section");
  });
});
