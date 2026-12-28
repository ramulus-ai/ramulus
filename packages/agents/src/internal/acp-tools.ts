// ACP v1 tool classification, rich content/output extraction, streaming delta, and plan parsing helpers.
import { constants } from "node:buffer";
import { createHash, type Hash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlanEntry, ToolKind } from "@ramulus/core";
import { arr, obj, str } from "./json.ts";

const MAX_RAW_OUTPUT_JSON_CHARS = 16_000;
const MAX_TRACKED_STREAM_CHARS = 128_000;
const STREAM_SUFFIX_CHARS = 2048;
// Shared across open calls in one ACP session. At most 2 MiB of additional
// UTF-16 payload, with a block per 2048 units or fewer.
const MAX_CACHED_PREFIX_UNITS = 1024 * 1024;

export interface ClassifyAcpToolInput {
  kind?: string | null | undefined;
  title?: string | null | undefined;
  name?: string | null | undefined;
  rawInput?: unknown;
  isSubagent?: boolean | undefined;
}

const MCP_PREFIX_RE = /^mcp(?:__|\/|:)/i;
const MCP_RESOURCE_TOOL_RE = /^(?:read_mcp_resource|list_mcp_resources(?:_templates)?)$/i;

const AGENT_TOKEN_RE =
  /(?:^|_)(?:subagent|sub_agent|delegate|spawn_agent|invoke_subagent|task_agent|agent_tool)(?:$|_)/;
const FETCH_TOKEN_RE =
  /(?:^|_)(?:web_fetch|fetch_url|open_url|read_url|read_url_content|fetch|browser|browse|http_get|http_request|curl|download)(?:$|_)/;
const EXECUTE_TOKEN_RE =
  /(?:^|_)(?:bash|shell|run_command|run_shell|run_shell_command|exec|exec_command|execute|terminal|powershell|pwsh|cmd|command_execution|run_in_terminal|run_terminal)(?:$|_)/;
const WRITE_TOKEN_RE =
  /(?:^|_)(?:write_file|write_to_file|create_file|create_new_file|save_file|new_file|make_file|write)(?:$|_)/;
const EDIT_TOKEN_RE =
  /(?:^|_)(?:edit_file|multi_edit|multiedit|replace|replace_in_file|replace_file_content|search_replace|str_replace|patch|apply_patch|patch_file|delete_file|remove_file|move_file|rename_file|notebook_edit|edit)(?:$|_)/;
const SEARCH_TOKEN_RE =
  /(?:^|_)(?:grep|grep_search|ripgrep|rg|glob|find|find_by_name|find_files|search|search_files|code_search|web_search|tool_search|semantic_search|symbol_search)(?:$|_)/;
const READ_TOKEN_RE =
  /(?:^|_)(?:read_file|view_file|view_file_outline|view_code_item|cat|open_file|get_file|list_dir|list_directory|list_files|ls|stat_file|read)(?:$|_)/;

function normalizeToolToken(raw: string): string {
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function classifyFromNormalizedText(raw: string): ToolKind | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (MCP_PREFIX_RE.test(trimmed) || MCP_RESOURCE_TOOL_RE.test(trimmed)) return "mcp";

  const norm = normalizeToolToken(trimmed);
  if (!norm) return null;

  if (AGENT_TOKEN_RE.test(norm)) return "agent";
  // Check explicit web_search / tool_search before generic fetch/read; check search_replace under edit before search.
  if (/(?:^|_)(?:web_search|tool_search|grep_search|code_search|semantic_search|symbol_search)(?:$|_)/.test(norm)) {
    return "search";
  }
  if (/(?:^|_)(?:search_replace|str_replace|replace_in_file|replace_file_content)(?:$|_)/.test(norm)) {
    return "edit";
  }
  if (FETCH_TOKEN_RE.test(norm)) return "fetch";
  if (EXECUTE_TOKEN_RE.test(norm)) return "execute";
  if (WRITE_TOKEN_RE.test(norm)) return "write";
  if (EDIT_TOKEN_RE.test(norm)) return "edit";
  if (SEARCH_TOKEN_RE.test(norm)) return "search";
  if (READ_TOKEN_RE.test(norm)) return "read";
  return null;
}

