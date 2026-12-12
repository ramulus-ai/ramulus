export type JsonValidation = { valid: true; value: unknown } | { valid: false; error: string; line?: number };

export function validateJson(text: string): JsonValidation {
  try {
    return { valid: true, value: JSON.parse(text) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const lineColumn = /\bline (\d+) column\b/i.exec(message);
    if (lineColumn) return { valid: false, error: message, line: Number(lineColumn[1]) };
    const position = /\bposition\s+(\d+)/i.exec(message);
    if (!position) return { valid: false, error: message };
    const end = Math.min(Number(position[1]), text.length);
    let line = 1;
    for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) line++;
    return { valid: false, error: message, line };
  }
}

export function formatParsedJson(parsed: JsonValidation, minify = false): string | null {
  if (!parsed.valid) return null;
  try {
    return `${JSON.stringify(parsed.value, null, minify ? undefined : 2)}\n`;
  } catch {
    return null;
  }
}
