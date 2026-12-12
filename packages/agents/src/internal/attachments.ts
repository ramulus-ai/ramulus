// Multimodal attachment helpers shared by external Agent adapters.
import { readFile, stat } from "node:fs/promises";
import type { ResolvedAttachment } from "@ramulus/core";

const MAX_INLINE_IMAGE_BYTES = 24 * 1024 * 1024;
export const MAX_EXTERNAL_ATTACHMENT_EXCERPT_CHARS = 8_000;

export function isImageAttachment(att: ResolvedAttachment): boolean {
  return (att.kind === "image" || att.kind === "browser_capture") && att.mime.toLowerCase().startsWith("image/");
}

export async function readImageBase64(att: ResolvedAttachment): Promise<{ data: string; mimeType: string } | null> {
  if (!isImageAttachment(att) || !att.filePath) return null;
  try {
    const info = await stat(att.filePath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_INLINE_IMAGE_BYTES) return null;
    const buf = await readFile(att.filePath);
    return { data: buf.toString("base64"), mimeType: att.mime };
  } catch {
    return null;
  }
}

export function formatAttachmentContext(att: ResolvedAttachment): string {
  const headerParts: string[] = [att.name];
  if (att.sourcePath) {
    const lines =
      att.lineStart != null
        ? att.lineEnd != null && att.lineEnd !== att.lineStart
          ? `:${att.lineStart}-${att.lineEnd}`
          : `:${att.lineStart}`
        : "";
    headerParts.push(`${att.sourcePath}${lines}`);
  }
  if (att.url) headerParts.push(att.url);
  if (att.selector) headerParts.push(`selector: ${att.selector}`);
  const header = headerParts.join(" · ");

  if (att.inlineText) {
    const lang = att.language ?? "";
    return `[Attachment: ${header}]\n\`\`\`${lang}\n${att.inlineText}\n\`\`\``;
  }
  if (!isImageAttachment(att) && att.extractedText) {
    const pathPart = att.filePath ? ` (${att.filePath})` : "";
    const summaryPart = att.extractedSummary ? ` — ${att.extractedSummary}` : "";
    const raw = att.extractedText.trim();
    if (raw.length > 0) {
      const trimmed = raw.length > MAX_EXTERNAL_ATTACHMENT_EXCERPT_CHARS;
      const excerpt = trimmed ? raw.slice(0, MAX_EXTERNAL_ATTACHMENT_EXCERPT_CHARS) : raw;
      const truncationNote =
        trimmed || att.truncated
          ? `\n\n[Excerpt truncated to ${excerpt.length} chars; inspect ${att.filePath ?? att.name} for full contents]`
          : "";
      return `[Attached file: ${header}${pathPart}${summaryPart}]\n${excerpt}${truncationNote}`;
    }
  }
  if (att.filePath && !isImageAttachment(att)) {
    const summaryPart = att.extractedSummary ? ` — ${att.extractedSummary}` : "";
    return `[Attached file: ${header} (${att.filePath})${summaryPart}]`;
  }
  if (isImageAttachment(att) && (att.url || att.selector)) {
    return `[Captured image context: ${header}]`;
  }
  return "";
}

/**
 * Combine user prompt text with structured text representation of non-image attachments
 * (snippets, file references, browser capture metadata).
 */
export function composeTurnText(text: string, attachments?: readonly ResolvedAttachment[]): string {
  if (!attachments || attachments.length === 0) return text;
  const blocks = attachments.map(formatAttachmentContext).filter(Boolean);
  if (blocks.length === 0) return text;
  const trimmed = text.trim();
  return trimmed ? `${trimmed}\n\n${blocks.join("\n\n")}` : blocks.join("\n\n");
}
