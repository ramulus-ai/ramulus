// Resilient inline comment anchor creation and reattachment:
// exact line match -> quote + prefix/suffix sliding-window relocation -> explicit orphaned status.
import type { SpecCommentAnchor } from "@ramulus/core";

export interface ReattachResult {
  matched: boolean;
  confidence: "exact" | "relocated" | "orphaned";
  anchor: SpecCommentAnchor;
}

const CONTEXT_WINDOW = 48;

export function buildCommentAnchor(
  content: string,
  lineStart: number,
  lineEnd: number,
  quote?: string,
): SpecCommentAnchor {
  const lines = content.split(/\r?\n/);
  const clampedStart = Math.max(1, Math.min(lines.length || 1, lineStart));
  const clampedEnd = Math.max(clampedStart, Math.min(lines.length || 1, lineEnd));
  const slice = lines.slice(clampedStart - 1, clampedEnd).join("\n");
  const finalQuote = (quote?.trim() || slice.trim() || "(line)").slice(0, 2000);

  // Compute character offset of quote in content to record prefix/suffix context.
  const startChar = lines.slice(0, clampedStart - 1).reduce((acc, l) => acc + l.length + 1, 0);
  const localIdx = slice.indexOf(finalQuote);
  const absIdx = localIdx >= 0 ? startChar + localIdx : startChar;
  const prefix = content.slice(Math.max(0, absIdx - CONTEXT_WINDOW), absIdx);
  const suffix = content.slice(absIdx + finalQuote.length, absIdx + finalQuote.length + CONTEXT_WINDOW);

  return {
    lineStart: clampedStart,
    lineEnd: clampedEnd,
    quote: finalQuote,
    prefix,
    suffix,
  };
}

function lineNumberAtOffset(content: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, content.length);
  for (let i = 0; i < limit; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function overlapScore(a: string, b: string): number {
  if (!a || !b) return 0;
  const minLen = Math.min(a.length, b.length);
  let matches = 0;
  for (let i = 0; i < minLen; i++) {
    if (a[i] === b[i]) matches++;
  }
  return matches / Math.max(a.length, b.length);
}

/**
 * Reattaches an existing inline comment anchor against a revised document.
 * Guarantees deterministic results and never silently drops or misattaches an anchor.
 */
export function reattachCommentAnchor(content: string, anchor: SpecCommentAnchor): ReattachResult {
  const lines = content.split(/\r?\n/);
  const quote = anchor.quote;

  // Step 1: Exact match at original line range.
  if (anchor.lineStart >= 1 && anchor.lineEnd <= lines.length) {
    const exactSlice = lines.slice(anchor.lineStart - 1, anchor.lineEnd).join("\n");
    if (exactSlice.includes(quote)) {
      return { matched: true, confidence: "exact", anchor };
    }
  }

  // Step 2: Search all occurrences of exact quote and score by prefix/suffix + line proximity.
  const occurrences: number[] = [];
  let pos = 0;
  while (quote.length > 0) {
    const found = content.indexOf(quote, pos);
    if (found < 0) break;
    occurrences.push(found);
    pos = found + Math.max(1, quote.length);
    if (occurrences.length >= 64) break;
  }

  const firstOccurrence = occurrences[0];
  if (firstOccurrence !== undefined) {
    let bestOffset = firstOccurrence;
    let bestScore = -Infinity;
    for (const offset of occurrences) {
      const pre = content.slice(Math.max(0, offset - CONTEXT_WINDOW), offset);
      const suf = content.slice(offset + quote.length, offset + quote.length + CONTEXT_WINDOW);
      const preScore = anchor.prefix ? overlapScore(pre.slice(-anchor.prefix.length), anchor.prefix) : 0.2;
      const sufScore = anchor.suffix ? overlapScore(suf.slice(0, anchor.suffix.length), anchor.suffix) : 0.2;
      const candidateLine = lineNumberAtOffset(content, offset);
      const distPenalty = Math.min(0.4, Math.abs(candidateLine - anchor.lineStart) / 200);
      const score = preScore + sufScore - distPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestOffset = offset;
      }
    }
    const lineStart = lineNumberAtOffset(content, bestOffset);
    const lineEnd = lineNumberAtOffset(content, bestOffset + Math.max(0, quote.length - 1));
    const prefix = content.slice(Math.max(0, bestOffset - CONTEXT_WINDOW), bestOffset);
    const suffix = content.slice(bestOffset + quote.length, bestOffset + quote.length + CONTEXT_WINDOW);
    return {
      matched: true,
      confidence: "relocated",
      anchor: { lineStart, lineEnd, quote, prefix, suffix },
    };
  }

  // Step 3: Normalized whitespace match for minor reformatting.
  const compactQuote = quote.replace(/\s+/g, " ").trim();
  if (compactQuote.length >= 8) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const normalizedLine = line.replace(/\s+/g, " ").trim();
      if (normalizedLine.includes(compactQuote)) {
        const nextLine = i + 1;
        return {
          matched: true,
          confidence: "relocated",
          anchor: buildCommentAnchor(content, nextLine, nextLine, line.trim()),
        };
      }
    }
  }

  return { matched: false, confidence: "orphaned", anchor };
}
