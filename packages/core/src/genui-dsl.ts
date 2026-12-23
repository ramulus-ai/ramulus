// Ramulus GenUI DSL (`genui:dsl`) — component-first authoring compiled to the existing `.rm-*` kit.
// Pure rules only: no Host, SQLite, transport, or UI dependencies.
// Models compose defaults-styled components in a strict JSX-like subset (no expressions, no raw HTML);
// interactive components bind to `window.ramulus.state` through one fixed runtime script.

import { isGenuiHtmlWithinLimit } from "./genui-limits.ts";

export const MAX_GENUI_DSL_DEPTH = 12;
export const MAX_GENUI_DSL_NODES = 2000;

export interface GenuiDslIssue {
  code: "unknown_component" | "unexpected_close" | "truncated" | "bad_attribute" | "limit";
  message: string;
}

export interface GenuiDslCompileResult {
  html: string;
  /** False while the source is still streaming (truncated tag or unclosed elements). */
  complete: boolean;
  issues: GenuiDslIssue[];
}

interface RawElement {
  tag: string;
  attrs: Record<string, string>;
  children: RawNode[];
}

type RawNode = RawElement | string;

const VOID_TAGS = new Set(["Slider", "Divider", "Progress", "Icon", "Image"]);
// Their body is literal text (code, patch, diagram source, TeX) kept verbatim until the closing tag.
const RAW_TEXT_TAGS = new Set(["Code", "Diff", "Mermaid", "Math"]);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Whitespace-only text between tags is dropped; real text collapses runs but keeps one edge space.
function normalizeText(raw: string): string {
  if (!raw.trim()) return "";
  const lead = /^\s/.test(raw) ? " " : "";
  const trail = /\s$/.test(raw) ? " " : "";
  return `${lead}${raw.replace(/\s+/g, " ").trim()}${trail}`;
}

type AttrParseResult =
  | { attrs: Record<string, string>; end: number; ok: true }
  | { attrs: Record<string, string>; end: number; ok: false; reason: "eof" | "bad" };

function parseAttrString(source: string, start: number): AttrParseResult {
  const attrs: Record<string, string> = {};
  let i = start;
  const len = source.length;
  while (i < len) {
    while (i < len && /\s/.test(source.charAt(i))) i++;
    if (i >= len) return { attrs, end: i, ok: false, reason: "eof" };
    if (source[i] === ">" || (source[i] === "/" && source[i + 1] === ">")) {
      return { attrs, end: i, ok: true };
    }
    const nameMatch = /^[A-Za-z][A-Za-z0-9-]*/.exec(source.slice(i, i + 64));
    const rawName = nameMatch?.[0];
    if (!rawName) return { attrs, end: i, ok: false, reason: "bad" };
    const name = rawName.toLowerCase();
    i += rawName.length;
    while (i < len && /\s/.test(source.charAt(i))) i++;
    if (source[i] !== "=") {
      attrs[name] = "true";
      continue;
    }
    i++;
    while (i < len && /\s/.test(source.charAt(i))) i++;
    const quote = source[i];
    if (quote !== '"' && quote !== "'")
      return { attrs, end: i, ok: false, reason: source[i] === undefined ? "eof" : "bad" };
    const close = source.indexOf(quote, i + 1);
    if (close === -1) return { attrs, end: len, ok: false, reason: "eof" };
    attrs[name] = decodeEntities(source.slice(i + 1, close));
    i = close + 1;
  }
  return { attrs, end: i, ok: false, reason: "eof" };
}

