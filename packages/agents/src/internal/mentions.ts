// Shared TurnInput mention formatting and multimodal attachment encoding across adapters.
import { readFile } from "node:fs/promises";
import type { ResolvedAttachment, TurnInput } from "@ramulus/core";

function quotePath(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/**
 * Ensures structured file mentions (and non-image file attachments) are surfaced in the prompt text
 * when not already referenced verbatim in `input.text`.
 */
export function formatPromptText(input: TurnInput, options: { includeImagePaths?: boolean } = {}): string {
  const missingRefs: string[] = [];
  for (const mention of input.mentions) {
    if (mention.kind !== "file" || !mention.ref) continue;
    const token = quotePath(mention.ref);
    if (!input.text.includes(mention.ref) && !input.text.includes(token)) {
      missingRefs.push(token);
    }
  }
  for (const att of input.attachments ?? []) {
    if (!att.filePath) continue;
    const isImg = att.kind === "image" || att.kind === "browser_capture";
    if (att.kind === "file" || (isImg && options.includeImagePaths)) {
      const token = quotePath(att.filePath);
      if (!input.text.includes(att.filePath) && !input.text.includes(token)) {
        missingRefs.push(token);
      }
    }
  }
  if (!missingRefs.length) return input.text;
  return `${missingRefs.join(" ")}\n\n${input.text}`;
}

export function imageAttachmentsOf(input: TurnInput): ResolvedAttachment[] {
  return (input.attachments ?? []).filter((a) => a.kind === "image" || a.kind === "browser_capture");
}

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

export async function readImageBase64(attachment: ResolvedAttachment): Promise<{ data: string; mimeType: string }> {
  if (!attachment.filePath) throw new Error(`Image attachment is missing a local path: ${attachment.name}`);
  const buf = await readFile(attachment.filePath);
  if (buf.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`Image attachment is too large: ${attachment.name}`);
  }
  return { data: buf.toString("base64"), mimeType: attachment.mime };
}
