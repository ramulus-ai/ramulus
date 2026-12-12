// Marker-block merge & extraction for shared Agent instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, etc.).
// Preserves user prose outside markers and respects existing CRLF/LF line endings.
import { createHash } from "node:crypto";

const RAMULUS_MARKER_BEGIN = "<!-- ramulus:begin · managed by Ramulus Library -->";
const RAMULUS_MARKER_END = "<!-- ramulus:end -->";

export function sha256Hex(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export interface MarkerExtract {
  hasBlock: boolean;
  blockBody: string | null;
  outsideText: string;
  eol: "\r\n" | "\n";
}

export function extractMarkerBlock(content: string): MarkerExtract {
  const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const normalized = content.replaceAll("\r\n", "\n");
  const startIdx = normalized.indexOf(RAMULUS_MARKER_BEGIN);
  if (startIdx < 0) {
    return { hasBlock: false, blockBody: null, outsideText: normalized, eol };
  }
  const endIdx = normalized.indexOf(RAMULUS_MARKER_END, startIdx + RAMULUS_MARKER_BEGIN.length);
  if (endIdx < 0) {
    return { hasBlock: false, blockBody: null, outsideText: normalized, eol };
  }
  const innerStart = startIdx + RAMULUS_MARKER_BEGIN.length;
  const blockBody = normalized.slice(innerStart, endIdx).replace(/^\n+/, "").replace(/\n+$/, "");
  const before = normalized.slice(0, startIdx).replace(/\n+$/, "");
  const after = normalized.slice(endIdx + RAMULUS_MARKER_END.length).replace(/^\n+/, "");
  const outsideText = [before, after].filter(Boolean).join("\n\n");
  return { hasBlock: true, blockBody, outsideText, eol };
}

export function mergeMarkerBlock(
  existingContent: string | null,
  body: string | null,
  options: { newFileHeader?: string } = {},
): { nextContent: string | null; blockHash: string | null } {
  const trimmedBody = body?.trim() ?? "";
  if (existingContent === null) {
    if (!trimmedBody) return { nextContent: null, blockHash: null };
    const header = options.newFileHeader ?? "";
    const block = `${RAMULUS_MARKER_BEGIN}\n${trimmedBody}\n${RAMULUS_MARKER_END}\n`;
    return { nextContent: `${header}${block}`, blockHash: sha256Hex(trimmedBody) };
  }

  const parsed = extractMarkerBlock(existingContent);
  const eol = parsed.eol;
  if (!trimmedBody) {
    if (!parsed.hasBlock) return { nextContent: existingContent, blockHash: null };
    const cleanOutside = parsed.outsideText.trim();
    if (!cleanOutside) return { nextContent: null, blockHash: null };
    return { nextContent: `${cleanOutside.replaceAll("\n", eol)}${eol}`, blockHash: null };
  }

  const block = `${RAMULUS_MARKER_BEGIN}\n${trimmedBody}\n${RAMULUS_MARKER_END}`;
  const outside = parsed.outsideText.trim();
  const merged = outside ? `${outside}\n\n${block}\n` : `${block}\n`;
  return {
    nextContent: merged.replaceAll("\n", eol),
    blockHash: sha256Hex(trimmedBody),
  };
}
