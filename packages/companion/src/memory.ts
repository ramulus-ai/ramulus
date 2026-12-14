// Three-tier Companion memory helpers (browser-safe; zero node:* imports):
// - L1 Hot (`MEMORY.md`, <= 4096 bytes), L2 Warm (`memory/<topic>.md`, <= 16384 bytes), L3 Cold (`memory/.archive/YYYY-MM.md`)
// - Markdown line parser & serializer with HTML metadata comments
// - Secret / credential scanner (regex + Shannon entropy)
// - Write gate with Jaccard trigram/token supersede
// - Stage 1 deterministic sweep (0 LLM cost)
import type { CompanionMemoryConfidence, CompanionMemoryEntry, CompanionMemoryImportance, CompanionMemoryTier } from "@ramulus/core";
import { utf8ByteLength } from "./workspace-files.ts";

export const COMPANION_HOT_MEMORY_MAX_BYTES = 4096;
export const COMPANION_WARM_MEMORY_MAX_BYTES = 16_384;
export const COMPANION_MEMORY_STALE_DAYS = 90;
export const COMPANION_MEMORY_SUPERSEDE_THRESHOLD = 0.72;

const UNSAFE_SEGMENT = /(?:^|\/)\.\.(?:\/|$)|[<>:"|?*\0\\]/;

/**
 * Normalizes a topic name or memory path into `memory/<slug>.md`.
 * Rejects traversal, nested subdirectories and empty stems.
 */
export function normalizeMemoryPath(input: string): string | null {
  const trimmed = input.trim().replace(/^\/+/, "");
  if (!trimmed || UNSAFE_SEGMENT.test(trimmed)) return null;
  const withoutPrefix = trimmed.startsWith("memory/") ? trimmed.slice("memory/".length) : trimmed;
  if (!withoutPrefix || withoutPrefix.includes("/")) return null;
  const stem = withoutPrefix.replace(/\.md$/i, "").trim();
  if (!stem || stem === "." || stem === "..") return null;
  const clean = stem.replace(/\s+/g, "-");
  return `memory/${clean}.md`;
}

/** Normalizes any 3-tier memory file path (`MEMORY.md`, `memory/<topic>.md`, `memory/.archive/YYYY-MM.md`). */
export function normalizeMemoryFilePath(input: string): string | null {
  const trimmed = input.trim().replace(/^\/+/, "");
  if (!trimmed || UNSAFE_SEGMENT.test(trimmed)) return null;
  if (trimmed.toUpperCase() === "MEMORY.MD") return "MEMORY.md";
  const archiveMatch = /^memory\/\.archive\/(\d{4}-\d{2})(?:\.md)?$/i.exec(trimmed);
  if (archiveMatch?.[1]) return `memory/.archive/${archiveMatch[1]}.md`;
  return normalizeMemoryPath(trimmed);
}

export function memoryTitleFromContent(path: string, content: string): string {
  const heading = /^#\s+(.+?)\s*$/m.exec(content)?.[1]?.trim();
  if (heading) return heading;
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.md$/i, "");
}

// ── Secret & Credential Scanner ───────────────────────────────────────────────

const KNOWN_SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "aws_access_key", regex: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "openai_key", regex: /(?<![A-Za-z0-9])sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "anthropic_key", regex: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { label: "github_token", regex: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: "slack_token", regex: /(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { label: "google_api_key", regex: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}\b/ },
  { label: "stripe_key", regex: /(?<![A-Za-z0-9])[rs]k_(?:live|test)_[0-9a-zA-Z]{16,}\b/ },
  { label: "bearer_token", regex: /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9._~+/=-])/i },
  {
    label: "jwt",
    regex: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*(?![A-Za-z0-9_-])/,
  },
  { label: "pem_private_key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: "url_embedded_creds", regex: /\bhttps?:\/\/[^\s:/@]+:[^\s/@]+@[^\s/]+/i },
];

const SENSITIVE_LABEL_RE =
  /(?:(?<![A-Za-z0-9])(?:[a-z0-9]+[_-])?key(?![A-Za-z0-9])|secret|token|password|passwd|pwd|cookie|authorization|auth[_-]?header|credential|密钥|密码|令牌|口令)/i;