/**
 * Classifies an ACP tool call into Ramulus's canonical `ToolKind` using subagent flags,
 * MCP naming conventions, explicit ACP `kind`, and normalized tool name/title/input fallbacks.
 */
export function classifyAcpToolKind(input: ClassifyAcpToolInput): ToolKind {
  if (input.isSubagent) return "agent";

  const rawName = (input.name ?? "").trim();
  const rawTitle = (input.title ?? "").trim();
  if (
    MCP_PREFIX_RE.test(rawName) ||
    MCP_PREFIX_RE.test(rawTitle) ||
    MCP_RESOURCE_TOOL_RE.test(rawName) ||
    MCP_RESOURCE_TOOL_RE.test(rawTitle)
  ) {
    return "mcp";
  }

  const explicitKind = (input.kind ?? "").trim().toLowerCase();
  switch (explicitKind) {
    case "read":
      return "read";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "write":
      return "write";
    case "search":
      return "search";
    case "execute":
      return "execute";
    case "fetch":
      return "fetch";
    case "mcp":
      return "mcp";
    case "agent":
      return "agent";
    default:
      break;
  }

  const fromName = classifyFromNormalizedText(rawName);
  if (fromName) return fromName;

  const fromTitle = classifyFromNormalizedText(rawTitle);
  if (fromTitle) return fromTitle;

  const rawObj = obj(input.rawInput);
  if (typeof rawObj.command === "string" || typeof rawObj.cmd === "string") {
    return "execute";
  }
  if (typeof rawObj.url === "string" && /^https?:\/\//i.test(rawObj.url.trim())) {
    return "fetch";
  }

  return "other";
}

interface ExtractedBlock {
  text: string | null;
  mediaLabel: string | null;
}

function extractSingleContentBlock(value: unknown): ExtractedBlock {
  if (typeof value === "string") {
    return { text: value || null, mediaLabel: null };
  }
  if (!value || typeof value !== "object") {
    return { text: null, mediaLabel: null };
  }
  const rec = obj(value);
  const type = str(rec.type).trim().toLowerCase();

  if (type === "text" || (!type && typeof rec.text === "string")) {
    const t = str(rec.text);
    return { text: t || null, mediaLabel: null };
  }

  if (type === "resource") {
    const res = obj(rec.resource);
    const embeddedText = str(res.text);
    if (embeddedText) return { text: embeddedText, mediaLabel: null };
    const uri = str(res.uri).trim();
    const mime = str(res.mimeType).trim();
    if (uri) {
      return { text: `[Resource: ${uri}${mime ? ` (${mime})` : ""}]`, mediaLabel: null };
    }
    return { text: null, mediaLabel: null };
  }

  if (type === "resource_link") {
    const uri = str(rec.uri).trim();
    const label = str(rec.title).trim() || str(rec.name).trim();
    if (label && uri) return { text: `[${label}](${uri})`, mediaLabel: null };
    if (uri) return { text: uri, mediaLabel: null };
    return { text: label || null, mediaLabel: null };
  }

  if (type === "image") {
    const mime = str(rec.mimeType).trim();
    const uri = str(rec.uri).trim();
    const suffix = [mime, uri].filter(Boolean).join(", ");
    return { text: null, mediaLabel: `[Image${suffix ? `: ${suffix}` : ""}]` };
  }

  if (type === "audio") {
    const mime = str(rec.mimeType).trim();
    return { text: null, mediaLabel: `[Audio${mime ? `: ${mime}` : ""}]` };
  }

  if (type === "terminal") {
    const out = str(rec.output);
    if (out) return { text: out, mediaLabel: null };
    const termId = str(rec.terminalId).trim();
    return { text: termId ? `[Terminal: ${termId}]` : null, mediaLabel: null };
  }

  if (rec.content !== undefined) {
    const nested = extractAcpContentText(rec.content);
    return { text: nested || null, mediaLabel: null };
  }

  return { text: null, mediaLabel: null };
}

/**
 * Extracts displayable text from any ACP `ContentBlock` or array of `ContentBlock`s
 * (`text`, `resource`, `resource_link`, `image`, `audio`). Media labels are used only
 * when no text/resource blocks are present so text output stays clean.
 */
