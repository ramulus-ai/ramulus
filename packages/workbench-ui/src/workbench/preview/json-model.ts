import { cachedJsonKeys } from "./json-keys.ts";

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

// Bound the expanded text, since even a small draft can encode hundreds of
// millions of spaces. A clipboard fallback must still contain the whole node.
const COPY_PRETTY_CHARS = 256 * 1024;
const EDITOR_PRETTY_CHARS = 4 * 1024 * 1024;

function* childKeys(value: object) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield i;
    return;
  }
  const keys = cachedJsonKeys(value);
  if (keys) {
    for (let i = 0; i < keys.length; i++) {
      const key = keys.at(i);
      if (key === undefined) throw new Error("Missing JSON key");
      yield key;
    }
    return;
  }
  for (const key in value) if (Object.hasOwn(value, key)) yield key;
}

// Only for JSON.parse results. Walk one child at a time, including when a
// container is deeper than the engine's JSON.stringify call stack.
export function jsonNodeText(root: unknown, limit: number, pretty = true) {
  const stack: { value: object; keys: ReturnType<typeof childKeys>; first: boolean }[] = [];
  const parents = new Set<object>();
  let text = "";
  const newline = () => (pretty ? `\n${"  ".repeat(stack.length)}` : "");
  // One extra code unit keeps a surrogate pair at the boundary intact while
  // escaping. No individual key or string can force an unbounded allocation.
  const quote = (s: string) => JSON.stringify(s.slice(0, limit - text.length + 1));
  function append(value: unknown) {
    if (value !== null && typeof value === "object") {
      if (parents.has(value)) throw new TypeError("Circular JSON value");
      parents.add(value);
      text += Array.isArray(value) ? "[" : "{";
      stack.push({ value, keys: childKeys(value), first: true });
    } else {
      text += typeof value === "string" ? quote(value) : JSON.stringify(value);
    }
  }
  append(root);
  while (stack.length && text.length < limit) {
    const frame = stack.at(-1);
    if (!frame) break;
    const next = frame.keys.next();
    if (next.done) {
      stack.pop();
      parents.delete(frame.value);
      if (!frame.first) text += newline();
      text += Array.isArray(frame.value) ? "]" : "}";
      continue;
    }
    if (!frame.first) text += ",";
    frame.first = false;
    text += newline();
    if (text.length >= limit) break;
    const key = next.value;
    if (typeof key === "string") text += quote(key) + (pretty ? ": " : ":");
    if (text.length >= limit) break;
    append((frame.value as Record<string, unknown>)[key]);
  }
  if (!stack.length && text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""), truncated: true };
}

function compactJson(value: unknown) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return jsonNodeText(value, Infinity, false).text;
  }
}

export function jsonNodeClipboardText(value: unknown): string {
  if (typeof value === "string") return value;
  const result = jsonNodeText(value, COPY_PRETTY_CHARS);
  return result.truncated ? compactJson(value) : result.text;
}

export function formatParsedJson(parsed: JsonValidation, minify = false): string | null {
  if (!parsed.valid) return null;
  try {
    if (minify) return `${compactJson(parsed.value)}\n`;
    const result = jsonNodeText(parsed.value, EDITOR_PRETTY_CHARS);
    return result.truncated ? null : `${result.text}\n`;
  } catch {
    return null;
  }
}
