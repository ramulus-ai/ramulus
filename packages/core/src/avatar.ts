// Visual identity contracts and pure GitHub / monogram resolution rules for Projects and Workspaces/Worktrees.
import { z } from "zod";

export const AVATAR_TONES = ["jade", "amber", "rose", "iris", "slate", "sage", "copper", "ink"] as const;
export type ConcreteAvatarTone = (typeof AVATAR_TONES)[number];

export const AvatarTone = z.enum(["auto", ...AVATAR_TONES]);
export type AvatarTone = z.infer<typeof AvatarTone>;

export const AVATAR_ICONS = [
  "tree",
  "folder",
  "work",
  "home",
  "branch",
  "code",
  "term",
  "sparkles",
  "bolt",
  "globe",
  "server",
  "design",
  "wiki",
  "spec",
  "suites",
  "goal",
  "puzzle",
  "shield",
  "palette",
  "wrench",
  "diagram",
  "calendar",
  "camera",
  "monitor",
  "agent",
  "key",
  "target",
  "film",
] as const;
export const AvatarIconId = z.enum(AVATAR_ICONS);
export type AvatarIconId = z.infer<typeof AvatarIconId>;

export const GITHUB_OWNER_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const GITHUB_REPO_RE = /^[a-zA-Z0-9._-]{1,100}$/;
export const SAFE_AVATAR_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
export const MAX_AVATAR_DATA_URL_LENGTH = 160_000;

export const GitHubRepoRef = z.object({
  owner: z.string().regex(GITHUB_OWNER_RE),
  repo: z.string().min(1).max(100),
  host: z.string().min(1).max(120).default("github.com"),
});
export type GitHubRepoRef = z.infer<typeof GitHubRepoRef>;

const SafeAvatarDataUrl = z
  .string()
  .max(MAX_AVATAR_DATA_URL_LENGTH)
  .refine((value) => SAFE_AVATAR_IMAGE_DATA_URL_RE.test(value), "仅支持 PNG、JPEG、WebP 或 GIF 图片");

export const EntityAvatar = z.discriminatedUnion("kind", [
  /** Default mode: auto-resolve GitHub avatar when available, falling back cleanly to a 2-character monogram. */
  z.object({
    kind: z.literal("auto"),
    tone: AvatarTone.optional(),
  }),
  /** Explicit GitHub user or organization avatar (e.g. `vercel` or `vercel/next.js`). */
  z.object({
    kind: z.literal("github"),
    owner: z.string().regex(GITHUB_OWNER_RE),
    repo: z.string().min(1).max(100).nullable().optional(),
    /** Optional cached raster data URL snapshot for instant offline / cross-Host rendering. */
    imageDataUrl: SafeAvatarDataUrl.nullable().optional(),
    tone: AvatarTone.optional(),
  }),
  /** 1–2 character monogram badge with curated warm tone. */
  z.object({
    kind: z.literal("monogram"),
    text: z.string().trim().min(1).max(12),
    tone: AvatarTone.default("auto"),
  }),
  /** Curated vector stroke icon with curated warm tone. */
  z.object({
    kind: z.literal("icon"),
    icon: AvatarIconId,
    tone: AvatarTone.default("auto"),
  }),
  /** Emoji mark with subtle tinted backdrop. */
  z.object({
    kind: z.literal("emoji"),
    emoji: z.string().trim().min(1).max(16),
    tone: AvatarTone.default("auto"),
  }),
  /** Custom uploaded square avatar raster data URL. */
  z.object({
    kind: z.literal("image"),
    dataUrl: SafeAvatarDataUrl,
  }),
]);
export type EntityAvatar = z.infer<typeof EntityAvatar>;

