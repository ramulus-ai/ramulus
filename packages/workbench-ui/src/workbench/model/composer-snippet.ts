// Pure zero-dependency snippet & code-fence helpers shared by Composer, SnippetPopover, and selection handoff
// (kept separate from ProseMirror-coupled `composer-markdown.ts` so initial boot never pulls `@tiptap/pm/*`).
import type { DraftMaterial } from "../../state/draft-store.ts";

export interface LongPasteClassification {
  shouldCollapse: boolean;
  kind: "code" | "log" | "markdown" | "text";
  lang: string | null;
  lineCount: number;
  charCount: number;
}

function maxBacktickRun(text: string): number {
  let max = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return max;
}

export function safeCodeFence(content: string, lang?: string | null): string {
  const fence = "`".repeat(Math.max(3, maxBacktickRun(content) + 1));
  const cleanLang = (lang ?? "").trim().replace(/[`\s]/g, "");
  return `${fence}${cleanLang}\n${content}\n${fence}`;
}

/**
 * Formats a snippet DraftMaterial cleanly for prompt submission:
 * - Never injects localized UI labels into the LLM prompt.
 * - Uses dynamically sized backtick fences when sending code so embedded ``` never breaks fencing.
 * - Preserves workspace `sourcePath:lineStart-lineEnd` headers for code excerpts.
 */
export function formatSnippetForPrompt(mat: Extract<DraftMaterial, { kind: "snippet" }>): string {
  const content = mat.content;
  if (mat.sourcePath) {
    const lineLoc =
      mat.lineStart != null
        ? `:${mat.lineStart}${mat.lineEnd != null && mat.lineEnd !== mat.lineStart ? `-${mat.lineEnd}` : ""}`
        : "";
    const branchPrefix = mat.sourceBranch ? `[${mat.sourceBranch}] ` : "";
    const pathToken = `\`${mat.sourcePath}${lineLoc}\``;
    const locSuffix = !lineLoc && mat.locationLabel ? ` (${mat.locationLabel})` : "";
    const header = `${branchPrefix}${pathToken}${locSuffix}`;
    if (mat.referenceOnly || !content.trim()) {
      return header;
    }
    const ext = mat.sourcePath.includes(".") ? (mat.sourcePath.split(".").pop() ?? "") : "";
    return `${header}\n${safeCodeFence(content, mat.lang ?? ext)}`;
  }
  if (mat.pasteMode === "code") {
    return safeCodeFence(content, mat.lang);
  }
  // Plain text / Markdown pasted snippet: append raw content verbatim without fake UI titles or code fences.
  return content;
}