export function extractAcpContentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts: string[] = [];
    const media: string[] = [];
    for (const item of value) {
      const part = extractSingleContentBlock(item);
      if (part.text) texts.push(part.text);
      else if (part.mediaLabel) media.push(part.mediaLabel);
    }
    if (texts.length > 0) return texts.join("\n");
    return media.join("\n");
  }
  const single = extractSingleContentBlock(value);
  return single.text ?? single.mediaLabel ?? "";
}

/**
 * Extracts text from an ACP `ToolCallContent[]` array, handling `type: "content"`,
 * `type: "terminal"` (with `output` or `terminalId`), and unwrapped content blocks
 * while skipping `type: "diff"` entries (which are rendered separately as `FileDiff`s).
 */
export function extractAcpToolContentText(content: unknown): string {
  const items = arr(content);
  if (items.length === 0) return "";
  const texts: string[] = [];
  const media: string[] = [];
  for (const rawItem of items) {
    const item = obj(rawItem);
    const type = str(item.type).trim().toLowerCase();
    if (type === "diff") continue;
    if (type === "content") {
      const block = extractSingleContentBlock(item.content);
      if (block.text) texts.push(block.text);
      else if (block.mediaLabel) media.push(block.mediaLabel);
      continue;
    }
    if (type === "terminal") {
      const out = str(item.output);
      if (out) {
        texts.push(out);
      } else {
        const termId = str(item.terminalId).trim();
        if (termId) texts.push(`[Terminal: ${termId}]`);
      }
      continue;
    }
    const fallback = extractSingleContentBlock(rawItem);
    if (fallback.text) texts.push(fallback.text);
    else if (fallback.mediaLabel) media.push(fallback.mediaLabel);
  }
  if (texts.length > 0) return texts.join("\n");
  return media.join("\n");
}

const METADATA_ONLY_OUTPUT_KEYS = new Set(["exitCode", "exit_code", "status", "ok", "success"]);

function boundedJsonStringify(value: unknown, maxChars: number): string | null {
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (!serialized || serialized === "{}" || serialized === "[]") return null;
    if (serialized.length <= maxChars) return serialized;
    return `${serialized.slice(0, maxChars)}\n…`;
  } catch {
    return null;
  }
}

/**
 * Extracts displayable text from arbitrary ACP `rawOutput` payloads, handling
 * `combinedOutput`/`combined_output`, `{ stdout, stderr }`, `output`/`result`/`summary`/`response`,
 * nested `ContentBlock`s, and a bounded JSON fallback for structured objects with meaningful fields.
 */
export function extractAcpRawOutput(rawOutput: unknown, maxChars = MAX_RAW_OUTPUT_JSON_CHARS): string | null {
  if (rawOutput === undefined || rawOutput === null) return null;
  if (typeof rawOutput === "string") return rawOutput || null;
  if (typeof rawOutput === "number" || typeof rawOutput === "boolean") return String(rawOutput);

  if (Array.isArray(rawOutput)) {
    const fromBlocks = extractAcpToolContentText(rawOutput) || extractAcpContentText(rawOutput);
    if (fromBlocks) return fromBlocks;
    return boundedJsonStringify(rawOutput, maxChars);
  }

  const rec = obj(rawOutput);
  const keys = Object.keys(rec);
  if (keys.length === 0) return null;

  const combined = str(rec.combinedOutput) || str(rec.combined_output);
  if (combined) return combined;

  const stdout = str(rec.stdout);
  const stderr = str(rec.stderr);
  if (stdout || stderr) {
    return [stdout, stderr].filter(Boolean).join("\n");
  }

  for (const field of ["output", "result", "summary", "response"] as const) {
    const val = rec[field];
    if (typeof val === "string" && val) return val;
    if (val && typeof val === "object") {
      const nested = extractAcpContentText(val);
      if (nested) return nested;
    }
  }

  const fromContent = extractAcpContentText(rawOutput);
  if (fromContent) return fromContent;

  const hasMeaningfulField = keys.some(
    (k) => !METADATA_ONLY_OUTPUT_KEYS.has(k) && rec[k] !== undefined && rec[k] !== null && rec[k] !== "",
  );
  if (!hasMeaningfulField) return null;

  return boundedJsonStringify(rec, maxChars);
}