function parseDsl(source: string, issues: GenuiDslIssue[]): { roots: RawNode[]; complete: boolean } {
  const roots: RawNode[] = [];
  const stack: RawElement[] = [];
  let truncated = false;
  let nodeCount = 0;
  let i = 0;
  const len = source.length;
  const append = (node: RawNode) => {
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else roots.push(node);
  };
  while (i < len) {
    if (source[i] !== "<") {
      const next = source.indexOf("<", i);
      const end = next === -1 ? len : next;
      const text = normalizeText(decodeEntities(source.slice(i, end)));
      if (text) append(text);
      i = end;
      continue;
    }
    {
      const after = source[i + (source[i + 1] === "/" ? 2 : 1)];
      if (after !== undefined && !/[A-Za-z]/.test(after)) {
        // A '<' not starting a tag is literal text (e.g. "5 < 10").
        append("<");
        i++;
        continue;
      }
    }
    if (source.startsWith("</", i)) {
      const m = /^<\/([A-Za-z][A-Za-z0-9]*)\s*>/.exec(source.slice(i, i + 80));
      const tag = m?.[1];
      if (!tag) {
        truncated = true;
        break;
      }
      const idx = stack.map((el) => el.tag).lastIndexOf(tag);
      if (idx !== stack.length - 1 || idx === -1) {
        issues.push({ code: "unexpected_close", message: `Unexpected closing tag </${tag}>` });
      }
      if (idx >= 0) stack.length = idx;
      i += m[0].length;
      continue;
    }
    const openMatch = /^<([A-Za-z][A-Za-z0-9]*)/.exec(source.slice(i, i + 80));
    const tag = openMatch?.[1];
    if (!tag) {
      truncated = true;
      break;
    }
    const attrResult = parseAttrString(source, i + openMatch[0].length);
    if (!attrResult.ok) {
      if (attrResult.reason === "eof") {
        truncated = true;
        break;
      }
      issues.push({ code: "bad_attribute", message: `Malformed attributes on <${tag}>` });
      const nextTag = source.indexOf(">", attrResult.end);
      if (nextTag === -1) {
        truncated = true;
        break;
      }
      i = nextTag + 1;
      continue;
    }
    const selfClosing = source[attrResult.end] === "/";
    const tagEnd = attrResult.end + (selfClosing ? 2 : 1);
    if (nodeCount >= MAX_GENUI_DSL_NODES) {
      issues.push({ code: "limit", message: "Component limit exceeded" });
      truncated = true;
      break;
    }
    if (stack.length >= MAX_GENUI_DSL_DEPTH) {
      issues.push({ code: "limit", message: `Nesting too deep at <${tag}>` });
      truncated = true;
      break;
    }
    const el: RawElement = { tag, attrs: attrResult.attrs, children: [] };
    nodeCount++;
    append(el);
    i = tagEnd;
    if (selfClosing || VOID_TAGS.has(tag)) continue;
    if (RAW_TEXT_TAGS.has(tag)) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "g");
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(source);
      if (!closeMatch) {
        const rawRest = source.slice(i);
        if (rawRest) el.children.push(rawRest);
        truncated = true;
        break;
      }
      const rawBody = source.slice(i, closeMatch.index);
      if (rawBody) el.children.push(rawBody);
      i = closeMatch.index + closeMatch[0].length;
      continue;
    }
    stack.push(el);
  }
  const complete = !truncated && stack.length === 0;
  return { roots, complete };
}

function textOf(node: RawNode): string {
  if (typeof node === "string") return node.trim();
  return node.children.map(textOf).filter(Boolean).join(" ");
}