const RESERVED_GITHUB_PATHS = new Set([
  "about",
  "account",
  "apps",
  "collections",
  "contact",
  "customer-stories",
  "enterprise",
  "events",
  "explore",
  "features",
  "issues",
  "join",
  "login",
  "logout",
  "marketplace",
  "new",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "pulls",
  "search",
  "security",
  "session",
  "settings",
  "signup",
  "site",
  "sponsors",
  "stars",
  "team",
  "topics",
  "trending",
]);

export function isValidGitHubOwner(owner: string): boolean {
  const trimmed = owner.trim();
  if (!GITHUB_OWNER_RE.test(trimmed)) return false;
  return !RESERVED_GITHUB_PATHS.has(trimmed.toLowerCase());
}

function cleanRepoSegment(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\.git$/i, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  return GITHUB_REPO_RE.test(cleaned) ? cleaned : null;
}

export interface ParsedGitHubRef {
  owner: string;
  repo: string | null;
  host: string;
}

/**
 * Parses a GitHub URL, SSH remote, `github.com/owner/repo`, `owner/repo`, `@owner`, or plain `owner` login.
 * Pass `requireRepoOrHost: true` when parsing untrusted/ambiguous metadata like `Project.groupKey`.
 */
export function parseGitHubUrlOrRef(
  rawInput: string,
  options?: { requireRepoOrHost?: boolean },
): ParsedGitHubRef | null {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 512) return null;

  // 1. SCP-style SSH remote: git@github.com:owner/repo.git (or custom user@github.com:...)
  const scpMatch = /^[^@\s/:]+@(?:www\.)?github\.com:([^/\s?#]+)(?:\/([^/\s?#]+))?/i.exec(trimmed);
  if (scpMatch) {
    const owner = scpMatch[1] ?? "";
    if (!isValidGitHubOwner(owner)) return null;
    const repo = cleanRepoSegment(scpMatch[2]);
    if (options?.requireRepoOrHost && !repo) return null;
    return { owner, repo, host: "github.com" };
  }

  // 2. Full URL: https://github.com/owner[/repo], ssh://git@github.com/owner/repo, git://github.com/owner/repo
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      if (host !== "github.com") return null;
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length === 0) return null;
      if (parts[0]?.toLowerCase() === "orgs" && parts[1]) {
        const org = parts[1];
        if (!isValidGitHubOwner(org)) return null;
        return { owner: org, repo: null, host: "github.com" };
      }
      const owner = parts[0] ?? "";
      if (!isValidGitHubOwner(owner)) return null;
      const repo = cleanRepoSegment(parts[1]);
      return { owner, repo, host: "github.com" };
    } catch {
      return null;
    }
  }

  // 3. Bare host prefix: github.com/owner[/repo]
  const hostPrefix = /^(?:www\.)?github\.com\/([^/\s?#]+)(?:\/([^/\s?#]+))?/i.exec(trimmed);
  if (hostPrefix) {
    const owner = hostPrefix[1] ?? "";
    if (!isValidGitHubOwner(owner)) return null;
    const repo = cleanRepoSegment(hostPrefix[2]);
    return { owner, repo, host: "github.com" };
  }

  // Reject other domain-like inputs (e.g. gitlab.com/owner/repo)
  if (/^[a-z0-9.-]+\.[a-z]{2,}\//i.test(trimmed)) return null;

  // 4. Shorthand: owner/repo
  const slashMatch = /^@?([^/\s]+)\/([^/\s]+)$/.exec(trimmed);
  if (slashMatch) {
    const owner = slashMatch[1] ?? "";
    const repo = cleanRepoSegment(slashMatch[2]);
    if (!isValidGitHubOwner(owner) || !repo) return null;
    return { owner, repo, host: "github.com" };
  }

  if (options?.requireRepoOrHost) return null;

  // 5. Shorthand: @owner or owner
  const plainOwner = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (isValidGitHubOwner(plainOwner)) {
    return { owner: plainOwner, repo: null, host: "github.com" };
  }

  return null;
}

/**
 * Extracts a GitHub repository reference from a `.git/config` file.
 * Prefers `origin`, then `upstream`, then the first GitHub remote found.
 */
export function parseGitConfigGitHub(configText: string): GitHubRepoRef | null {
  if (!configText) return null;
  let currentRemote: string | null = null;
  const remotes = new Map<string, string[]>();

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const m = /^\[remote\s+"([^"]+)"\]/i.exec(line);
      currentRemote = m?.[1] ?? null;
      continue;
    }
    if (!currentRemote) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (key !== "url") continue;
    const value = line.slice(eq + 1).trim();
    if (!value) continue;
    const list = remotes.get(currentRemote) ?? [];
    list.push(value);
    remotes.set(currentRemote, list);
  }

  const orderedNames = [
    ...(remotes.has("origin") ? ["origin"] : []),
    ...(remotes.has("upstream") ? ["upstream"] : []),
    ...[...remotes.keys()].filter((name) => name !== "origin" && name !== "upstream"),
  ];

  for (const name of orderedNames) {
    for (const url of remotes.get(name) ?? []) {
      const parsed = parseGitHubUrlOrRef(url, { requireRepoOrHost: true });
      if (parsed?.owner && parsed.repo) {
        return { owner: parsed.owner, repo: parsed.repo, host: parsed.host };
      }
    }
  }
  return null;
}

