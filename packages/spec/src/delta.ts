// Structured Delta Spec parsing and deterministic merge into main Specs with unified diff preview.
import type { UnifiedDiffFile } from "@ramulus/core";
import { buildUnifiedDiff } from "@ramulus/documents";

export interface DeltaBlock {
  op: "ADDED" | "MODIFIED" | "REMOVED";
  heading: string;
  body: string;
}

export function parseDeltaSpec(deltaMarkdown: string): DeltaBlock[] {
  const lines = deltaMarkdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: DeltaBlock[] = [];

  let currentOp: DeltaBlock["op"] | null = null;
  let currentHeading: string | null = null;
  let buf: string[] = [];

  const flush = () => {
    if (currentOp && currentHeading) {
      blocks.push({
        op: currentOp,
        heading: currentHeading,
        body: buf.join("\n").trim(),
      });
    }
    currentHeading = null;
    buf = [];
  };

  for (const line of lines) {
    const opMatch = /^##\s+(ADDED|MODIFIED|REMOVED)\b/i.exec(line.trim());
    if (opMatch?.[1]) {
      flush();
      currentOp = opMatch[1].toUpperCase() as DeltaBlock["op"];
      continue;
    }
    const h3Match = /^###\s+(.+?)\s*$/.exec(line.trim());
    if (currentOp && h3Match?.[1]) {
      flush();
      currentHeading = h3Match[1].trim();
      continue;
    }
    if (currentHeading) {
      buf.push(line);
    }
  }
  flush();
  return blocks;
}

interface MainSection {
  heading: string;
  body: string;
}

function splitMainSpec(mainMarkdown: string): { header: string; sections: MainSection[] } {
  const lines = mainMarkdown.replace(/\r\n/g, "\n").split("\n");
  const headerLines: string[] = [];
  const sections: MainSection[] = [];
  let cur: MainSection | null = null;
  let buf: string[] = [];

  for (const line of lines) {
    const m = /^###\s+(.+?)\s*$/.exec(line.trim());
    if (m?.[1]) {
      if (cur) {
        cur.body = buf.join("\n").trim();
        sections.push(cur);
      }
      cur = { heading: m[1].trim(), body: "" };
      buf = [];
      continue;
    }
    if (!cur) headerLines.push(line);
    else buf.push(line);
  }
  if (cur) {
    cur.body = buf.join("\n").trim();
    sections.push(cur);
  }
  return { header: headerLines.join("\n").trim(), sections };
}

export interface DeltaMergeResult {
  mergedMarkdown: string;
  diff: UnifiedDiffFile;
  warnings: string[];
}

/**
 * Deterministically merges a Delta Spec into a main domain Spec (creating a clean main Spec if absent).
 * Applying the same delta twice is idempotent for ADDED/MODIFIED/REMOVED headings.
 */
export function mergeDeltaIntoMainSpec(input: {
  targetMainPath: string;
  domainName: string;
  mainMarkdown: string | null;
  deltaMarkdown: string;
}): DeltaMergeResult {
  const warnings: string[] = [];
  const blocks = parseDeltaSpec(input.deltaMarkdown);
  const base = input.mainMarkdown ?? `# ${input.domainName}\n\n## Requirements\n`;

  if (blocks.length === 0) {
    // Fallback: treat entire delta as standalone replacement if no ADDED/MODIFIED/REMOVED headers used.
    const merged = input.mainMarkdown
      ? `${input.mainMarkdown.trimEnd()}\n\n${input.deltaMarkdown.trim()}\n`
      : `${input.deltaMarkdown.trim()}\n`;
    return {
      mergedMarkdown: merged,
      diff: buildUnifiedDiff(input.targetMainPath, input.mainMarkdown, merged),
      warnings: ["Delta file has no ADDED/MODIFIED/REMOVED sections; appended verbatim."],
    };
  }

  const parsed = splitMainSpec(base);
  const sections = [...parsed.sections];

  for (const block of blocks) {
    const idx = sections.findIndex((s) => s.heading.toLowerCase() === block.heading.toLowerCase());
    if (block.op === "ADDED") {
      if (idx >= 0) {
        sections[idx] = { heading: block.heading, body: block.body };
      } else {
        sections.push({ heading: block.heading, body: block.body });
      }
    } else if (block.op === "MODIFIED") {
      if (idx >= 0) {
        sections[idx] = { heading: block.heading, body: block.body };
      } else {
        warnings.push(`MODIFIED heading "${block.heading}" did not exist in ${input.targetMainPath}; added it.`);
        sections.push({ heading: block.heading, body: block.body });
      }
    } else if (block.op === "REMOVED") {
      if (idx >= 0) {
        sections.splice(idx, 1);
      } else {
        warnings.push(`REMOVED heading "${block.heading}" was already absent in ${input.targetMainPath}.`);
      }
    }
  }

  const header = parsed.header || `# ${input.domainName}\n\n## Requirements`;
  const renderedSections = sections
    .map((s) => (s.body ? `### ${s.heading}\n\n${s.body}` : `### ${s.heading}`))
    .join("\n\n");
  const mergedMarkdown = renderedSections ? `${header}\n\n${renderedSections}\n` : `${header}\n`;
  const diff = buildUnifiedDiff(input.targetMainPath, input.mainMarkdown, mergedMarkdown);
  return { mergedMarkdown, diff, warnings };
}
