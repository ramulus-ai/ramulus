// Minimal, deterministic YAML frontmatter and structured YAML subset parser/serializer
// for portable Skill, Profile, and Suite packages (zero external parser dependency).

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

function parseScalar(raw: string): YamlValue {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitInlineList(inner).map(parseScalar);
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed) as YamlValue;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function isEscaped(src: string, idx: number): boolean {
  let backslashes = 0;
  for (let j = idx - 1; j >= 0 && src[j] === "\\"; j--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function splitInlineList(inner: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote && (quote === "'" || !isEscaped(inner, i))) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

interface Line {
  indent: number;
  text: string;
}

function stripComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote) {
      if (ch === quote && (quote === "'" || !isEscaped(line, i))) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function tokenizeLines(src: string): Line[] {
  const out: Line[] = [];
  for (const raw of src.replace(/\r\n/g, "\n").split("\n")) {
    const cleaned = stripComment(raw).trimEnd();
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    out.push({ indent, text: cleaned.trimStart() });
  }
  return out;
}

function parseBlock(lines: readonly Line[], start: number, minIndent: number): { value: YamlValue; next: number } {
  const first = lines[start];
  if (!first || first.indent < minIndent) return { value: null, next: start };
  if (first.text.startsWith("- ") || first.text === "-") {
    return parseSeq(lines, start, first.indent);
  }
  return parseMap(lines, start, first.indent);
}

function parseSeq(lines: readonly Line[], start: number, indent: number): { value: YamlValue[]; next: number } {
  const items: YamlValue[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line || line.indent < indent) break;
    if (line.indent > indent) break;
    if (!(line.text === "-" || line.text.startsWith("- "))) break;
    const rest = line.text.slice(1).trim();
    if (!rest) {
      const child = parseBlock(lines, i + 1, indent + 1);
      items.push(child.value);
      i = child.next;
      continue;
    }
    const kv = splitKeyValue(rest);
    if (kv) {
      const obj: Record<string, YamlValue> = {};
      if (kv.value === "") {
        const child = parseBlock(lines, i + 1, indent + 2);
        obj[kv.key] = child.value;
        i = child.next;
      } else {
        obj[kv.key] = parseScalar(kv.value);
        i += 1;
      }
      if (i < lines.length && (lines[i]?.indent ?? 0) > indent) {
        const more = parseMap(lines, i, lines[i]?.indent ?? indent + 2);
        Object.assign(obj, more.value);
        i = more.next;
      }
      items.push(obj);
      continue;
    }
    items.push(parseScalar(rest));
    i += 1;
  }
  return { value: items, next: i };
}

function splitKeyValue(text: string): { key: string; value: string } | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote && (quote === "'" || !isEscaped(text, i))) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1] ?? ""))) {
      const key = text
        .slice(0, i)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (!key) return null;
      return { key, value: text.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseMap(
  lines: readonly Line[],
  start: number,
  indent: number,
): { value: Record<string, YamlValue>; next: number } {
  const map: Record<string, YamlValue> = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line || line.indent < indent) break;
    if (line.indent > indent) break;
    if (line.text.startsWith("- ") || line.text === "-") break;
    const kv = splitKeyValue(line.text);
    if (!kv) {
      i += 1;
      continue;
    }
    if (kv.value === "") {
      const nextLine = lines[i + 1];
      if (nextLine && nextLine.indent > indent) {
        const child = parseBlock(lines, i + 1, nextLine.indent);
        map[kv.key] = child.value;
        i = child.next;
      } else {
        map[kv.key] = null;
        i += 1;
      }
    } else if (/^[>|][+-]?$/.test(kv.value)) {
      const folded = kv.value.startsWith(">");
      const parts: string[] = [];
      let j = i + 1;
      while (j < lines.length && (lines[j]?.indent ?? 0) > indent) {
        parts.push(lines[j]?.text ?? "");
        j += 1;
      }
      map[kv.key] = parts.join(folded ? " " : "\n").trim();
      i = j;
    } else {
      map[kv.key] = parseScalar(kv.value);
      i += 1;
    }
  }
  return { value: map, next: i };
}

export function parseYaml(src: string): Record<string, YamlValue> {
  const lines = tokenizeLines(src);
  if (!lines.length) return {};
  const result = parseMap(lines, 0, lines[0]?.indent ?? 0).value;
  return result;
}

export function parseFrontmatter(markdown: string): {
  data: Record<string, YamlValue>;
  body: string;
} {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { data: {}, body: normalized.trim() };
  }
  const end = normalized.indexOf("\n---\n", 4);
  const endEof = end < 0 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  const split = end >= 0 ? end : endEof;
  if (split < 0) return { data: {}, body: normalized.trim() };
  const yamlText = normalized.slice(4, split);
  const body = (end >= 0 ? normalized.slice(split + 5) : "").trim();
  return { data: parseYaml(yamlText), body };
}

export function renderFrontmatter(fields: Record<string, YamlValue>, body: string): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (!value.length) lines.push(`${key}: []`);
      else lines.push(`${key}: [${value.map((v) => JSON.stringify(v)).join(", ")}]`);
    } else if (typeof value === "string") {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    } else if (value !== null && typeof value === "object") {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    } else {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  lines.push("---", "", body.trim(), "");
  return lines.join("\n");
}