/** Resolves the automatic GitHub repository/owner for a Project from its workspaces or `groupKey`. */
export function resolveProjectGitHub(
  project: { id: string; groupKey?: string | null | undefined; avatar?: EntityAvatar | null | undefined },
  workspaces: readonly {
    projectId: string;
    archived?: boolean | undefined;
    primary?: boolean | undefined;
    git?: { github?: GitHubRepoRef | null | undefined } | null | undefined;
  }[],
): GitHubRepoRef | null {
  const candidates = workspaces.filter((w) => w.projectId === project.id && !w.archived && w.git?.github);
  const primary = candidates.find((w) => w.primary) ?? candidates[0];
  if (primary?.git?.github) return primary.git.github;

  if (project.groupKey) {
    const parsed = parseGitHubUrlOrRef(project.groupKey, { requireRepoOrHost: true });
    if (parsed?.owner) {
      return { owner: parsed.owner, repo: parsed.repo ?? parsed.owner, host: parsed.host };
    }
  }
  return null;
}

const BRANCH_PREFIX_RE =
  /^(?:feat|feature|fix|bugfix|hotfix|chore|docs|doc|refactor|perf|test|tests|ci|build|release|wip|exp|experiment|dev|ops|style)\//i;

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

function segmentGraphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return [...seg.segment(text)].map((s) => s.segment);
  }
  return Array.from(text);
}

/** Normalizes user-entered monogram text to at most 2 grapheme clusters, uppercasing ASCII letters. */
export function normalizeMonogramInput(raw: string): string {
  const compact = raw.replace(/\s+/g, "").trim();
  if (!compact) return "";
  const graphemes = segmentGraphemes(compact).slice(0, 2);
  return graphemes.map((g) => (/^[a-z]+$/.test(g) ? g.toUpperCase() : g)).join("");
}

function splitCamelTokens(token: string): string[] {
  return token
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(" ")
    .filter(Boolean);
}

/**
 * Derives a crisp, recognizable 1–2 character monogram from a Project, Workspace, or Git Worktree name.
 * Handles English words, kebab/snake/dot separators, camelCase, Git branch prefixes (`feat/auth-flow` -> `AF`),
 * and CJK titles (`长文写作` -> `长文`).
 */