export interface AcpOutputFrame {
  text: string;
  mode: "snapshot" | "chunk" | "legacy";
}

/** ACP v1 replaces the content collection. Only explicitly incremental raw
 * results are chunks. Untagged, opaque raw strings keep the legacy fallback. */
export function acpOutputFrame(content: unknown, rawOutput: unknown, terminal: boolean): AcpOutputFrame | null {
  const text = extractAcpToolContentText(content);
  if (text) return { text, mode: "snapshot" };
  const raw = obj(rawOutput);
  const delta = raw.outputDelta ?? raw.output_delta;
  if (typeof delta === "string") return delta ? { text: delta, mode: "chunk" } : null;
  if (typeof rawOutput === "string") return rawOutput ? { text: rawOutput, mode: "legacy" } : null;
  const result = extractAcpRawOutput(rawOutput);
  if (result) return { text: result, mode: "snapshot" };
  // Empty terminal frames often carry just the exit status. On progress an
  // explicit empty text collection is a clear, unlike an omitted field.
  if (
    !terminal &&
    Array.isArray(content) &&
    (content.length === 0 || content.some((entry) => obj(obj(entry).content).type === "text"))
  ) {
    return { text: "", mode: "snapshot" };
  }
  return null;
}

function detached(text: string): string {
  if (text.length === 1) return String.fromCharCode(text.charCodeAt(0));
  return Buffer.from(text, "utf16le").toString("utf16le");
}

/** One tracker per open native call. Offsets are UTF-16 code units. Long
 * cumulative frames can reuse exact, detached blocks plus an unfinished tail.
 * Chunk-only streams and frames outside the session budget keep the original
 * short suffix and full digest. Corrections still spill independently. */
export class AcpToolOutput {
  #length = 0;
  #tracked = "";
  #blocks: string[] = [];
  readonly #budget: { units: number };
  #comparedUnits = 0;
  #hashedUnits = 0;
  #copiedUnits = 0;
  #digest: Hash | undefined;
  #correcting = false;
  #pending = "";
  #directory: string | undefined;
  #writing: Promise<null> | undefined;
  readonly #tempDir: () => string;

  constructor(tempDir: () => string = tmpdir, budget = { units: 0 }) {
    this.#tempDir = tempDir;
    this.#budget = budget;
  }

  get correcting(): boolean {
    return this.#correcting;
  }

