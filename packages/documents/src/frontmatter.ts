// Tolerant YAML frontmatter parsing and lossless targeted updates.
// Preserves untouched keys, comments, and body line endings.

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  rawBlock: string;
  data: Record<string, unknown>;
  entries: Array<{ key: string; value: string }>;
  body: string;
  bodyStartLine: number;
  eol: "\n" | "\r\n";
}

function unquote(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    if (s.startsWith('"')) {
      return inner.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return inner.replace(/''/g, "'");
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => unquote(part));
  }
  return unquote(s);
}

function formatScalar(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const str = String(val);
  if (
    str === "" ||
    /[:#[\]{}&*!|>'"%@`,?]/.test(str) ||
    /^\s|\s$/.test(str) ||
    str === "true" ||
    str === "false" ||
    str === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(str)
  ) {
    return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  }
  return str;
}

function formatYamlEntry(key: string, val: unknown, eol: string): string {
  if (Array.isArray(val)) {
    if (val.length === 0) return `${key}: []`;
    return [`${key}:`, ...val.map((item) => `  - ${formatScalar(item)}`)].join(eol);
  }
  if (val !== null && typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length === 0) return `${key}: {}`;
    return [`${key}:`, ...entries.map(([k, v]) => `  ${k}: ${formatScalar(v)}`)].join(eol);
  }
  return `${key}: ${formatScalar(val)}`;
}

export function parseFrontmatter(src: string): ParsedFrontmatter {
  const eol: "\n" | "\r\n" = src.includes("\r\n") ? "\r\n" : "\n";
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
  if (!match) {
    return {
      hasFrontmatter: false,
      rawBlock: "",
      data: {},
      entries: [],
      body: src,
      bodyStartLine: 1,
      eol,
    };
  }

  const rawBlock = match[1] ?? "";
  const lines = rawBlock.split(/\r?\n/);
  const data: Record<string, unknown> = {};
  const entries: Array<{ key: string; value: string }> = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const keyMatch = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
    if (!keyMatch) {
      i++;
      continue;
    }
    const key = keyMatch[1] ?? "";
    const rest = (keyMatch[2] ?? "").trim();

    if (rest.length > 0) {
      const parsed = parseScalar(rest);
      data[key] = parsed;
      entries.push({ key, value: Array.isArray(parsed) ? parsed.join(", ") : String(parsed ?? "") });
      i++;
      continue;
    }

    // Indented list or object block.
    const children: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j] ?? "";
      if (next.trim() === "" || next.trim().startsWith("#")) {
        j++;
        continue;
      }
      if (/^[ \t]+/.test(next)) {
        children.push(next.trim());
        j++;
      } else {
        break;
      }
    }
    if (children.length > 0 && children.every((c) => c.startsWith("- "))) {
      const arr = children.map((c) => unquote(c.slice(2)));
      data[key] = arr;
      entries.push({ key, value: arr.join(", ") });
    } else if (children.length > 0) {
      const obj: Record<string, unknown> = {};
      for (const child of children) {
        const cm = /^([A-Za-z0-9_.-]+):(.*)$/.exec(child);
        if (cm?.[1]) obj[cm[1]] = parseScalar(cm[2] ?? "");
      }
      data[key] = obj;
      entries.push({
        key,
        value: Object.entries(obj)
          .map(([k, v]) => `${k}=${String(v ?? "")}`)
          .join(", "),
      });
    } else {
      data[key] = "";
    }
    i = j;
  }

  const prefixLines = match[0].split(/\r?\n/).length - 1;
  return {
    hasFrontmatter: true,
    rawBlock,
    data,
    entries,
    body: src.slice(match[0].length),
    bodyStartLine: prefixLines + 1,
    eol,
  };
}

/**
 * Updates or inserts specific frontmatter keys while preserving untouched lines,
 * comments, ordering, and original body formatting.
 */
export function updateFrontmatter(src: string, patch: Record<string, unknown>): string {
  const parsed = parseFrontmatter(src);
  const eol = parsed.eol;
  const patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) return src;

  if (!parsed.hasFrontmatter) {
    const block = patchKeys
      .filter((k) => patch[k] !== undefined)
      .map((k) => formatYamlEntry(k, patch[k], eol))
      .join(eol);
    if (!block) return src;
    return `---${eol}${block}${eol}---${eol}${parsed.body}`;
  }

  const lines = parsed.rawBlock.split(/\r?\n/);
  const outLines: string[] = [];
  const handled = new Set<string>();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const keyMatch = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
    if (!keyMatch) {
      outLines.push(line);
      i++;
      continue;
    }
    const key = keyMatch[1] ?? "";
    const rest = (keyMatch[2] ?? "").trim();

    // Find end of this key's indented children (if any).
    let end = i + 1;
    if (rest.length === 0) {
      while (end < lines.length) {
        const next = lines[end] ?? "";
        if (/^[ \t]+/.test(next)) {
          end++;
        } else {
          break;
        }
      }
    }

    if (Object.hasOwn(patch, key)) {
      handled.add(key);
      const nextVal = patch[key];
      if (nextVal !== undefined) {
        outLines.push(formatYamlEntry(key, nextVal, eol));
      }
    } else {
      for (let k = i; k < end; k++) {
        outLines.push(lines[k] ?? "");
      }
    }
    i = end;
  }

  for (const key of patchKeys) {
    if (!handled.has(key) && patch[key] !== undefined) {
      outLines.push(formatYamlEntry(key, patch[key], eol));
    }
  }

  const nextBlock = outLines.join(eol);
  return `---${eol}${nextBlock}${eol}---${eol}${parsed.body}`;
}

export function stringArrayFromFrontmatter(data: Record<string, unknown>, key: string): string[] {
  const val = data[key];
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === "string" && val.trim()) return [val.trim()];
  return [];
}

export function stringFromFrontmatter(data: Record<string, unknown>, key: string): string | null {
  const val = data[key];
  if (typeof val === "string" && val.trim()) return val.trim();
  return null;
}
