// Lightweight non-dogmatic Spec scaffolding, progressive Quick -> Structured upgrade,
// and lifecycle state transition rules.
import type { SpecMode, SpecStatus } from "@ramulus/core";
import { slugifySpecName } from "./discovery.ts";

export interface ScaffoldFile {
  relPath: string;
  content: string;
}

export function buildSpecScaffold(input: {
  title: string;
  slug?: string;
  mode: SpecMode;
  summary?: string;
  initialContent?: string;
  prefix?: string;
}): { slug: string; relPath: string; primaryFile: string; files: ScaffoldFile[] } {
  const slug = slugifySpecName(input.slug ?? input.title);
  const pfx = input.prefix ? `${input.prefix.replace(/\/+$/, "")}/` : "";
  const summary = input.summary?.trim() || "Describe the goal, motivation, and scope of this change.";

  if (input.mode === "generic") {
    const relPath = `${pfx}${slug}.md`;
    const content =
      input.initialContent ??
      [
        "---",
        `title: "${input.title.replace(/"/g, '\\"')}"`,
        "status: draft",
        "mode: generic",
        "---",
        "",
        `# ${input.title}`,
        "",
        summary,
        "",
        "## Acceptance Criteria",
        "- [ ] [#T1] Define observable behavior and verification check",
        "",
      ].join("\n");
    return { slug, relPath, primaryFile: relPath, files: [{ relPath, content }] };
  }

  if (input.mode === "quick") {
    const dir = `${pfx}changes/${slug}`;
    const primaryFile = `${dir}/spec.md`;
    const content =
      input.initialContent ??
      [
        "---",
        `title: "${input.title.replace(/"/g, '\\"')}"`,
        "status: draft",
        "mode: quick",
        "---",
        "",
        `# ${input.title}`,
        "",
        "## Objective",
        summary,
        "",
        "## Proposed Approach",
        "- Outline key design choices, touched modules, and edge cases.",
        "",
        "## Acceptance Criteria",
        "- State concrete, verifiable outcomes.",
        "",
        "## Tasks",
        "- [ ] [#T1] Implement core behavior",
        "- [ ] [#T2] Add automated tests and verify",
        "",
      ].join("\n");
    return { slug, relPath: dir, primaryFile, files: [{ relPath: primaryFile, content }] };
  }

  // Structured change: proposal + design + delta spec + tasks
  const dir = `${pfx}changes/${slug}`;
  const proposalPath = `${dir}/proposal.md`;
  const designPath = `${dir}/design.md`;
  const deltaPath = `${dir}/specs/${slug}/spec.md`;
  const tasksPath = `${dir}/tasks.md`;

  const files: ScaffoldFile[] = [
    {
      relPath: proposalPath,
      content:
        input.initialContent ??
        [
          "---",
          `title: "${input.title.replace(/"/g, '\\"')}"`,
          "status: draft",
          "mode: structured",
          "---",
          "",
          `# ${input.title}`,
          "",
          "## Why",
          summary,
          "",
          "## Scope & Non-Goals",
          "- In scope:",
          "- Out of scope:",
          "",
          "## Acceptance Criteria",
          "- Verifiable requirement 1",
          "",
        ].join("\n"),
    },
    {
      relPath: designPath,
      content: [
        `# Design: ${input.title}`,
        "",
        "## Architecture & Key Decisions",
        "- Describe data flow, contracts, and trade-offs.",
        "",
        "## Risks & Rollback",
        "- Note compatibility, permissions, or recovery considerations.",
        "",
      ].join("\n"),
    },
    {
      relPath: deltaPath,
      content: [
        `# Delta Spec: ${slug}`,
        "",
        "## ADDED Requirements",
        "",
        `### ${input.title}`,
        "- The system SHALL satisfy the behaviors defined in this change.",
        "",
      ].join("\n"),
    },
    {
      relPath: tasksPath,
      content: [
        `# Tasks: ${input.title}`,
        "",
        "- [ ] [#T1] Implement contracts and domain logic",
        "- [ ] [#T2] Wire Host/Client/UI integration",
        "- [ ] [#T3] Run verification suite and inspect results",
        "",
      ].join("\n"),
    },
  ];
  return { slug, relPath: dir, primaryFile: proposalPath, files };
}

/**
 * Generates companion files needed to upgrade a Generic or Quick Spec into a Structured Change
 * without overwriting any existing authored files.
 */
export function buildUpgradeScaffold(input: {
  title: string;
  slug: string;
  currentRelPath: string;
  existingRelPaths: ReadonlySet<string>;
  requestedFiles?: readonly ("proposal" | "design" | "delta" | "tasks")[];
}): { nextRelPath: string; files: ScaffoldFile[] } {
  const isSingleFile = /\.md$/i.test(input.currentRelPath);
  const dir = isSingleFile ? `changes/${input.slug}` : input.currentRelPath.replace(/\/+$/, "");
  const wanted = new Set(input.requestedFiles ?? ["proposal", "design", "delta", "tasks"]);
  const full = buildSpecScaffold({ title: input.title, slug: input.slug, mode: "structured" });

  const files: ScaffoldFile[] = [];
  for (const f of full.files) {
    const adjustedPath = f.relPath.replace(`changes/${input.slug}`, dir);
    if (input.existingRelPaths.has(adjustedPath)) continue;
    if (adjustedPath.endsWith("/proposal.md") && !wanted.has("proposal")) continue;
    if (adjustedPath.endsWith("/design.md") && !wanted.has("design")) continue;
    if (adjustedPath.includes("/specs/") && !wanted.has("delta")) continue;
    if (adjustedPath.endsWith("/tasks.md") && !wanted.has("tasks")) continue;
    files.push({ relPath: adjustedPath, content: f.content });
  }
  return { nextRelPath: dir, files };
}

const ALLOWED_TRANSITIONS: Record<SpecStatus, readonly SpecStatus[]> = {
  draft: ["review", "approved", "archived", "abandoned"],
  review: ["draft", "approved", "abandoned"],
  approved: ["review", "implementing", "archived", "abandoned"],
  implementing: ["verifying", "review", "archived", "abandoned"],
  verifying: ["implementing", "archived", "abandoned"],
  archived: ["draft"],
  abandoned: ["draft"],
};

export function canTransitionSpecStatus(from: SpecStatus, to: SpecStatus): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Suggests a lifecycle status based on review threads, linked agents, and task progress without forcing it. */
export function suggestSpecStatus(input: {
  current: SpecStatus;
  openComments: number;
  taskTotal: number;
  taskDone: number;
  hasActiveAgents: boolean;
}): SpecStatus | null {
  if (input.current === "archived" || input.current === "abandoned") return null;
  if (input.current === "draft" && input.openComments > 0) return "review";
  if (input.current === "approved" && input.hasActiveAgents) return "implementing";
  if (input.current === "implementing" && input.taskTotal > 0 && input.taskDone === input.taskTotal) {
    return "verifying";
  }
  return null;
}