  get summary(): string {
    const last = this.#blocks.at(-1);
    if (!last) return this.#tracked;
    return detached((last.slice(-STREAM_SUFFIX_CHARS) + this.#tracked).slice(-STREAM_SUFFIX_CHARS));
  }

  /** Logical UTF-16 units submitted to equality and hashing, copied into
   * comparison storage and currently retained. Excludes spill I/O, returned
   * strings and engine internals. Equality can stop at the first mismatch. */
  get work() {
    return {
      comparedUnits: this.#comparedUnits,
      hashedUnits: this.#hashedUnits,
      copiedUnits: this.#copiedUnits,
      retainedUnits: (this.#blocks.length ? this.#length : this.#tracked.length) + this.#pending.length,
      blocks: this.#blocks.length,
    };
  }

  #releaseBlocks() {
    if (!this.#blocks.length) return;
    this.#budget.units -= this.#length;
    this.#blocks = [];
  }

  #reset() {
    this.#releaseBlocks();
    this.#length = 0;
    this.#tracked = "";
    this.#digest = undefined;
    this.#pending = "";
  }

  // Progress is append-only. After divergence only tool.done can replace the
  // Host's body. Spill large corrections in order, preserving even a surrogate
  // pair split across writes. A newer rewrite overwrites the previous file.
  async #spill(delta: string, reset: boolean): Promise<null> {
    this.#directory ??= await mkdtemp(join(this.#tempDir(), "ramulus-acp-output-"));
    const path = join(this.#directory, "body");
    const pending = this.#pending;
    this.#pending = "";
    function* blocks() {
      if (pending) yield Buffer.from(pending, "utf16le");
      for (let i = 0; i < delta.length; i += MAX_TRACKED_STREAM_CHARS) {
        yield Buffer.from(delta.slice(i, i + MAX_TRACKED_STREAM_CHARS), "utf16le");
      }
    }
    await writeFile(path, blocks(), { flag: reset ? "w" : "a", mode: 0o600 });
    return null;
  }

  /** Materialize the authoritative string once, only at settlement. */
  async finish(authoritative?: string): Promise<string | null> {
    try {
      if (authoritative !== undefined) return authoritative;
      if (!this.#correcting) return null;
      if (this.#length <= MAX_TRACKED_STREAM_CHARS) return this.#tracked;
      await this.#writing;
      if (!this.#directory) throw new Error("Missing ACP tool correction");
      return (await readFile(join(this.#directory, "body"), "utf16le")) + this.#pending;
    } finally {
      await this.dispose();
    }
  }

  async dispose(): Promise<void> {
    if (this.#writing) await this.#writing.catch(() => {});
    this.#writing = undefined;
    this.#reset();
    this.#correcting = false;
    if (!this.#directory) return;
    const dir = this.#directory;
    this.#directory = undefined;
    await rm(dir, { recursive: true, force: true });
  }

  #hasPrefix(text: string): boolean {
    if (text.length < this.#length) return false;
    // ACP gives no stable-prefix guarantee. Compare every unit on an append,
    // using short-lived string views instead of encoding the prefix again.
    this.#comparedUnits += this.#tracked.length;
    if (text.slice(this.#length - this.#tracked.length, this.#length) !== this.#tracked) return false;
    let offset = 0;
    for (const block of this.#blocks) {
      this.#comparedUnits += block.length;
      if (text.slice(offset, offset + block.length) !== block) return false;
      offset += block.length;
    }
    if (!this.#digest) return true;
    this.#hashedUnits += this.#length;
    const prefix = createHash("sha256").update(text.slice(0, this.#length), "utf16le");
    return this.#digest.copy().digest().equals(prefix.digest());
  }

  #cachePrefix(text: string, delta: string): string | null {
    const source = this.#blocks.length ? delta : text;
    const available = MAX_CACHED_PREFIX_UNITS - this.#budget.units;
    // A new block that leaves no room for even one more code unit would
    // be copied now and re-encoded in full on the very next append.
    if (source.length > available || (!this.#blocks.length && source.length === available)) return null;
    // Detach the first complete frame once, then only the added units.
    // Flush the tail in blocks so equality never flattens a growing rope.
    const added = detached(source);
    this.#tracked = this.#blocks.length ? this.#tracked + added : added;
    if (this.#tracked.length >= STREAM_SUFFIX_CHARS) {
      this.#blocks.push(this.#tracked);
      this.#tracked = "";
    }
    this.#budget.units += added.length;
    this.#copiedUnits += added.length;
    this.#digest = undefined;
    // A queued delta or buffered correction must not pin its parent frame.
    return added.length === delta.length ? added : delta && detached(delta);
  }

  #trackDigest(delta: string) {
    if (!this.#digest) {
      this.#hashedUnits += this.#length;
      this.#digest = createHash("sha256");
      for (const block of this.#blocks) this.#digest.update(block, "utf16le");
      this.#digest.update(this.#tracked, "utf16le");
    }
    this.#hashedUnits += delta.length;
    this.#digest.update(delta, "utf16le");
    const tail = (delta.length >= STREAM_SUFFIX_CHARS ? delta : this.summary + delta).slice(-STREAM_SUFFIX_CHARS);
    this.#releaseBlocks();
    this.#tracked = detached(tail);
    this.#copiedUnits += tail.length;
  }

  /** Await a spill before processing the next frame, including the prompt response. */
  push({ text, mode }: AcpOutputFrame): string | null | Promise<null> {
    let delta = text;
    if (mode !== "chunk") {
      if (this.#hasPrefix(text)) {
        delta = text.slice(this.#length);
        // A verified duplicate can become the reference once another call
        // releases capacity, or after a run of explicit chunks.
        if (!delta && this.#digest) this.#cachePrefix(text, delta);
      } else if (mode === "snapshot" || this.#correcting) {
        this.#correcting = true;
        this.#reset();
      }
    }
    if (!delta) return null;
    const prior = this.#tracked;
    const wasInline = this.#length <= MAX_TRACKED_STREAM_CHARS;
    const length = this.#length + delta.length;
    const cumulative = mode !== "chunk" && text.length === length;
    if (length <= MAX_TRACKED_STREAM_CHARS) {
      this.#tracked = cumulative ? text : this.#tracked + delta;
    } else {
      const cached = this.#blocks.length || cumulative ? this.#cachePrefix(text, delta) : null;
      if (cached === null) this.#trackDigest(delta);
      else delta = cached;
    }
    this.#length = length;
    if (!this.#correcting) return delta;
    if (this.#length <= MAX_TRACKED_STREAM_CHARS) return null;
    // tool.done.output must fit one JS string. Never silently discard its prefix.
    if (this.#length > constants.MAX_STRING_LENGTH) throw new RangeError("ACP tool correction exceeds string capacity");
    if (wasInline) this.#pending = prior;
    if (this.#pending.length + delta.length <= MAX_TRACKED_STREAM_CHARS - STREAM_SUFFIX_CHARS) {
      // A small suffix sliced from a cumulative snapshot can pin the whole frame.
      this.#pending += this.#blocks.length ? delta : detached(delta);
      return null;
    }
    this.#writing = this.#spill(delta, wasInline);
    return this.#writing;
  }
}

function normalizePlanEntryStatus(raw: unknown): PlanEntry["status"] {
  const value = str(raw).trim().toLowerCase();
  if (value === "completed" || value === "done" || value === "finished") return "completed";
  if (value === "in_progress" || value === "in-progress" || value === "active" || value === "running") {
    return "in_progress";
  }
  return "pending";
}

function parseMarkdownChecklist(markdown: string): PlanEntry[] {
  const lines = markdown.split(/\r?\n/);
  const checkedEntries: PlanEntry[] = [];
  const plainListEntries: PlanEntry[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const checkboxMatch = /^(?:[-*+]|\d+\.)\s+\[([^\]]*)\]\s+(.+)$/.exec(line);
    if (checkboxMatch?.[2]) {
      const marker = (checkboxMatch[1] ?? "").trim().toLowerCase();
      const status: PlanEntry["status"] =
        marker === "x"
          ? "completed"
          : marker === "-" || marker === "~" || marker === "/" || marker === ">"
            ? "in_progress"
            : "pending";
      const text = checkboxMatch[2].trim();
      if (text) checkedEntries.push({ text, status });
      continue;
    }
    const listMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (listMatch?.[1]) {
      const text = listMatch[1].trim();
      if (text) plainListEntries.push({ text, status: "pending" });
    }
  }
  if (checkedEntries.length > 0) return checkedEntries;
  if (plainListEntries.length > 0) return plainListEntries;
  const fallback = lines.map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
  return fallback ? [{ text: fallback.slice(0, 240), status: "in_progress" }] : [];
}

/**
 * Parses an ACP v1 `plan_update` payload supporting structured `items` (`entries` / `items`),
 * `markdown` checklists (`content`), and `file` URI references (`uri`).
 */
export function parseAcpPlanUpdate(rawPlan: unknown): PlanEntry[] | null {
  const plan = obj(rawPlan);
  if (Object.keys(plan).length === 0) return null;

  const type = str(plan.type).trim().toLowerCase();
  const rawItems = Array.isArray(plan.entries) ? plan.entries : Array.isArray(plan.items) ? plan.items : null;

  if (type === "items" || rawItems !== null) {
    return (rawItems ?? [])
      .map((raw): PlanEntry | null => {
        const entry = obj(raw);
        const text = (str(entry.content) || str(entry.text) || str(entry.title)).trim();
        if (!text) return null;
        return { text, status: normalizePlanEntryStatus(entry.status) };
      })
      .filter((entry): entry is PlanEntry => entry !== null);
  }

  if (type === "markdown" || typeof plan.content === "string") {
    const content = str(plan.content);
    return parseMarkdownChecklist(content);
  }

  if (type === "file" || typeof plan.uri === "string") {
    const uri = str(plan.uri).trim();
    if (!uri) return [];
    const display = uri.startsWith("file://") ? uri.slice("file://".length) : uri;
    return [{ text: `Plan: ${display}`, status: "in_progress" }];
  }

  return null;
}
