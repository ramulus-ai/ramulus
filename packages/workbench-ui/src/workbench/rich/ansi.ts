// Pure, lightweight ANSI SGR parser for tool call terminal outputs.
// Converts standard/bright ANSI color & style codes into semantic CSS class spans and strips non-SGR escapes.

export interface AnsiSegment {
  text: string;
  cls: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI escape parser
const CSI_RE = /\x1b\[([0-9;:?]*)([A-Za-z])/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip OSC sequences (e.g. hyperlinks / titles)
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip DCS and charset-select non-CSI escapes
const OTHER_ESC_RE = /\x1bP[\s\S]*?\x1b\\|\x1b[()#][A-Za-z0-9]/g;

const FG_MAP: Record<number, string> = {
  30: "ansi-fg-black",
  31: "ansi-fg-red",
  32: "ansi-fg-green",
  33: "ansi-fg-yellow",
  34: "ansi-fg-blue",
  35: "ansi-fg-magenta",
  36: "ansi-fg-cyan",
  37: "ansi-fg-white",
  90: "ansi-fg-bright-black",
  91: "ansi-fg-red",
  92: "ansi-fg-green",
  93: "ansi-fg-yellow",
  94: "ansi-fg-blue",
  95: "ansi-fg-magenta",
  96: "ansi-fg-cyan",
  97: "ansi-fg-white",
};

function normalizeCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      // Emulate terminal overwrite where trailing `\r` preserves the preceding non-empty frame.
      for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i];
        if (part && part.length > 0) return part;
      }
      return "";
    })
    .join("\n");
}

function map256ToClass(idx: number): string {
  if (idx >= 0 && idx <= 7) return FG_MAP[30 + idx] ?? "";
  if (idx >= 8 && idx <= 15) return FG_MAP[90 + (idx - 8)] ?? "";
  if (idx >= 232) return idx < 244 ? "ansi-fg-bright-black" : "ansi-fg-white";
  // 6x6x6 color cube (16..231): map dominant hue to nearest semantic ANSI class.
  const c = idx - 16;
  const r = Math.floor(c / 36);
  const g = Math.floor((c % 36) / 6);
  const b = c % 6;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min <= 1) return max <= 2 ? "ansi-fg-bright-black" : "ansi-fg-white";
  if (r >= g && r >= b) return g >= 3 ? "ansi-fg-yellow" : b >= 3 ? "ansi-fg-magenta" : "ansi-fg-red";
  if (g >= r && g >= b) return b >= 3 ? "ansi-fg-cyan" : "ansi-fg-green";
  return r >= 3 ? "ansi-fg-magenta" : g >= 3 ? "ansi-fg-cyan" : "ansi-fg-blue";
}

export function hasAnsiCodes(text: string): boolean {
  return text.includes("\x1b") || text.includes("\r");
}

export function stripAnsiCodes(input: string): string {
  return normalizeCarriageReturns(input.replace(OSC_RE, "").replace(OTHER_ESC_RE, "").replace(CSI_RE, ""));
}

export function parseAnsiSegments(input: string): AnsiSegment[] {
  const cleaned = normalizeCarriageReturns(input.replace(OSC_RE, "").replace(OTHER_ESC_RE, ""));
  const out: AnsiSegment[] = [];
  let fg = "";
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let strike = false;
  let last = 0;

  const currentClass = () => {
    const parts: string[] = [];
    if (fg) parts.push(fg);
    if (bold) parts.push("ansi-bold");
    if (dim) parts.push("ansi-dim");
    if (italic) parts.push("ansi-italic");
    if (underline) parts.push("ansi-underline");
    if (strike) parts.push("ansi-strike");
    return parts.join(" ");
  };

  const push = (text: string) => {
    if (!text) return;
    const cls = currentClass();
    const prev = out[out.length - 1];
    if (prev && prev.cls === cls) prev.text += text;
    else out.push({ text, cls });
  };

  for (const match of cleaned.matchAll(CSI_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) push(cleaned.slice(last, idx));
    last = idx + match[0].length;
    if (match[2] !== "m") continue;
    const rawParams = match[1] ?? "";
    const codes = rawParams === "" ? [0] : rawParams.split(/[;:]/).map((n) => Number.parseInt(n || "0", 10));
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i] ?? 0;
      if (c === 0) {
        fg = "";
        bold = false;
        dim = false;
        italic = false;
        underline = false;
        strike = false;
      } else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 3) italic = true;
      else if (c === 4) underline = true;
      else if (c === 9) strike = true;
      else if (c === 22) {
        bold = false;
        dim = false;
      } else if (c === 23) italic = false;
      else if (c === 24) underline = false;
      else if (c === 29) strike = false;
      else if (c === 39) fg = "";
      else if (c === 38) {
        const colorCode = codes[i + 2];
        if (codes[i + 1] === 5 && colorCode !== undefined) {
          fg = map256ToClass(colorCode);
          i += 2;
        } else if (codes[i + 1] === 2) {
          // Handle both 38;2;r;g;b and ITU 38:2::r:g:b
          const hasSpace = codes.length >= i + 6 && codes[i + 2] === 0 && rawParams.includes("::");
          const base = hasSpace ? i + 3 : i + 2;
          const r = Math.min(5, Math.round(((codes[base] ?? 0) / 255) * 5));
          const g = Math.min(5, Math.round(((codes[base + 1] ?? 0) / 255) * 5));
          const b = Math.min(5, Math.round(((codes[base + 2] ?? 0) / 255) * 5));
          fg = map256ToClass(16 + 36 * r + 6 * g + b);
          i = base + 2;
        }
      } else if (c === 48) {
        if (codes[i + 1] === 5) i += 2;
        else if (codes[i + 1] === 2) i += rawParams.includes("::") ? 5 : 4;
      } else {
        const mappedFg = FG_MAP[c];
        if (mappedFg) fg = mappedFg;
      }
    }
  }
  if (last < cleaned.length) push(cleaned.slice(last));
  return out;
}