const TONE_CLASS = new Set(["ok", "warn", "err", "info", "accent"]);
const toneClass = (tone: string | undefined): string => {
  const t = (tone ?? "").toLowerCase();
  return TONE_CLASS.has(t) ? ` is-${t}` : "";
};
const boolAttr = (v: string | undefined): boolean => v === "true" || v === "1" || v === "yes";
const numAttr = (v: string | undefined, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const ICON_NAME_RE = /^[a-z0-9-]{1,32}$/i;

function renderNodes(nodes: RawNode[], issues: GenuiDslIssue[]): string {
  return nodes.map((n) => renderNode(n, issues)).join("");
}

function renderNode(node: RawNode, issues: GenuiDslIssue[]): string {
  if (typeof node === "string") return escapeHtml(node);
  const { tag, attrs } = node;
  const kids = () => renderNodes(node.children, issues);
  const text = textOf(node);
  const esc = (v: string | undefined) => escapeHtml(v ?? "");

  switch (tag) {
    case "Card": {
      const title = attrs.title;
      const badge = attrs.badge;
      const header =
        title || badge
          ? `<div class="rm-between">${title ? `<div class="rm-title">${esc(title)}</div>` : ""}${
              badge ? `<span class="rm-badge${toneClass(attrs.tone ?? attrs["badge-tone"])}">${esc(badge)}</span>` : ""
            }</div>`
          : "";
      return `<div class="rm-card rm-stack">${header}${kids()}</div>`;
    }
    case "Stack":
      return `<div class="rm-stack">${kids()}</div>`;
    case "Row":
      return `<div class="${boolAttr(attrs.between) ? "rm-between" : "rm-row"}">${kids()}</div>`;
    case "Grid": {
      const min = clamp(numAttr(attrs.min, 160), 80, 480);
      return `<div class="rm-grid"${attrs.min ? ` style="--rm-min:${Math.round(min)}px"` : ""}>${kids()}</div>`;
    }
    case "Divider":
      return `<hr class="rm-divider" />`;
    case "Eyebrow":
      return `<div class="rm-eyebrow">${kids() || esc(attrs.text ?? text)}</div>`;
    case "Sub":
      return `<p class="rm-sub">${kids() || esc(attrs.text ?? text)}</p>`;
    case "Subcard": {
      const title = attrs.title;
      return `<div class="rm-subcard rm-stack">${title ? `<div class="rm-title">${esc(title)}</div>` : ""}${kids()}</div>`;
    }
    case "Kpi": {
      const delta = attrs.delta;
      const trend = (attrs.trend ?? "").toLowerCase();
      const label = attrs.label ?? (attrs.value !== undefined ? text : "");
      const value = attrs.value ?? text;
      if (!label && !value && !delta) return "";
      return `<div class="rm-kpi">${label ? `<div class="rm-kpi-label">${esc(label)}</div>` : ""}${
        value ? `<div class="rm-kpi-val num">${esc(value)}</div>` : ""
      }${delta ? `<div class="rm-kpi-delta${trend === "down" ? " is-down" : trend === "up" ? " is-up" : ""}">${esc(delta)}</div>` : ""}</div>`;
    }
    case "Badge":
      return `<span class="rm-badge${toneClass(attrs.tone)}">${esc(attrs.label ?? text)}</span>`;
    case "Progress": {
      const max = Math.max(1, numAttr(attrs.max, 100));
      const value = clamp(numAttr(attrs.value, 0), 0, max);
      const pct = Math.round((value / max) * 100);
      const label = attrs.label;
      const bar = `<div class="rm-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${value}"${
        label ? ` aria-label="${esc(label)}"` : ""
      }><i style="width:${pct}%"></i></div>`;
      return label
        ? `<div class="rm-stack"><div class="rm-between"><span class="rm-kpi-label">${esc(label)}</span><span class="rm-pill num">${pct}%</span></div>${bar}</div>`
        : bar;
    }
    case "Kv": {
      const rows = (attrs.rows ?? "")
        .split(";")
        .map((r) => r.split("|").map((c) => c.trim()))
        .filter((r) => r.some(Boolean));
      if (rows.length === 0) return "";
      return `<div class="rm-kv">${rows
        .map(
          ([k = "", v = ""]) =>
            `<div class="rm-kv-row"><div class="rm-kv-k">${escapeHtml(k)}</div><div class="rm-kv-v">${escapeHtml(v)}</div></div>`,
        )
        .join("")}</div>`;
    }
    case "Table": {
      const head = (attrs.head ?? "").split("|").map((c) => c.trim());
      const rows = (attrs.rows ?? "")
        .split(";")
        .map((r) => r.split("|").map((c) => c.trim()))
        .filter((r) => r.some(Boolean));
      if (!head.some(Boolean) && rows.length === 0) return "";
      // Count padded cells before allocating a rectangular grid from uneven rows.
      const cols = rows.reduce((width, row) => Math.max(width, row.length), head.length);
      if (cols * (rows.length + Number(head.some(Boolean))) > MAX_GENUI_DSL_NODES) {
        issues.push({ code: "limit", message: "Table cell limit exceeded" });
        return "";
      }
      const pad = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] ?? "");
      const grid = rows.map(pad);
      const numeric = Array.from({ length: cols }, (_, i) => {
        const vals = grid.map((r) => r[i] ?? "").filter(Boolean);
        return vals.length > 0 && vals.every((v) => /^[-+−]?[$€£¥]?[\d.,]+%?$/.test(v));
      });
      const cls = (i: number) => (numeric[i] ? ' class="is-num"' : "");
      const thead = head.some(Boolean)
        ? `<thead><tr>${pad(head)
            .map((c, i) => `<th scope="col"${cls(i)}>${escapeHtml(c)}</th>`)
            .join("")}</tr></thead>`
        : "";
      const tbody = `<tbody>${grid.map((r) => `<tr>${r.map((c, i) => `<td${cls(i)}>${escapeHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody>`;
      const smartAttrs = [
        attrs.searchable !== undefined ? ` data-searchable="${boolAttr(attrs.searchable) ? "true" : "false"}"` : "",
        attrs.sortable !== undefined ? ` data-sortable="${boolAttr(attrs.sortable) ? "true" : "false"}"` : "",
        attrs.copyable !== undefined ? ` data-copyable="${boolAttr(attrs.copyable) ? "true" : "false"}"` : "",
        (attrs.mobile ?? "").toLowerCase() === "cards" || (attrs.mobile ?? "").toLowerCase() === "scroll"
          ? ` data-mobile="${(attrs.mobile ?? "").toLowerCase()}"`
          : "",
        attrs.title ? ` data-title="${esc(attrs.title)}"` : "",
        attrs.state ? ` data-state-key="${esc(dslStateKey(attrs.state))}"` : "",
        boolAttr(attrs.compact) ? ' data-compact="true"' : "",
        attrs["max-height"] !== undefined
          ? ` data-max-height="${
              (attrs["max-height"] ?? "").trim() === "none"
                ? "none"
                : /^[\d.]+$/.test((attrs["max-height"] ?? "").trim())
                  ? `${Math.round(numAttr(attrs["max-height"], 0))}px`
                  : esc(attrs["max-height"] ?? "")
            }"`
          : "",
      ].join("");
      if (smartAttrs) return `<table class="rm-table" data-rm-table${smartAttrs}>${thead}${tbody}</table>`;
      return `<div class="rm-table-wrap"><table class="rm-table">${thead}${tbody}</table></div>`;
    }
    case "Code":
    case "Diff":
    case "Mermaid": {
      const body = node.children.map((c) => (typeof c === "string" ? c : "")).join("");
      if (tag === "Code") {
        const path = (attrs.path ?? "").trim();
        if (!body.trim() && !path) return "";
        const meta = [
          path ? ` data-path="${esc(path)}"` : "",
          attrs.lines ? ` data-lines="${esc(attrs.lines)}"` : "",
          attrs.lang ? ` data-lang="${esc(attrs.lang)}"` : "",
          attrs.title ? ` data-title="${esc(attrs.title)}"` : "",
        ].join("");
        return `<div data-rm-code${meta}>${escapeHtml(body)}</div>`;
      }
      if (tag === "Diff") {
        const path = (attrs.path ?? "").trim();
        if (!body.trim() && !path) return "";
        const area = (attrs.area ?? "").trim().toLowerCase();
        const meta = [
          path ? ` data-path="${esc(path)}"` : "",
          area === "staged" || area === "unstaged" ? ` data-area="${area}"` : "",
          attrs.title ? ` data-title="${esc(attrs.title)}"` : "",
        ].join("");
        return `<div data-rm-diff${meta}>${escapeHtml(body)}</div>`;
      }
      if (!body.trim()) return "";
      return `<div data-rm-mermaid>${escapeHtml(body)}</div>`;
    }
    case "Math": {
      const body = node.children
        .map((c) => (typeof c === "string" ? c : ""))
        .join("")
        .trim();
      if (!body) return "";
      return boolAttr(attrs.block)
        ? `<div data-rm-math-block>${escapeHtml(body)}</div>`
        : `<span data-rm-math>${escapeHtml(body)}</span>`;
    }
    case "Image": {
      const src = (attrs.src ?? "").trim();
      if (!src) return "";
      const edge = Math.round(numAttr(attrs["max-edge"], 0));
      const alt = attrs.alt ?? "";
      return `<img data-rm-img="${esc(src)}" alt="${esc(alt)}"${edge >= 240 ? ` data-max-edge="${edge}"` : ""}${boolAttr(attrs.zoom) ? " data-rm-zoom" : ""}>`;
    }
    case "Chips": {
      const items = (attrs.items ?? "")
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) return "";
      return `<div class="rm-row">${items.map((item) => `<span class="rm-chip">${escapeHtml(item)}</span>`).join("")}</div>`;
    }
    case "List": {
      const cls = `rm-list${boolAttr(attrs.cards) ? " is-cards" : ""}${boolAttr(attrs.centered) ? " is-centered" : ""}`;
      return `<ul class="${cls}">${kids()}</ul>`;
    }
    case "Item": {
      const end = attrs.end;
      const desc = attrs.desc ?? (attrs.title !== undefined ? text : "");
      const icon = attrs.icon && ICON_NAME_RE.test(attrs.icon) ? attrs.icon : "";
      const num = attrs.num;
      return `<li class="rm-list-item">${
        icon
          ? `<span class="rm-list-icon${toneClass(attrs.tone)}"><i data-rm-ic="${icon}" data-size="16"></i></span>`
          : ""
      }${num ? `<span class="rm-list-num">${esc(num)}</span>` : ""}<div class="rm-list-body"><div class="rm-list-title">${esc(attrs.title ?? text)}</div>${
        desc ? `<div class="rm-list-desc">${esc(desc)}</div>` : ""
      }</div>${end ? `<span class="rm-list-end">${esc(end)}</span>` : ""}</li>`;
    }
    case "Timeline":
      return `<div class="rm-timeline">${kids()}</div>`;
    case "Step": {
      const state = (attrs.state ?? "").toLowerCase();
      const stepState =
        state === "ok" || state === "active" || state === "warn" || state === "err" ? ` is-${state}` : "";
      const time = attrs.time;
      const hasTitle = attrs.title !== undefined;
      const body = hasTitle ? kids() : "";
      const desc = attrs.desc ?? body;
      return `<div class="rm-step${stepState}"><div class="rm-step-head"><div class="rm-step-title">${esc(attrs.title ?? text)}</div>${
        time ? `<span class="rm-step-time">${esc(time)}</span>` : ""
      }</div>${desc ? `<div class="rm-step-desc">${esc(attrs.desc ?? "")}${attrs.desc !== undefined ? "" : body}</div>` : ""}</div>`;
    }
    case "Callout": {
      const tone = (attrs.tone ?? "").toLowerCase();
      return `<div class="rm-callout${tone === "tip" || tone === "warn" || tone === "err" ? ` is-${tone}` : ""}">${kids() || escapeHtml(text)}</div>`;
    }
    case "Icon": {
      const name = attrs.name && ICON_NAME_RE.test(attrs.name) ? attrs.name : "";
      if (!name) return "";
      const size = clamp(Math.round(numAttr(attrs.size, 15)), 10, 64);
      return `<i data-rm-ic="${name}" data-size="${size}"></i>`;
    }
    case "Disclosure": {
      const stateKey = attrs.state ? ` data-state-key="${escapeHtml(dslStateKey(attrs.state))}"` : "";
      const meta = attrs.meta ? ` data-meta="${esc(attrs.meta)}"` : "";
      const open = boolAttr(attrs.open) ? ` data-open="true"` : "";
      return `<div data-rm-disclosure data-title="${esc(attrs.title ?? "Details")}"${meta}${open}${stateKey}>${kids()}</div>`;
    }
    case "Checklist": {
      const items = (attrs.items ?? "")
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) return "";
      const key = dslStateKey(attrs.state || attrs.title || "checklist");
      const title = attrs.title;
      return `<div class="rm-stack" data-rm-dsl-checklist="${escapeHtml(key)}"><div class="${title ? "rm-between" : "rm-row"}">${
        title ? `<div class="rm-title">${esc(title)}</div>` : ""
      }<span class="rm-badge" data-rm-dsl-count>0/${items.length}</span></div><ul class="rm-list">${items
        .map(
          (item, idx) =>
            `<li class="rm-list-item" data-interactive="true"><label class="rm-row"><input type="checkbox" data-rm-dsl-check="${idx}" /> <span>${escapeHtml(item)}</span></label></li>`,
        )
        .join("")}</ul></div>`;
    }
    case "Slider": {
      const key = dslStateKey(attrs.state || attrs.label || "slider");
      const min = Number(attrs.min ?? 0);
      const max = Number(attrs.max ?? 100);
      const value = Number(attrs.value ?? min);
      const lo = Number.isFinite(min) ? min : 0;
      const hi = Number.isFinite(max) && max > lo ? max : lo + 100;
      const rawStep = Number(attrs.step ?? 1);
      const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
      const base = Number.isFinite(value) ? Math.min(hi, Math.max(lo, value)) : lo;
      const val = clamp(Number((lo + Math.round((base - lo) / step) * step).toFixed(6)), lo, hi);
      const unit = attrs.unit ?? "";
      const label = attrs.label || "Slider";
      return `<div class="rm-stack" data-rm-dsl-slider="${escapeHtml(key)}" data-rm-dsl-unit="${escapeHtml(unit)}"><div class="rm-between">${
        attrs.label ? `<span class="rm-kpi-label">${esc(attrs.label)}</span>` : ""
      }<span class="rm-pill num" data-rm-dsl-out>${val}${esc(unit)}</span></div><input type="range" class="rm-range" min="${lo}" max="${hi}" value="${val}" step="${step}" aria-label="${esc(
        label,
      )}" /></div>`;
    }
    case "Segmented": {
      const options = (attrs.options ?? "")
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      if (options.length === 0) return "";
      const key = dslStateKey(attrs.state || attrs.label || "segmented");
      const selected = attrs.value !== undefined && options.includes(attrs.value) ? attrs.value : (options[0] ?? "");
      const label = attrs.label;
      return `<div class="rm-seg" role="group" data-rm-dsl-segmented="${escapeHtml(key)}"${
        label ? ` aria-label="${esc(label)}"` : ""
      }>${options
        .map(
          (opt) =>
            `<button type="button" aria-pressed="${opt === selected ? "true" : "false"}" data-rm-dsl-seg-opt="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`,
        )
        .join("")}</div>`;
    }
    default:
      issues.push({ code: "unknown_component", message: `Unknown component <${tag}>` });
      return kids();
  }
}

function dslStateKey(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48) || "x";
  if (clean === raw && raw.length <= 48) return `dsl.${clean}`;
  // Non-ASCII or truncated names would collide after sanitizing; add a stable suffix.
  let h = 0;
  for (let i = 0; i < raw.length; i++) h = (Math.imul(h, 31) + raw.charCodeAt(i)) | 0;
  return `dsl.${clean}.${(h >>> 0).toString(36)}`;
}

// Fixed runtime: binds Checklist/Slider/Segmented to window.ramulus.state. No model-authored JavaScript runs.
const DSL_RUNTIME = `<script>(function(){var S=window.ramulus&&window.ramulus.state;if(!S)return;function applyChecklist(root){var key=root.getAttribute('data-rm-dsl-checklist');var saved=S.get(key,[]);if(!Array.isArray(saved))saved=[];var boxes=root.querySelectorAll('[data-rm-dsl-check]');var count=root.querySelector('[data-rm-dsl-count]');function paint(){var c=0;for(var i=0;i<boxes.length;i++)if(boxes[i].checked)c++;if(count){count.textContent=c+'/'+boxes.length;count.className='rm-badge'+(boxes.length>0&&c===boxes.length?' is-ok':'');}}for(var i=0;i<boxes.length;i++){(function(b){b.checked=saved.indexOf(Number(b.getAttribute('data-rm-dsl-check')))>=0;b.addEventListener('change',function(){var next=[];for(var j=0;j<boxes.length;j++)if(boxes[j].checked)next.push(Number(boxes[j].getAttribute('data-rm-dsl-check')));S.set(key,next);paint();});var row=b.closest('li');if(row)row.addEventListener('click',function(e){if(e.target===row)b.click();});})(boxes[i]);}paint();}function applySlider(root){var key=root.getAttribute('data-rm-dsl-slider');var input=root.querySelector('input');var out=root.querySelector('[data-rm-dsl-out]');if(!input)return;var unit=root.getAttribute('data-rm-dsl-unit')||'';function paint(){if(out)out.textContent=input.value+unit;}var saved=S.get(key);if(saved!==undefined&&saved!==null&&String(saved)!==''&&Number.isFinite(Number(saved)))input.value=String(saved);function commit(){S.set(key,input.value);paint();}input.addEventListener('input',commit);input.addEventListener('change',commit);paint();}function applySegmented(root){var key=root.getAttribute('data-rm-dsl-segmented');var btns=root.querySelectorAll('button[data-rm-dsl-seg-opt]');var initial='';for(var i=0;i<btns.length;i++)if(btns[i].getAttribute('aria-pressed')==='true'){initial=btns[i].getAttribute('data-rm-dsl-seg-opt');break;}var saved=S.get(key);var valid=false;for(var v=0;v<btns.length;v++)if(btns[v].getAttribute('data-rm-dsl-seg-opt')===saved)valid=true;if(!valid)saved=initial;function paint(){for(var i=0;i<btns.length;i++){var on=btns[i].getAttribute('data-rm-dsl-seg-opt')===saved;btns[i].setAttribute('aria-pressed',on?'true':'false');}}for(var i=0;i<btns.length;i++){(function(b){b.addEventListener('click',function(){saved=b.getAttribute('data-rm-dsl-seg-opt');S.set(key,saved);paint();});})(btns[i]);}paint();}function run(){var cs=document.querySelectorAll('[data-rm-dsl-checklist]');for(var i=0;i<cs.length;i++)applyChecklist(cs[i]);var ss=document.querySelectorAll('[data-rm-dsl-slider]');for(var j=0;j<ss.length;j++)applySlider(ss[j]);var gs=document.querySelectorAll('[data-rm-dsl-segmented]');for(var k=0;k<gs.length;k++)applySegmented(gs[k]);}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run);else run();})();</script>`;

export function compileGenuiDsl(source: string): GenuiDslCompileResult {
  if (!isGenuiHtmlWithinLimit(source)) {
    return { html: "", complete: false, issues: [{ code: "limit", message: "Component source exceeds 512 KiB" }] };
  }
  const issues: GenuiDslIssue[] = [];
  const { roots, complete } = parseDsl(source, issues);
  if (!complete) issues.push({ code: "truncated", message: "Incomplete component source; rendered prefix only" });
  const body = renderNodes(roots, issues);
  const interactive = / data-rm-dsl-(?:checklist|slider|segmented)="/.test(body);
  const html = interactive ? body + DSL_RUNTIME : body;
  if (!isGenuiHtmlWithinLimit(html)) issues.push({ code: "limit", message: "Compiled HTML exceeds 512 KiB" });
  if (issues.some((issue) => issue.code === "limit")) return { html: "", complete: false, issues };
  return { html, complete, issues };
}
