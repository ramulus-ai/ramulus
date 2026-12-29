import type { ToolOutputChunk } from "@ramulus/core";

/** Both the inline reader and the hover preview resume at a byte offset. */
export function toolOutputPage(chunk: ToolOutputChunk) {
  let { text, nextOffset } = chunk;
  if (nextOffset === undefined) {
    // Older Hosts decode fixed byte slices independently. Re-read a trailing
    // replacement character with the next page, even when it was literal.
    if (chunk.hasMore && text.length > 1 && text.endsWith("\uFFFD")) text = text.slice(0, -1);
    nextOffset = chunk.offset + new TextEncoder().encode(text).byteLength;
  }
  return { text, offset: nextOffset, hasMore: chunk.hasMore && nextOffset > chunk.offset };
}
