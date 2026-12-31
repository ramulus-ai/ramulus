export type JsonValidation =
  { valid: true; value: unknown; source: string } | { valid: false; error: string; line?: number };

export function validateJson(text: string): JsonValidation {
  const bom = text.charCodeAt(0) === 0xfeff;
  const input = bom ? text.slice(1) : text;
  try {
    return { valid: true, value: JSON.parse(input), source: text };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const lineColumn = /\bline (\d+) column\b/i.exec(message);
    if (lineColumn) return { valid: false, error: message, line: Number(lineColumn[1]) };
    const position = /\bposition\s+(\d+)/i.exec(message);
    if (!position) return { valid: false, error: message };
    const end = Math.min(Number(position[1]), input.length);
    let line = 1;
    for (let i = 0; i < end; i++) if (input.charCodeAt(i) === 10) line++;
    return { valid: false, error: message, line };
  }
}

export function formatParsedJson(parsed: JsonValidation, minify = false): string | null {
  if (!parsed.valid) return null;
  // The validated object has already lost duplicate keys, numeric precision and
  // original escape sequences. Only rewrite whitespace between source tokens.
  const newline = parsed.source.match(/\r\n?|\n/)?.[0] ?? "\n";
  let output = parsed.source.startsWith("\ufeff") ? "\ufeff" : "";
  let previous = "";
  let depth = 0;
  for (const [token] of parsed.source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    if (!minify) {
      const close = token === "}" || token === "]";
      const afterOpen = previous === "{" || previous === "[";
      if (close) depth--;
      if (previous === ":") output += " ";
      else if (previous === "," || close !== afterOpen) {
        // Bound indentation growth for deeply nested input.
        output += newline + "  ".repeat(Math.min(depth, 64));
      }
      if (token === "{" || token === "[") depth++;
    }
    output += token;
    previous = token;
  }
  return output + newline;
}
