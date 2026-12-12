// Soft, non-blocking structural lint for Spec documents and changes.
import type { SpecChange, SpecValidationIssue, SpecValidationReport } from "@ramulus/core";
import { extractDocumentLinks, parseDocumentStructure, resolveSourceDocLinks } from "@ramulus/documents";
import { parseDeltaSpec } from "./delta.ts";
import { suggestSpecStatus } from "./workflow.ts";

export function validateSpecChange(input: {
  change: SpecChange;
  files: ReadonlyArray<{ relPath: string; content: string }>;
  allSourcePaths: ReadonlySet<string>;
  openComments: number;
  hasActiveAgents: boolean;
}): SpecValidationReport {
  const issues: SpecValidationIssue[] = [];
  let taskTotal = 0;
  let taskDone = 0;
  let hasAcceptanceSection = false;
  let hasNonEmptyBody = false;

  for (const file of input.files) {
    const structure = parseDocumentStructure(file.content, file.relPath);
    taskTotal += structure.tasks.length;
    taskDone += structure.tasks.filter((t) => t.checked).length;

    if (structure.words >= 8) hasNonEmptyBody = true;
    if (
      structure.headings.some((h) => /acceptance|criteria|verification|验收|验证|测试/i.test(h.text)) ||
      structure.tasks.length > 0
    ) {
      hasAcceptanceSection = true;
    }

    for (const block of structure.mermaidBlocks) {
      if (!block.valid) {
        issues.push({
          severity: "warning",
          code: "invalid_mermaid",
          relPath: file.relPath,
          line: block.lineStart,
          message: block.error ?? "Invalid Mermaid diagram block",
        });
      }
    }

    const { links } = extractDocumentLinks(file.content, file.relPath);
    const resolved = resolveSourceDocLinks(links, input.allSourcePaths);
    for (const link of resolved) {
      if (link.broken) {
        issues.push({
          severity: "warning",
          code: "broken_doc_link",
          relPath: file.relPath,
          line: link.line,
          message: `Broken document link: ${link.raw}`,
        });
      }
    }

    if (file.relPath.includes("/specs/")) {
      const blocks = parseDeltaSpec(file.content);
      if (blocks.length === 0) {
        issues.push({
          severity: "info",
          code: "delta_missing_ops",
          relPath: file.relPath,
          line: 1,
          message: "Delta spec has no ADDED / MODIFIED / REMOVED requirement sections yet.",
        });
      }
    }
  }

  if (!hasNonEmptyBody) {
    issues.push({
      severity: "warning",
      code: "thin_content",
      relPath: input.change.primaryFile,
      line: 1,
      message: "Spec content is very short; add context or concrete goals before implementation.",
    });
  }

  if (!hasAcceptanceSection) {
    issues.push({
      severity: "info",
      code: "missing_acceptance",
      relPath: input.change.primaryFile,
      line: null,
      message: "Consider adding an Acceptance Criteria section or checklist tasks so implementation can be verified.",
    });
  }

  if (input.openComments > 0) {
    issues.push({
      severity: "info",
      code: "open_review_comments",
      relPath: null,
      line: null,
      message: `${input.openComments} inline review comment(s) are still open.`,
    });
  }

  if (
    taskTotal > 0 &&
    taskDone < taskTotal &&
    (input.change.status === "verifying" || input.change.status === "archived")
  ) {
    issues.push({
      severity: "warning",
      code: "unchecked_tasks",
      relPath: null,
      line: null,
      message: `${taskTotal - taskDone} of ${taskTotal} checklist task(s) are still unchecked.`,
    });
  }

  const suggestedStatus = suggestSpecStatus({
    current: input.change.status,
    openComments: input.openComments,
    taskTotal,
    taskDone,
    hasActiveAgents: input.hasActiveAgents,
  });

  return {
    changeId: input.change.id,
    ok: issues.every((i) => i.severity !== "warning"),
    suggestedStatus,
    issues,
    taskTotal,
    taskDone,
    openComments: input.openComments,
  };
}
