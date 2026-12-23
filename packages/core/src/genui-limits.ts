// Shared byte budget for authored sources and compiled GenUI surfaces.
export const MAX_GENUI_HTML_BYTES = 512 * 1024;

export function isGenuiHtmlWithinLimit(html: string): boolean {
  return html.length <= MAX_GENUI_HTML_BYTES && new TextEncoder().encode(html).byteLength <= MAX_GENUI_HTML_BYTES;
}