const MULTI_SEGMENT_PATH_RE = /^\/?[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/;

export function shannonEntropy(value: string): number {
  if (!value.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = value.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export type SecretScanResult = { ok: true } | { ok: false; code: "secret_rejected"; reason: string; matches: string[] };

export function scanMemorySecrets(text: string): SecretScanResult {
  const matches: string[] = [];
  for (const { label, regex } of KNOWN_SECRET_PATTERNS) {
    if (regex.test(text)) {
      matches.push(label);
    }
  }
  // High-entropy token (>= 20 chars, >= 3.8 Shannon bits/char, including dot-separated tokens) near sensitive labels
  const candidateRe = /[A-Za-z0-9+/=_.-]{20,}/g;
  for (const match of text.matchAll(candidateRe)) {
    const token = match[0];
    if (token.includes("/") && MULTI_SEGMENT_PATH_RE.test(token)) continue;
    const idx = match.index ?? 0;
    const contextStart = Math.max(0, idx - 48);
    const contextEnd = Math.min(text.length, idx + token.length + 24);
    const windowText = text.slice(contextStart, contextEnd);
    if (SENSITIVE_LABEL_RE.test(windowText) && shannonEntropy(token) >= 3.8) {
      if (!matches.includes("high_entropy_secret")) matches.push("high_entropy_secret");
    }
  }
  if (matches.length > 0) {
    return {
      ok: false,
      code: "secret_rejected",
      reason: `Refused to store sensitive credential or high-entropy secret (${matches.join(", ")}).`,
      matches,
    };
  }
  return { ok: true };
}

// ── Entry Parsing & Serialization ─────────────────────────────────────────────

const META_COMMENT_RE = /<!--\s*([^>]*?)\s*-->\s*$/;
const ENTRY_LINE_RE = /^[-*]\s+(?:\[([^\]]+)\]\s+)?(.+?)\s*(?:<!--\s*([^>]*?)\s*-->)?\s*$/;

function parseCommentMeta(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const tokenRe = /([a-zA-Z_]+):\s*([^\s]+)/g;
  for (const m of raw.matchAll(tokenRe)) {
    if (m[1] && m[2]) out[m[1]] = m[2];
  }
  return out;
}

function inferTierFromPath(filePath: string): CompanionMemoryTier {
  if (filePath === "MEMORY.md") return "hot";
  if (filePath.startsWith("memory/.archive/")) return "archive";
  return "warm";
}

function inferTopicFromPath(filePath: string): string {
  if (filePath === "MEMORY.md") return "core";
  const base = filePath.split("/").pop() ?? filePath;
  return base.replace(/\.md$/i, "") || "general";
}

export function formatMemoryEntryLine(entry: CompanionMemoryEntry): string {
  const metaParts = [
    `id: ${entry.id}`,
    `imp: ${entry.importance}`,
    `conf: ${entry.confidence}`,
    `created: ${entry.createdDate}`,
    `used: ${entry.usedDate}`,
    `hits: ${entry.hits}`,
  ];
  if (entry.expiresDate) metaParts.push(`expires: ${entry.expiresDate}`);
  if (entry.pinned) metaParts.push("pinned: true");
  const topicLabel = entry.topic.trim() || "general";
  return `- [${topicLabel}] ${entry.text.trim()} <!-- ${metaParts.join(" ")} -->`;
}

export function parseMemoryMarkdown(
  filePath: string,
  markdown: string,
  tierOverride?: CompanionMemoryTier,
): CompanionMemoryEntry[] {
  const tier = tierOverride ?? inferTierFromPath(filePath);
  const defaultTopic = inferTopicFromPath(filePath);
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const entries: CompanionMemoryEntry[] = [];
  let seq = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("- ") && !trimmed.startsWith("* ")) continue;
    const match = ENTRY_LINE_RE.exec(trimmed);
    if (!match) continue;
    const bracketTopic = match[1]?.trim();
    let text = match[2]?.trim() ?? "";
    const commentRaw = match[3] ?? "";
    if (!commentRaw) {
      const trailing = META_COMMENT_RE.exec(text);
      if (trailing) {
        text = text.slice(0, trailing.index).trim();
      }
    }
    if (!text) continue;
    const meta = parseCommentMeta(commentRaw);
    seq += 1;
    const id = meta.id && /^mem_[a-zA-Z0-9_-]{4,32}$/.test(meta.id) ? meta.id : `mem_parsed_${seq}`;
    const imp = (["critical", "high", "normal", "ephemeral"] as const).includes(meta.imp as CompanionMemoryImportance)
      ? (meta.imp as CompanionMemoryImportance)
      : "normal";
    const conf = (["user_confirmed", "observed", "inferred"] as const).includes(meta.conf as CompanionMemoryConfidence)
      ? (meta.conf as CompanionMemoryConfidence)
      : "observed";
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const createdDate = meta.created && dateRe.test(meta.created) ? meta.created : "1970-01-01";
    const usedDate = meta.used && dateRe.test(meta.used) ? meta.used : createdDate;
    const hits = meta.hits && /^\d+$/.test(meta.hits) ? Number.parseInt(meta.hits, 10) : 0;
    const expiresDate = meta.expires && dateRe.test(meta.expires) ? meta.expires : null;
    const pinned = meta.pinned === "true";

    entries.push({
      id,
      tier,
      filePath,
      topic: bracketTopic || defaultTopic,
      text,
      importance: imp,
      confidence: conf,
      createdDate,
      usedDate,
      hits,
      ...(expiresDate ? { expiresDate } : {}),
      pinned,
    });
  }
  return entries;
}

