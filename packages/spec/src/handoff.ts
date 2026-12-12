// Reference-first ContextBundle builder for Spec -> Agent/Worktree/Suite dispatch
// and Planning Boundary inline-comment batch revision prompt assembly.
import type { ContextBundle, ContextRef, SpecChange, SpecCommentThread } from "@ramulus/core";
import { extractSectionBySlug, parseDocumentStructure } from "@ramulus/documents";

function extractBulletLines(sectionContent: string | null | undefined, maxItems = 12): string[] {
  if (!sectionContent) return [];
  const out: string[] = [];
  for (const raw of sectionContent.split(/\r?\n/)) {
    const m = /^\s*[-*+]\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(raw);
    if (m?.[1]) {
      const cleaned = m[1].trim().slice(0, 480);
      if (cleaned) out.push(cleaned);
    }
    if (out.length >= maxItems) break;
  }
  return out;
}

export function buildSpecContextBundle(input: {
  change: SpecChange;
  files: ReadonlyArray<{ relPath: string; content: string }>;
  taskKeys?: readonly string[];
  extraInstructions?: string;
}): ContextBundle {
  const primary = input.files.find((f) => f.relPath === input.change.primaryFile) ?? input.files[0];
  const designFile = input.files.find((f) => f.relPath.toLowerCase().endsWith("design.md"));
  const tasksFile = input.files.find((f) => f.relPath.toLowerCase().endsWith("tasks.md")) ?? primary;

  const primaryText = primary?.content ?? "";
  const objectiveSection =
    extractSectionBySlug(primaryText, "objective") ??
    extractSectionBySlug(primaryText, "why") ??
    parseDocumentStructure(primaryText, input.change.title).sections[0];
  const acceptanceSection =
    extractSectionBySlug(primaryText, "acceptance-criteria") ??
    extractSectionBySlug(primaryText, "acceptance") ??
    extractSectionBySlug(primaryText, "验收标准");
  const decisionSection = designFile
    ? (extractSectionBySlug(designFile.content, "architecture-key-decisions") ??
      extractSectionBySlug(designFile.content, "decisions"))
    : null;

  const tasks = tasksFile ? parseDocumentStructure(tasksFile.content).tasks : [];
  const taskKeys = input.taskKeys;
  const selectedTasks =
    taskKeys && taskKeys.length > 0
      ? tasks.filter((t) => taskKeys.includes(t.key) || (t.explicitId ? taskKeys.includes(t.explicitId) : false))
      : tasks.filter((t) => !t.checked);

  const refs: ContextRef[] = input.files.slice(0, 24).map((f) => ({
    kind: "spec" as const,
    sourceId: input.change.sourceId,
    changeId: input.change.id,
    relPath: f.relPath,
    note: f.relPath === input.change.primaryFile ? "Primary Spec document" : undefined,
  }));

  const objective = `Implement Spec "${input.change.title}" (${input.change.slug})${
    input.extraInstructions?.trim() ? ` — ${input.extraInstructions.trim()}` : ""
  }`.slice(0, 4000);

  const background = [
    objectiveSection?.content.slice(0, 3500) ?? "",
    selectedTasks.length > 0
      ? `Target Tasks:\n${selectedTasks.map((t) => `- [${t.checked ? "x" : " "}] (${t.key}) ${t.text}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 8000);

  return {
    objective,
    background,
    decisions: extractBulletLines(decisionSection?.content, 16),
    constraints: [
      `Follow the Spec contract in source ${input.change.sourceId} (change ${input.change.id}).`,
      "Update completed Spec checklist items via `ramulus spec task check` once verified.",
    ],
    acceptanceCriteria: [
      ...extractBulletLines(acceptanceSection?.content, 16),
      ...selectedTasks.slice(0, 8).map((t) => `Task ${t.key}: ${t.text}`),
    ].slice(0, 24),
    refs,
    expectedReportFormat:
      "Summarize implemented changes, verification commands run, and any remaining blockers or deviations from the Spec.",
  };
}

/** Builds a clean Planning Boundary prompt packaging open inline review comments for Agent revision. */
export function buildSpecRevisionPrompt(input: {
  change: SpecChange;
  relPath: string;
  threads: readonly SpecCommentThread[];
  instruction?: string;
}): string {
  const lines: string[] = [
    `[Ramulus Spec Planning Revision · source=${input.change.sourceId} · change=${input.change.id} · file=${input.relPath}]`,
    "PLANNING BOUNDARY: You may inspect repository code read-only, and you MUST ONLY modify the Spec documents in this change. Do NOT edit production/application source code.",
  ];
  if (input.instruction?.trim()) {
    lines.push(`Operator instruction:\n${input.instruction.trim()}`);
  }
  if (input.threads.length > 0) {
    lines.push("Open inline review comments to address:");
    for (const [idx, thread] of input.threads.entries()) {
      const latestBody = thread.messages.map((m) => `[${m.authorLabel}]: ${m.body}`).join("\n  ");
      lines.push(
        `${idx + 1}. Thread \`${thread.id}\` (${thread.kind}, lines ${thread.anchor.lineStart}-${thread.anchor.lineEnd})`,
        `   Quoted text: "${thread.anchor.quote}"`,
        `   Notes:\n  ${latestBody}`,
      );
    }
    lines.push(
      'After updating the Spec file(s), reply to each addressed thread via `ramulus spec comment reply <threadId> --body "<what changed>"`.',
    );
  }
  return lines.join("\n\n");
}