export function deriveMonogram(name: string, options?: { isBranch?: boolean }): string {
  let clean = name.trim();
  if (!clean) return "··";

  if (options?.isBranch || clean.includes("/")) {
    const stripped = clean.replace(BRANCH_PREFIX_RE, "").trim();
    if (stripped) clean = stripped;
  }

  // Split by common separators
  const rawTokens = clean
    .split(/[\s/_.\-:@]+/)
    .flatMap(splitCamelTokens)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && LETTER_OR_DIGIT_RE.test(t));

  if (rawTokens.length === 0) {
    const fallback = segmentGraphemes(clean.replace(/\s+/g, "")).slice(0, 2);
    return fallback.length ? fallback.join("").toUpperCase() : "··";
  }

  // If the first meaningful token starts with CJK, take the first 2 meaningful graphemes (e.g. "长文写作" -> "长文")
  const firstToken = rawTokens[0] ?? "";
  if (CJK_CHAR_RE.test(firstToken)) {
    const chars = segmentGraphemes(clean.replace(/[\s/_.\-:@]+/g, "")).filter((c) => LETTER_OR_DIGIT_RE.test(c));
    return chars
      .slice(0, 2)
      .map((c) => (/^[a-z]+$/.test(c) ? c.toUpperCase() : c))
      .join("");
  }

  // Multiple tokens: first grapheme of first two meaningful tokens (e.g. "skill-cli" -> "SC", "Ramulus UI" -> "RU")
  if (rawTokens.length >= 2) {
    const a = segmentGraphemes(rawTokens[0] ?? "")[0] ?? "";
    const b = segmentGraphemes(rawTokens[1] ?? "")[0] ?? "";
    return `${a}${b}`.toUpperCase();
  }

  // Single token: first 2 graphemes (e.g. "ramulus" -> "RA", "main" -> "MA")
  const single = segmentGraphemes(firstToken).filter((c) => LETTER_OR_DIGIT_RE.test(c));
  return single.slice(0, 2).join("").toUpperCase() || "··";
}

/** Produces 3–4 tasteful 2-character monogram suggestions for the Identity Picker UI. */
export function suggestMonograms(name: string, options?: { isBranch?: boolean }): string[] {
  const out: string[] = [];
  const push = (candidate: string) => {
    const norm = normalizeMonogramInput(candidate);
    if (norm && !out.includes(norm)) out.push(norm);
  };

  push(deriveMonogram(name, options));

  const trimmed = name.trim();
  if (trimmed) {
    const stripped = trimmed.replace(BRANCH_PREFIX_RE, "").trim() || trimmed;
    const tokens = stripped
      .split(/[\s/_.\-:@]+/)
      .flatMap(splitCamelTokens)
      .filter((t) => LETTER_OR_DIGIT_RE.test(t));

    if (tokens.length >= 1) {
      const first = segmentGraphemes(tokens[0] ?? "").filter((c) => LETTER_OR_DIGIT_RE.test(c));
      if (first.length >= 2) push(`${first[0]}${first[1]}`);
      if (first.length >= 3) push(`${first[0]}${first[2]}`);
      if (first.length >= 1) push(first[0] ?? "");
    }
    if (tokens.length >= 2) {
      const first = segmentGraphemes(tokens[0] ?? "")[0] ?? "";
      const last = segmentGraphemes(tokens[tokens.length - 1] ?? "")[0] ?? "";
      if (first && last) push(`${first}${last}`);
    }
    if (trimmed !== stripped) {
      push(deriveMonogram(trimmed, { isBranch: false }));
    }
  }

  return out.slice(0, 4);
}

const AUTO_AVATAR_TONES: readonly ConcreteAvatarTone[] = ["jade", "amber", "rose", "iris", "slate", "sage", "copper"];

/** Deterministic warm chromatic tone derived from any stable entity seed (name, repoKey, or ID). */
export function deterministicTone(seed: string): ConcreteAvatarTone {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % AUTO_AVATAR_TONES.length;
  return AUTO_AVATAR_TONES[index] ?? "jade";
}

export function resolveAvatarTone(tone: AvatarTone | undefined | null, seed: string): ConcreteAvatarTone {
  if (!tone || tone === "auto") return deterministicTone(seed);
  return tone;
}