export function renderMemoryMarkdown(entries: readonly CompanionMemoryEntry[], heading?: string): string {
  const title = heading?.trim() ? `# ${heading.trim()}\n\n` : "";
  const body = entries.map(formatMemoryEntryLine).join("\n");
  return body ? `${title}${body}\n` : `${title}`;
}

// ── Trigram / Token Jaccard Similarity & Write Gate ───────────────────────────

function normalizeForSimilarity(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildFeatureSet(text: string): Set<string> {
  const norm = normalizeForSimilarity(text);
  const features = new Set<string>();
  if (!norm) return features;
  for (const token of norm.split(" ")) {
    if (token) features.add(`w:${token}`);
  }
  const compact = norm.replace(/\s+/g, "");
  if (compact.length < 3) {
    features.add(`g:${compact}`);
  } else {
    for (let i = 0; i <= compact.length - 3; i++) {
      features.add(`g:${compact.slice(i, i + 3)}`);
    }
  }
  return features;
}

function featureSetSimilarity(setA: Set<string>, setB: Set<string>): number {
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function memorySimilarity(a: string, b: string): number {
  return featureSetSimilarity(buildFeatureSet(a), buildFeatureSet(b));
}

export interface UpsertMemoryInput {
  existing: readonly CompanionMemoryEntry[];
  newEntry: CompanionMemoryEntry;
  supersedes?: string | null;
  today: string;
  hotMaxBytes?: number;
  similarityThreshold?: number;
}

export type UpsertMemoryResult =
  | {
      ok: true;
      entries: CompanionMemoryEntry[];
      upserted: CompanionMemoryEntry;
      supersededId: string | null;
    }
  | {
      ok: false;
      code: "secret_rejected" | "hot_budget_exceeded";
      reason: string;
      usedBytes?: number;
      limitBytes?: number;
    };

export function upsertMemoryEntry(input: UpsertMemoryInput): UpsertMemoryResult {
  const scan = scanMemorySecrets(input.newEntry.text);
  if (!scan.ok) {
    return { ok: false, code: "secret_rejected", reason: scan.reason };
  }

  const threshold = input.similarityThreshold ?? COMPANION_MEMORY_SUPERSEDE_THRESHOLD;
  const list = [...input.existing];
  let matchIdx = -1;

  if (input.supersedes) {
    matchIdx = list.findIndex((e) => e.id === input.supersedes);
  }
  if (matchIdx === -1) {
    const newTopicLower = input.newEntry.topic.toLowerCase();
    const newFeatures = buildFeatureSet(input.newEntry.text);
    let bestScore = 0;
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      if (!cur) continue;
      if (cur.topic.toLowerCase() !== newTopicLower) continue;
      const score = featureSetSimilarity(buildFeatureSet(cur.text), newFeatures);
      if (score >= threshold && score > bestScore) {
        bestScore = score;
        matchIdx = i;
      }
    }
  }

  let supersededId: string | null = null;
  let finalEntry: CompanionMemoryEntry;
  if (matchIdx >= 0) {
    const prev = list[matchIdx] as CompanionMemoryEntry;
    supersededId = prev.id;
    finalEntry = {
      ...input.newEntry,
      id: prev.id,
      createdDate: prev.createdDate,
      usedDate: input.today,
      hits: prev.hits + 1,
      pinned: input.newEntry.pinned || prev.pinned,
    };
    list[matchIdx] = finalEntry;
  } else {
    finalEntry = {
      ...input.newEntry,
      usedDate: input.newEntry.usedDate || input.today,
    };
    list.push(finalEntry);
  }

  if (finalEntry.tier === "hot") {
    const hotLimit = input.hotMaxBytes ?? COMPANION_HOT_MEMORY_MAX_BYTES;
    const hotEntries = list.filter((e) => e.tier === "hot");
    const hotBytes = utf8ByteLength(renderMemoryMarkdown(hotEntries, "Memory"));
    if (hotBytes > hotLimit) {
      return {
        ok: false,
        code: "hot_budget_exceeded",
        reason: `Hot memory MEMORY.md exceeds ${hotLimit} bytes (${hotBytes} bytes).`,
        usedBytes: hotBytes,
        limitBytes: hotLimit,
      };
    }
  }

  return { ok: true, entries: list, upserted: finalEntry, supersededId };
}

// ── Stage 1 Deterministic Memory Sweep ────────────────────────────────────────

function parseIsoDayMs(yyyyMmDd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(yyyyMmDd);
  if (!m) return Number.NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function daysBetweenIsoDates(fromDate: string, toDate: string): number {
  const fromMs = parseIsoDayMs(fromDate);
  const toMs = parseIsoDayMs(toDate);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  return Math.floor((toMs - fromMs) / 86_400_000);
}

export interface DeterministicSweepResult {
  kept: CompanionMemoryEntry[];
  archived: CompanionMemoryEntry[];
  archiveRelPath: string;
}

/**
 * Stage 1 zero-LLM-cost sweep:
 * Archives expired `ephemeral` entries (`expiresDate < today`) and
 * `normal` entries with `hits === 0` and `(today - usedDate) > 90 days` (unless pinned).
 */
export function runDeterministicMemorySweep(
  entries: readonly CompanionMemoryEntry[],
  today: string,
  staleDays = COMPANION_MEMORY_STALE_DAYS,
): DeterministicSweepResult {
  const month = /^\d{4}-\d{2}/.exec(today)?.[0] ?? "1970-01";
  const archiveRelPath = `memory/.archive/${month}.md`;
  const kept: CompanionMemoryEntry[] = [];
  const archived: CompanionMemoryEntry[] = [];

  for (const entry of entries) {
    if (entry.tier === "archive") {
      kept.push(entry);
      continue;
    }
    if (entry.pinned) {
      kept.push(entry);
      continue;
    }
    const expiredEphemeral =
      entry.importance === "ephemeral" && typeof entry.expiresDate === "string" && entry.expiresDate < today;
    const staleZeroHitNormal =
      entry.importance === "normal" && entry.hits === 0 && daysBetweenIsoDates(entry.usedDate, today) > staleDays;

    if (expiredEphemeral || staleZeroHitNormal) {
      archived.push({ ...entry, tier: "archive", filePath: archiveRelPath });
    } else {
      kept.push(entry);
    }
  }

  return { kept, archived, archiveRelPath };
}
