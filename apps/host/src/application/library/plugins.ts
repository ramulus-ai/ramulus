// Claude Code / Codex / Pi Plugin Bundle importer & lifecycle manager.
// Probes `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json`,
// and Pi `package.json` (`pi` object), expands contents into `pluginBundle`-tagged Library entries,
// resolves `${CLAUDE_PLUGIN_ROOT}` & `${CLAUDE_PLUGIN_DATA}`, and detects Claude native double-loading.
import { execFile } from "node:child_process";
import { type Dirent, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { detectInstalledExecutor, NATIVE_SYNC_SPECS } from "@ramulus/agents";
import {
  type ExecutorId,
  type LibraryAsset,
  LibraryAssets,
  type LibraryHook,
  type LibraryMcp,
  type LibraryPluginCandidate,
  type LibraryPluginCounts,
  LibraryPluginEntry,
  type LibraryPluginFormat,
  type LibraryPluginProbeResult,
  type LibraryTarget,
  libraryAssetKey,
  libraryHookEventFromNative,
  type MarketPluginItem,
  normalizeGitCloneInput,
  type PluginChange,
  type PluginComponent,
  type PluginImpact,
} from "@ramulus/core";
import { parseFrontmatter } from "@ramulus/profile";
import { expandHomePath } from "../../util/paths.ts";
import type { GitCloneTracker } from "../../workspace/git-clone.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore, GitCloneRunner } from "../ports.ts";
import { inspectCommands } from "./plugin-commands.ts";
import { containedPluginPath, pluginTree, resourceDigest } from "./plugin-files.ts";
import { type BundleContribution, BundleInstallations } from "./plugin-installations.ts";
import { extractSkillMetadataFromDir, type SkillStoreService } from "./skill-store.ts";

const execFileAsync = promisify(execFile);
const PLUGIN_PROBE_CACHE_TTL_MS = 15 * 60_000;
const MAX_PLUGIN_PROBE_CACHE_ENTRIES = 12;

interface PluginProbeCacheEntry {
  dir: string;
  repo: string | null;
  ref: string | null;
  commit: string | null;
  subpath: string;
  expiresAt: number;
}

const CURATED_MARKET_PLUGINS: readonly Omit<MarketPluginItem, "installed">[] = [
  {
    id: "claude:agent-sdk-dev",
    name: "agent-sdk-dev",
    title: "Agent SDK Dev (Anthropic)",
    description: "Development kit for working with the Claude Agent SDK",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "agents"],
  },
  {
    id: "claude:frontend-design",
    name: "frontend-design",
    title: "Frontend Design (Anthropic)",
    description: "Official Anthropic Claude Code plugin for distinctive, high-craft web interfaces",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "design", "ui"],
  },
  {
    id: "claude:feature-dev",
    name: "feature-dev",
    title: "Feature Dev (Anthropic)",
    description:
      "A guided feature development workflow with codebase exploration, architecture design, and quality review",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "workflow"],
  },
  {
    id: "claude:code-review",
    name: "code-review",
    title: "Code Review (Anthropic)",
    description: "Structured pull-request and diff review skills, hooks, and review subagents",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "git"],
  },
  {
    id: "claude:commit-commands",
    name: "commit-commands",
    title: "Commit Commands (Anthropic)",
    description: "Commands for common Git commit, push, and pull-request workflows",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "git", "workflow"],
  },
  {
    id: "claude:hookify",
    name: "hookify",
    title: "Hookify (Anthropic)",
    description: "Create custom Claude Code hooks from conversation patterns or explicit rules",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "hooks", "automation"],
  },
  {
    id: "claude:plugin-dev",
    name: "plugin-dev",
    title: "Plugin Dev (Anthropic)",
    description: "Build and validate Claude Code plugins with guidance for hooks, MCP, commands, agents, and skills",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "plugins"],
  },
  {
    id: "claude:pr-review-toolkit",
    name: "pr-review-toolkit",
    title: "PR Review Toolkit (Anthropic)",
    description: "Specialized pull-request review agents for comments, tests, error handling, types, and code quality",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "pull-requests"],
  },
  {
    id: "claude:security-guidance",
    name: "security-guidance",
    title: "Security Guidance (Anthropic)",
    description: "Security review guidance for Claude-generated code, including injection, XSS, SSRF, and secrets",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "security", "review"],
  },
  {
    id: "claude:ralph-loop",
    name: "ralph-loop",
    title: "Ralph Loop (Anthropic)",
    description: "Iterative development loops that let Claude repeatedly inspect and improve the same task",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "workflow", "iteration"],
  },
  {
    id: "claude:github",
    name: "github",
    title: "GitHub (Anthropic)",
    description:
      "GitHub repository management through issues, pull requests, code review, search, and the official MCP server",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "github", "mcp"],
  },
  {
    id: "claude:playwright",
    name: "playwright",
    title: "Playwright (Anthropic)",
    description: "Browser automation and end-to-end testing through the Microsoft Playwright MCP server",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "testing", "browser"],
  },
  {
    id: "claude:superpowers",
    name: "superpowers",
    title: "Superpowers (obra)",
    description: "Complete TDD, debugging, brainstorming, planning, and code-review skill suite",
    format: "claude",
    source: "obra/superpowers",
    homepage: "https://github.com/obra/superpowers",
    tags: ["workflow", "tdd", "planning"],
  },
  {
    id: "claude:trailofbits-security",
    name: "trailofbits-skills",
    title: "Trail of Bits Security Plugins",
    description: "Security auditing, insecure-defaults, property-based testing, and static analysis plugins",
    format: "claude",
    source: "trailofbits/skills",
    homepage: "https://github.com/trailofbits/skills",
    tags: ["security", "audit", "testing"],
  },
];

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "plugin"
  );
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function expandPluginVars(text: string, pluginRoot: string, pluginData: string): string {
  const token = (k: string) => ["$", "{", k, "}"].join("");
  return text
    .replaceAll(token("CLAUDE_PLUGIN_ROOT"), pluginRoot)
    .replaceAll(token("CLAUDE_PLUGIN_DATA"), pluginData)
    .replaceAll(token("CODEX_PLUGIN_ROOT"), pluginRoot);
}

interface DetectedPlugin {
  name: string;
  title: string;
  description: string;
  format: LibraryPluginFormat;
  version: string | null;
  dir: string;
  subpath: string;
  counts: LibraryPluginCounts;
  components: PluginComponent[];
}

function parsePluginDir(dir: string, baseRoot: string): DetectedPlugin | null {
  const claudeManifest = readJsonSafe(join(dir, ".claude-plugin", "plugin.json"));
  const codexManifest = readJsonSafe(join(dir, ".codex-plugin", "plugin.json"));
  const pkgJson = readJsonSafe(join(dir, "package.json"));
  const piObj =
    pkgJson?.pi && typeof pkgJson.pi === "object" && !Array.isArray(pkgJson.pi)
      ? (pkgJson.pi as Record<string, unknown>)
      : null;

  let format: LibraryPluginFormat | null = null;
  let manifest: Record<string, unknown> | null = null;
  if (claudeManifest) {
    format = "claude";
    manifest = claudeManifest;
  } else if (codexManifest) {
    format = "codex";
    manifest = codexManifest;
  } else if (piObj && pkgJson) {
    format = "pi";
    manifest = pkgJson;
  } else {
    return null;
  }

  const rawName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : basename(dir);
  const name = sanitizeSlug(rawName.replace(/^@[^/]+\//, ""));
  const title =
    (typeof manifest.displayName === "string" && manifest.displayName.trim()) ||
    (typeof manifest.title === "string" && manifest.title.trim()) ||
    rawName;
  const description = typeof manifest.description === "string" ? manifest.description.trim() : "";
  const version = typeof manifest.version === "string" ? manifest.version.trim() : null;
  const subpath = relative(baseRoot, dir).split(sep).join("/");

  const extracted = extractPluginContents(dir, format, dir, dir);
  const { commands, components } = inspectCommands(dir, name, format, (text) => text);
  for (const skill of extracted.skills)
    components.push({ path: relative(dir, skill.dir).split(sep).join("/"), kind: "skill", state: "supported" });
  for (const item of extracted.mcps) components.push({ path: item.name, kind: "mcp", state: "supported" });
  for (const item of extracted.profiles) components.push({ path: item.name, kind: "profile", state: "supported" });
  for (const item of extracted.instructions)
    components.push({ path: item.name, kind: "instruction", state: "supported" });
  for (const item of extracted.hooks) components.push({ path: item.name, kind: "hook", state: "approval" });
  if (piObj)
    for (const key of ["extensions", "prompts", "themes"])
      if (piObj[key])
        components.push({ path: `pi.${key}`, kind: "extension", state: "unsupported", reason: "runtime" });
  if (manifest.commands && !commands.length && !components.some((c) => c.kind === "command"))
    components.push({ path: "commands", kind: "command", state: "unsupported", reason: "path" });
  return {
    name,
    title,
    description,
    format,
    version,
    dir,
    subpath,
    components,
    counts: {
      commands: commands.length,
      unsupported: components.filter((c) => c.state === "unsupported").length,
      skills: extracted.skills.length,
      mcp: extracted.mcps.length,
      hooks: extracted.hooks.length,
      profiles: extracted.profiles.length,
      instructions: extracted.instructions.length,
    },
  };
}

interface ExtractedPluginContents {
  skills: Array<{ name: string; dir: string }>;
  mcps: Array<{ name: string; server: LibraryMcp }>;
  hooks: Array<LibraryHook>;
  profiles: Array<{ name: string; description: string; text: string; model?: string; effort?: string }>;
  instructions: Array<{ name: string; text: string }>;
}

function findDirsWithSkillMd(root: string, maxDepth = 3): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length >= 64) return;
    if (existsSync(join(dir, "SKILL.md"))) {
      out.push(dir);
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
      visit(join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  return out.sort();
}

function extractPluginContents(
  dir: string,
  format: LibraryPluginFormat,
  pluginRoot: string,
  pluginData: string,
): ExtractedPluginContents {
  const skills: ExtractedPluginContents["skills"] = [];
  const mcps: ExtractedPluginContents["mcps"] = [];
  const hooks: ExtractedPluginContents["hooks"] = [];
  const profiles: ExtractedPluginContents["profiles"] = [];
  const instructions: ExtractedPluginContents["instructions"] = [];

  // 1. Skills
  const skillsRoot = join(dir, "skills");
  for (const sDir of findDirsWithSkillMd(skillsRoot)) {
    const meta = extractSkillMetadataFromDir(sDir, { name: sanitizeSlug(basename(sDir)) });
    skills.push({ name: meta.name, dir: sDir });
  }

  // 2. MCP servers (.mcp.json, mcp.json, or inline mcpServers in manifest)
  const mcpCandidates = [join(dir, ".mcp.json"), join(dir, "mcp.json")];
  const manifestPath =
    format === "claude"
      ? join(dir, ".claude-plugin", "plugin.json")
      : format === "codex"
        ? join(dir, ".codex-plugin", "plugin.json")
        : join(dir, "package.json");
  const manifestObj = readJsonSafe(manifestPath);
  const mcpMaps: Array<Record<string, unknown>> = [];
  if (manifestObj?.mcpServers && typeof manifestObj.mcpServers === "object" && !Array.isArray(manifestObj.mcpServers)) {
    mcpMaps.push(manifestObj.mcpServers as Record<string, unknown>);
  }
  for (const mcpFile of mcpCandidates) {
    const parsed = readJsonSafe(mcpFile);
    if (!parsed) continue;
    if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
      mcpMaps.push(parsed.mcpServers as Record<string, unknown>);
    } else {
      mcpMaps.push(parsed);
    }
  }
  const seenMcp = new Set<string>();
  for (const map of mcpMaps) {
    for (const [rawName, rawDef] of Object.entries(map)) {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      const slug = sanitizeSlug(rawName);
      if (seenMcp.has(slug)) continue;
      const def = rawDef as Record<string, unknown>;
      const url = typeof def.url === "string" ? expandPluginVars(def.url, pluginRoot, pluginData) : null;
      if (url && /^https?:\/\//i.test(url)) {
        seenMcp.add(slug);
        mcps.push({
          name: slug,
          server: {
            transport: def.type === "sse" ? "sse" : "http",
            url,
            bearerTokenEnv: null,
          },
        });
      } else if (typeof def.command === "string" && def.command.trim()) {
        seenMcp.add(slug);
        const command = expandPluginVars(def.command.trim(), pluginRoot, pluginData);
        const args = Array.isArray(def.args)
          ? def.args.map((a) => expandPluginVars(String(a), pluginRoot, pluginData))
          : [];
        const env: Array<{ name: string; variable: string }> = [];
        if (def.env && typeof def.env === "object" && !Array.isArray(def.env)) {
          for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
            const s = typeof v === "string" ? v.trim() : "";
            const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(s);
            if (m?.[1]) env.push({ name: k, variable: m[1] });
          }
        }
        mcps.push({ name: slug, server: { transport: "stdio", command, args, env } });
      }
    }
  }

  // 3. Hooks (hooks/hooks.json)
  const hooksJson = readJsonSafe(join(dir, "hooks", "hooks.json"));
  const hooksObj =
    hooksJson?.hooks && typeof hooksJson.hooks === "object" ? (hooksJson.hooks as Record<string, unknown>) : hooksJson;
  if (hooksObj && typeof hooksObj === "object") {
    let hookIdx = 0;
    for (const [nativeEvent, rawList] of Object.entries(hooksObj)) {
      if (!Array.isArray(rawList)) continue;
      const mappedEvent = libraryHookEventFromNative(format === "codex" ? "codex" : "claude", nativeEvent);
      if (!mappedEvent) continue;
      for (const item of rawList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const matcher = typeof rec.matcher === "string" ? rec.matcher.replace(/^\^\(|\)\$$/g, "") : "";
        const handlers = Array.isArray(rec.hooks) ? rec.hooks : [rec];
        for (const h of handlers) {
          if (!h || typeof h !== "object" || Array.isArray(h)) continue;
          const handler = h as Record<string, unknown>;
          if (typeof handler.command !== "string" || !handler.command.trim()) continue;
          hookIdx++;
          const command = expandPluginVars(handler.command.trim(), pluginRoot, pluginData);
          const timeout =
            typeof handler.timeout === "number" && handler.timeout > 0
              ? Math.min(3600, Math.round(handler.timeout))
              : 30;
          hooks.push({
            kind: "hook",
            name: `${basename(dir)} ${nativeEvent} #${hookIdx}`.slice(0, 100),
            event: mappedEvent,
            command,
            matcher: /^[\w.:-]+(?:\s*[,|]\s*[\w.:-]+)*$/.test(matcher) ? matcher : "",
            timeout,
          });
        }
      }
    }
  }

  // 4. Subagents (agents/*.md or agents/*.toml)
  const agentsDir = join(dir, "agents");
  if (existsSync(agentsDir)) {
    try {
      for (const f of readdirSync(agentsDir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        if (f.name.endsWith(".md")) {
          const raw = readFileSync(join(agentsDir, f.name), "utf8");
          const parsed = parseFrontmatter(raw);
          const name = sanitizeSlug(
            typeof parsed.data.name === "string" ? parsed.data.name : f.name.replace(/\.md$/, ""),
          );
          const desc =
            typeof parsed.data.description === "string" && parsed.data.description.trim()
              ? parsed.data.description.trim().slice(0, 256)
              : name;
          const body = parsed.body.trim() || raw.trim();
          const model = typeof parsed.data.model === "string" ? parsed.data.model.trim() : undefined;
          const effort = typeof parsed.data.effort === "string" ? parsed.data.effort.trim() : undefined;
          if (body)
            profiles.push({
              name,
              description: desc,
              text: body,
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            });
        } else if (f.name.endsWith(".toml")) {
          const raw = readFileSync(join(agentsDir, f.name), "utf8");
          const name = sanitizeSlug(f.name.replace(/\.toml$/, ""));
          const desc = /^\s*description\s*=\s*"([^"]+)"/m.exec(raw)?.[1] ?? name;
          const body = /developer_instructions\s*=\s*"""\n?([\s\S]*?)\n?"""/m.exec(raw)?.[1]?.trim() ?? "";
          if (body) profiles.push({ name, description: desc.slice(0, 256), text: body });
        }
      }
    } catch {
      // ignore
    }
  }

  // 5. Optional plugin instructions (AGENTS.md / CLAUDE.md inside plugin root when Pi or explicit)
  if (format === "pi") {
    for (const instrFile of ["AGENTS.md", "CLAUDE.md"]) {
      const full = join(dir, instrFile);
      if (existsSync(full)) {
        const text = readFileSync(full, "utf8").trim();
        if (text) instructions.push({ name: `${basename(dir)} instructions`, text: text.slice(0, 32_768) });
        break;
      }
    }
  }

  return { skills, mcps, hooks, profiles, instructions };
}

function contributions(contents: ExtractedPluginContents, dir: string): BundleContribution[] {
  const result: BundleContribution[] = [];
  for (const sk of contents.skills) {
    result.push({ key: `skill:${relative(dir, sk.dir).split(sep).join("/")}`, skillDir: sk.dir, name: sk.name });
  }
  for (const { name, server } of contents.mcps)
    result.push({ key: `mcp:${name}`, resource: { kind: "mcp", name, server } });
  for (const hook of contents.hooks) result.push({ key: `hook:${hook.name}`, resource: hook });
  for (const profile of contents.profiles)
    result.push({
      key: `profile:${profile.name}`,
      resource: {
        kind: "profile",
        ...profile,
        access: "workspace",
        nativeSubagentEligible: true,
      },
    });
  for (const instr of contents.instructions)
    result.push({ key: `instruction:${instr.name}`, resource: { kind: "instruction", ...instr, order: 50 } });
  return result;
}

// Command ownership belongs to the installed generation, never to a name prefix.
// Keep digests off the public LibraryPluginEntry projection.
type InstalledRecord = LibraryPluginEntry & { commandDigests?: Record<string, string> };
type CommandAsset = Extract<LibraryAsset, { kind: "command" }>;

function commandPlan(repo: CommandStore, input: PluginChange, prior?: InstalledRecord, incoming?: CommandAsset[]) {
  const { name, action } = input;
  const digests = prior?.commandDigests ?? {};
  if (!Object.keys(digests).length && !incoming?.length) return;
  const settings = repo.librarySettings();
  const assets = settings.nativeAssets ?? [];
  const before = new Map(assets.map((a) => [libraryAssetKey(a), a]));
  const other = assets.filter((a) => !Object.hasOwn(digests, libraryAssetKey(a)));
  // Remember only the commands disabled by a bundle pause. User-disabled
  // commands must stay disabled even if the Host restarts before resume.
  const deferred = { workspace: "@native", kind: "nativeDeferred", owner: "native", id: `commands:${name}` } as const;
  const pending = repo.plugins.record(deferred.workspace, deferred.kind, deferred.id)?.data;
  const resume = new Set<string>(Array.isArray(pending) ? pending : []);
  const changes: NonNullable<PluginImpact["commandChanges"]> = [];
  const next = new Map<string, LibraryAsset>();
  for (const command of incoming ?? []) {
    const key = libraryAssetKey(command);
    if (next.has(key) || (before.has(key) && !Object.hasOwn(digests, key)))
      throw new CommandError("command_conflict", "Command name already in use");
    next.set(key, command);
  }
  for (const key of new Set([...Object.keys(digests), ...next.keys()])) {
    const current = before.get(key);
    const owned = Object.hasOwn(digests, key);
    const edited =
      owned &&
      (!current ||
        resourceDigest({ ...current, disabled: prior?.disabled && resume.has(key) ? false : current.disabled }) !==
          digests[key]);
    if (current && action === "disable") {
      if (!current.disabled) resume.add(key);
      next.set(key, { ...current, disabled: true });
    } else if (current && action === "enable") {
      next.set(key, prior?.disabled && resume.has(key) ? { ...current, disabled: false } : current);
    }
    const candidate = next.get(key);
    if (candidate && prior?.disabled && action === "update") {
      if (!owned) resume.add(key);
      next.set(key, { ...candidate, disabled: true });
    }
    const after = next.get(key);
    const label = after?.name ?? current?.name ?? String(JSON.parse(key)[2]);
    changes.push({
      name: label,
      edited,
      action: !after
        ? "remove"
        : !current
          ? "add"
          : resourceDigest(current) === resourceDigest(after)
            ? "keep"
            : action,
    });
  }
  const nativeAssets = LibraryAssets.parse([...other, ...next.values()]);
  const changed = changes.some((c) => c.action !== "keep");
  const disabled = action === "disable" || (action === "update" && prior?.disabled);
  const pendingKeys = disabled ? [...resume].filter((key) => next.has(key)) : [];
  return {
    changes,
    changed,
    version: resourceDigest([assets, nativeAssets, pendingKeys]),
    commit<T>(effect: () => T) {
      if (
        (action === "update" || action === "remove") &&
        changes.some((c) => c.edited) &&
        !(input.version && input.replaceLocal)
      )
        throw new CommandError("command_conflict", "Local command edits detected. Review before replacing them.");
      return repo.write(() => {
        const result = effect();
        if (changed) repo.saveLibrarySettings({ ...settings, nativeAssets });
        if (pendingKeys.length) repo.plugins.saveRecord({ ...deferred, data: pendingKeys });
        else if (pending) repo.plugins.eraseRecord(deferred.workspace, deferred.kind, deferred.id);
        return result;
      });
    },
  };
}

export class LibraryPluginService {
  readonly #repo: CommandStore;
  readonly #installations: BundleInstallations;
  readonly #pluginsDataDir: string;
  readonly #home: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #checkPath: boolean;
  readonly #now: () => number;
  readonly #gitClones: GitCloneTracker | null;
  readonly #cloneRepo: GitCloneRunner | null;
  readonly #probeCache = new Map<string, PluginProbeCacheEntry>();

  constructor(options: {
    repo: CommandStore;
    skillStore: SkillStoreService;
    dataDir: string;
    home?: string;
    env?: NodeJS.ProcessEnv;
    checkPath?: boolean;
    now?: () => number;
    gitClones?: GitCloneTracker | null;
    cloneRepo?: GitCloneRunner | null;
  }) {
    this.#repo = options.repo;
    this.#pluginsDataDir = join(options.dataDir, "library", "plugins-data");
    this.#installations = new BundleInstallations(this.#repo, options.skillStore);
    this.#installations.recover(
      join(options.dataDir, "library", "plugins"),
      (record) =>
        contributions(
          extractPluginContents(record.dirPath, record.format, record.dirPath, join(this.#pluginsDataDir, record.name)),
          record.dirPath,
        ),
      options.now,
    );
    // Startup quarantine runs inside BundleInstallations. Pause the separately
    // projected native commands too, including after an interrupted shutdown.
    for (const record of this.#installations.list()) {
      if (record.recovery !== "needsRepair" || !record.counts.commands) continue;
      const plan = commandPlan(this.#repo, { name: record.name, action: "disable" }, record);
      if (plan?.changed) plan.commit(() => {});
    }
    this.#home = options.home ?? homedir();
    this.#env = options.env ?? process.env;
    this.#checkPath = options.checkPath ?? options.home === undefined;
    this.#now = options.now ?? (() => Date.now());
    this.#gitClones = options.gitClones ?? null;
    this.#cloneRepo = options.cloneRepo ?? null;
  }

  #pruneProbeCache(): void {
    const now = this.#now();
    for (const [key, entry] of this.#probeCache) {
      if (entry.expiresAt <= now || !existsSync(entry.dir)) {
        rmSync(entry.dir, { recursive: true, force: true });
        this.#probeCache.delete(key);
      }
    }
    while (this.#probeCache.size > MAX_PLUGIN_PROBE_CACHE_ENTRIES) {
      const oldestKey = this.#probeCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#probeCache.get(oldestKey);
      if (oldest) rmSync(oldest.dir, { recursive: true, force: true });
      this.#probeCache.delete(oldestKey);
    }
  }

  stop(): void {
    for (const entry of this.#probeCache.values()) {
      rmSync(entry.dir, { recursive: true, force: true });
    }
    this.#probeCache.clear();
  }

  #readRegistry(): LibraryPluginEntry[] {
    return this.#installations.list();
  }

  /** Checks Claude Code's native `settings.json` `enabledPlugins` for potential double-loading. */
  detectClaudeNativeDoubleLoad(pluginName: string): string | null {
    const claudeDir = this.#env.CLAUDE_CONFIG_DIR?.trim() || join(this.#home, ".claude");
    const settingsPath = join(claudeDir, "settings.json");
    const settings = readJsonSafe(settingsPath);
    if (!settings?.enabledPlugins || typeof settings.enabledPlugins !== "object") return null;
    const enabled = settings.enabledPlugins as Record<string, unknown>;
    const lower = pluginName.toLowerCase();
    for (const [key, val] of Object.entries(enabled)) {
      if (val !== true) continue;
      const base = key.split("@")[0]?.toLowerCase() ?? "";
      if (base === lower || key.toLowerCase() === lower) {
        return `Claude Code also has native plugin "${key}" enabled in ~/.claude/settings.json; Ramulus skips targeting Claude to avoid double-loading.`;
      }
    }
    return null;
  }

  list(): LibraryPluginEntry[] {
    return this.#readRegistry().map((entry) => ({
      ...LibraryPluginEntry.parse(entry),
      nativeDoubleLoadWarning: this.detectClaudeNativeDoubleLoad(entry.name),
    }));
  }

  listMarket(): MarketPluginItem[] {
    const installed = new Set(this.#readRegistry().map((p) => p.name));
    return CURATED_MARKET_PLUGINS.map((item) => ({
      ...item,
      installed: installed.has(item.name),
    }));
  }

  #parsePluginSource(raw: string): {
    kind: "local" | "github" | "git";
    localPath: string | null;
    url: string | null;
    repo: string | null;
    ref: string;
    subpath: string;
  } {
    const input = raw.trim();
    if (input.startsWith("/") || input.startsWith("./") || input.startsWith("../") || input.startsWith("~")) {
      return { kind: "local", localPath: expandHomePath(input), url: null, repo: null, ref: "", subpath: "" };
    }
    const ghUrl =
      /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.+))?)?\/?$/i.exec(
        input,
      );
    if (ghUrl?.[1]) {
      return {
        kind: "github",
        localPath: null,
        url: `https://github.com/${ghUrl[1]}.git`,
        repo: ghUrl[1],
        ref: ghUrl[2] ?? "main",
        subpath: (ghUrl[3] ?? "").replace(/\/+$/, ""),
      };
    }
    const shortGh = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:@([^:/\s]+))?(?:[:#/](.+))?$/.exec(input);
    if (shortGh?.[1] && !input.includes("://")) {
      return {
        kind: "github",
        localPath: null,
        url: `https://github.com/${shortGh[1]}.git`,
        repo: shortGh[1],
        ref: shortGh[2] ?? "main",
        subpath: (shortGh[3] ?? "").replace(/^\/+|\/+$/g, ""),
      };
    }
    if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/i.test(input)) {
      return { kind: "git", localPath: null, url: input, repo: null, ref: "main", subpath: "" };
    }
    return { kind: "local", localPath: resolve(input), url: null, repo: null, ref: "", subpath: "" };
  }

  async #fetchSourceDir(
    rawSource: string,
    options: { skipCache?: boolean; operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<{
    rootDir: string;
    cleanup: () => void;
    repo: string | null;
    ref: string | null;
    commit: string | null;
    subpath: string;
  }> {
    const parsed = this.#parsePluginSource(rawSource);
    if (parsed.kind === "local") {
      if (!parsed.localPath || !existsSync(parsed.localPath) || !statSync(parsed.localPath).isDirectory()) {
        throw new Error(`Plugin directory not found: ${rawSource}`);
      }
      return {
        rootDir: parsed.localPath,
        cleanup: () => {},
        repo: null,
        ref: null,
        commit: null,
        subpath: "",
      };
    }

    this.#pruneProbeCache();
    const cacheKey = `${parsed.kind}:${parsed.repo ?? parsed.url}@${parsed.ref}:${parsed.subpath}`;
    if (!options.skipCache) {
      const hit = this.#probeCache.get(cacheKey);
      if (hit && hit.expiresAt > this.#now() && existsSync(hit.dir)) {
        if (options.operationId && this.#gitClones) {
          const cachedHandle = this.#gitClones.begin({
            operationId: options.operationId,
            scope: "library_plugin",
            label: parsed.repo ?? parsed.url ?? rawSource,
          });
          cachedHandle.complete();
        }
        return {
          rootDir: hit.dir,
          cleanup: () => {},
          repo: hit.repo,
          ref: hit.ref,
          commit: hit.commit,
          subpath: hit.subpath,
        };
      }
    }

    const dir = mkdtempSync(join(tmpdir(), "ramulus-plugin-clone-"));
    const cleanEnv: NodeJS.ProcessEnv = { ...this.#env, GIT_TERMINAL_PROMPT: "0" };
    for (const k of Object.keys(cleanEnv)) {
      if (k.startsWith("GIT_") && k !== "GIT_TERMINAL_PROMPT") delete cleanEnv[k];
    }
    const cloneUrl = parsed.url;
    if (!cloneUrl) throw new Error("Plugin source URL is missing");
    const flags = ["-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false"];
    const handle =
      options.operationId && this.#gitClones
        ? this.#gitClones.begin({
            operationId: options.operationId,
            scope: "library_plugin",
            label: parsed.repo ?? cloneUrl,
            targetPath: null,
            externalSignal: options.signal,
          })
        : null;
    try {
      if (!this.#cloneRepo) {
        throw new Error("Git clone runner is not configured for LibraryPluginService");
      }
      await this.#cloneRepo({
        url: cloneUrl,
        targetPath: dir,
        branch: parsed.ref || undefined,
        depth: 1,
        gitPrefixArgs: flags,
        env: this.#env,
        signal: handle?.signal ?? options.signal,
        stallTimeoutMs: 120_000,
        maxTotalTimeoutMs: 5 * 60_000,
        cleanTargetOnFailure: true,
        fallbackToDefaultBranchOnMissingRef: Boolean(parsed.ref),
        onProgress: handle ? (p) => handle.fromParsed(p) : undefined,
      });
      handle?.update({ phase: "registering", percent: 98, detail: null });
      const rev = await execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"], {
        windowsHide: true,
        env: cleanEnv,
        timeout: 10_000,
      }).catch(() => ({ stdout: "" }));
      const commit = rev.stdout.trim() || null;
      const prev = this.#probeCache.get(cacheKey);
      if (prev && prev.dir !== dir) rmSync(prev.dir, { recursive: true, force: true });
      this.#probeCache.set(cacheKey, {
        dir,
        repo: parsed.repo,
        ref: parsed.ref || null,
        commit,
        subpath: parsed.subpath,
        expiresAt: this.#now() + PLUGIN_PROBE_CACHE_TTL_MS,
      });
      this.#pruneProbeCache();
      handle?.complete();
      return {
        rootDir: dir,
        cleanup: () => {},
        repo: parsed.repo,
        ref: parsed.ref || null,
        commit,
        subpath: parsed.subpath,
      };
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      const cancelled =
        (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "git_clone_cancelled") ||
        Boolean(handle?.signal.aborted || options.signal?.aborted);
      handle?.fail(err instanceof Error ? err.message : String(err), cancelled);
      throw err;
    }
  }

  #discoverPluginsInDir(scanRoot: string, baseRoot: string): { isMarketplace: boolean; plugins: DetectedPlugin[] } {
    // 1. Direct plugin at scanRoot?
    const direct = parsePluginDir(scanRoot, baseRoot);
    if (direct) return { isMarketplace: false, plugins: [direct] };

    // 2. Claude Marketplace `.claude-plugin/marketplace.json`?
    const marketplace = readJsonSafe(join(scanRoot, ".claude-plugin", "marketplace.json"));
    const plugins: DetectedPlugin[] = [];
    const seenDirs = new Set<string>();
    if (marketplace && Array.isArray(marketplace.plugins)) {
      for (const item of marketplace.plugins) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const src = typeof rec.source === "string" ? rec.source.replace(/^\.\//, "") : "";
        if (!src || src.includes("..")) continue;
        const pluginDir = containedPluginPath(scanRoot, resolve(scanRoot, src));
        if (!existsSync(pluginDir) || seenDirs.has(pluginDir)) continue;
        seenDirs.add(pluginDir);
        const det = parsePluginDir(pluginDir, baseRoot);
        if (det) {
          if (typeof rec.name === "string" && rec.name.trim()) det.name = sanitizeSlug(rec.name.trim());
          if (typeof rec.description === "string" && rec.description.trim() && !det.description) {
            det.description = rec.description.trim();
          }
          plugins.push(det);
        }
      }
      if (plugins.length > 0) return { isMarketplace: true, plugins };
    }

    // 3. Scan subdirectories up to depth 3 for plugin manifests
    const visit = (dir: string, depth: number) => {
      if (depth > 3 || plugins.length >= 64) return;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = join(dir, e.name);
        if (seenDirs.has(full)) continue;
        const det = parsePluginDir(full, baseRoot);
        if (det) {
          seenDirs.add(full);
          plugins.push(det);
        } else {
          visit(full, depth + 1);
        }
      }
    };
    visit(scanRoot, 0);
    return { isMarketplace: plugins.length > 1, plugins };
  }

  #reviewVersion(
    source: string,
    commit: string | null,
    plugin: DetectedPlugin,
    digest = pluginTree(plugin.dir, { filter: true }),
  ) {
    return resourceDigest([
      source,
      commit,
      plugin.name,
      plugin.format,
      plugin.subpath,
      digest,
      this.detectClaudeNativeDoubleLoad(plugin.name),
    ]);
  }

  async probe(
    rawSource: string,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<LibraryPluginProbeResult> {
    const fetched = await this.#fetchSourceDir(rawSource, options);
    try {
      const scanRoot = containedPluginPath(fetched.rootDir, resolve(fetched.rootDir, fetched.subpath));
      const { isMarketplace, plugins } = this.#discoverPluginsInDir(scanRoot, fetched.rootDir);
      const installed = new Set(this.#readRegistry().map((p) => p.name));
      const candidates: LibraryPluginCandidate[] = plugins.map((p) => ({
        reviewVersion: this.#reviewVersion(rawSource, fetched.commit, p),
        name: p.name,
        title: p.title,
        description: p.description,
        format: p.format,
        version: p.version,
        subpath: p.subpath,
        counts: p.counts,
        components: p.components.map((c) =>
          c.kind === "command" && c.state === "supported" && this.detectClaudeNativeDoubleLoad(p.name)
            ? { ...c, state: "native" as const, reason: "native" as const }
            : c,
        ),
        alreadyInstalled: installed.has(p.name),
        nativeDoubleLoadWarning: this.detectClaudeNativeDoubleLoad(p.name),
      }));
      const parsedLabel = normalizeGitCloneInput(rawSource).repoName;
      return {
        source: rawSource,
        label: fetched.repo ?? (parsedLabel || basename(fetched.rootDir)),
        repo: fetched.repo,
        ref: fetched.ref,
        commit: fetched.commit,
        isMarketplace,
        candidates,
      };
    } finally {
      fetched.cleanup();
    }
  }

  async install(options: {
    reviewed?: { commit: string; name: string; authorize: () => void };
    source: string;
    names?: readonly string[];
    reviewVersions?: readonly string[];
    workspaceId?: string | null;
    executors?: readonly ExecutorId[];
    replaceExisting?: boolean;
    skipCache?: boolean;
    operationId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<{ installed: LibraryPluginEntry[]; skipped: string[] }> {
    const { reviewed } = options;
    if (options.workspaceId) {
      const workspace = this.#repo.workspace(options.workspaceId);
      if (!workspace || workspace.archived) throw new CommandError("not_found", "Workspace unavailable");
    }
    const expected = new Map(this.#repo.plugins.bundles().map((head) => [head.record.name, head.generation]));
    const fetched = await this.#fetchSourceDir(options.source, {
      skipCache: options.skipCache ?? false,
      operationId: options.operationId,
      signal: options.signal,
    });
    try {
      const scanRoot = containedPluginPath(fetched.rootDir, resolve(fetched.rootDir, fetched.subpath));
      const { plugins } = this.#discoverPluginsInDir(scanRoot, fetched.rootDir);
      if (plugins.length === 0) {
        throw new Error(`No Claude, Codex, or Pi plugins found in ${options.source}`);
      }

      const nameFilter = reviewed
        ? new Set([reviewed.name])
        : options.names?.length
          ? new Set(options.names.map(sanitizeSlug))
          : null;
      const selected = plugins.filter((p) => !nameFilter || nameFilter.has(p.name));
      if (!selected.length || (nameFilter && nameFilter.size !== selected.length))
        throw new CommandError("not_found", "The requested plugin was not found in the selected source");
      if (new Set(selected.map((p) => p.name)).size !== selected.length)
        throw new CommandError("command_conflict", "Duplicate plugin names");
      const approvals = new Map<string, string>();
      if (options.reviewVersions) {
        for (const p of selected) approvals.set(p.name, this.#reviewVersion(options.source, fetched.commit, p));
        if (
          options.reviewVersions.length !== selected.length ||
          [...approvals.values()].some((v) => !options.reviewVersions?.includes(v))
        )
          throw new CommandError("command_conflict", "Plugin contents changed. Review again.");
      }
      if (
        reviewed &&
        (fetched.commit !== reviewed.commit ||
          selected.length !== 1 ||
          selected[0]?.name !== reviewed.name ||
          selected[0].counts.hooks ||
          selected[0].counts.commands ||
          (options.names?.length && !options.names.includes(reviewed.name)) ||
          options.replaceExisting ||
          this.detectClaudeNativeDoubleLoad(reviewed.name))
      )
        throw new CommandError("command_conflict", "Plugin preview changed");
      const now = this.#now();
      const registry = this.#readRegistry();
      const installed: LibraryPluginEntry[] = [];
      const skipped: string[] = [];

      // Default target executors: installed external executors (skipping claude if native double-load detected)
      const defaultExecutors: ExecutorId[] = options.executors?.length
        ? [...options.executors]
        : NATIVE_SYNC_SPECS.filter((s) =>
            detectInstalledExecutor(s, this.#home, this.#env, { checkPath: this.#checkPath }),
          ).map((s) => s.executor);

      for (const p of selected) {
        const prior = registry.find((r) => r.name === p.name);
        if (prior && options.workspaceId !== undefined && (prior.workspaceId ?? null) !== options.workspaceId)
          throw new CommandError("invalid", "This plugin is already installed in another scope");
        if (prior && !options.replaceExisting) {
          skipped.push(p.name);
          continue;
        }
        options.signal?.throwIfAborted();
        reviewed?.authorize();
        const workspaceId = prior ? (prior.workspaceId ?? null) : (options.workspaceId ?? null);
        if (workspaceId) {
          const workspace = this.#repo.workspace(workspaceId);
          if (!workspace || workspace.archived) throw new CommandError("not_found", "Workspace unavailable");
        }
        const executors = prior ? (prior.executors ?? []) : defaultExecutors;
        const repair =
          !!prior?.recovery &&
          prior.source === options.source &&
          prior.format === p.format &&
          (prior.subpath || null) === (p.subpath || null) &&
          prior.generation === (expected.get(p.name) ?? 0);
        const staged = this.#installations.files.stage(p.dir, p.name, "bundle", { repair });
        const approval = approvals.get(p.name);
        if (approval && approval !== this.#reviewVersion(options.source, fetched.commit, p, staged.digest))
          throw new CommandError("command_conflict", "Plugin contents changed. Review again.");
        const pluginDestDir = staged.dir;
        const pluginDataDir = join(this.#pluginsDataDir, p.name);
        mkdirSync(pluginDataDir, { recursive: true, mode: 0o700 });
        const doubleLoad = this.detectClaudeNativeDoubleLoad(p.name);
        const targetExecutors = doubleLoad ? executors.filter((ex) => ex !== "claude") : executors;
        const targets: LibraryTarget[] = targetExecutors.map((executor) => ({ workspaceId, executor }));

        const candidate = this.#candidate(
          p,
          options.source,
          fetched,
          pluginDestDir,
          pluginDestDir,
          now,
          doubleLoad,
          workspaceId,
          executors,
        );
        if (reviewed && (candidate.record.counts.hooks || candidate.record.counts.commands || doubleLoad))
          throw new CommandError("command_conflict", "Plugin preview changed");
        if (!candidate.items.length && !candidate.commands.some((c) => c.executors.length))
          throw new CommandError("unsupported", "No supported components for the selected targets");
        const plan = commandPlan(this.#repo, { name: p.name, action: "update" }, prior, candidate.commands);
        const activate = () =>
          this.#installations.activate(
            expected.get(p.name) ?? 0,
            candidate.record,
            staged.digest,
            candidate.items,
            targets,
          ).record;
        const result = plan ? plan.commit(activate) : activate();
        installed.push(LibraryPluginEntry.parse(plan ? this.#readRegistry().find((r) => r.name === p.name) : result));
      }

      return { installed, skipped };
    } finally {
      fetched.cleanup();
    }
  }

  #candidate(
    p: DetectedPlugin,
    source: string,
    fetched: { repo: string | null; ref: string | null; commit: string | null },
    root: string,
    pluginDestDir: string,
    now: number,
    doubleLoad: string | null,
    workspaceId: string | null,
    executors: ExecutorId[],
  ) {
    const pluginDataDir = join(this.#pluginsDataDir, p.name);
    const contents = extractPluginContents(root, p.format, pluginDestDir, pluginDataDir);
    const commands = inspectCommands(root, p.name, p.format, (text) =>
      expandPluginVars(text, pluginDestDir, pluginDataDir),
    ).commands.map((command) => ({
      ...command,
      workspaceId,
      executors: executors.filter((id) => id === "claude" && !doubleLoad),
    }));
    const record: InstalledRecord = {
      ...(commands.length
        ? { commandDigests: Object.fromEntries(commands.map((c) => [libraryAssetKey(c), resourceDigest(c)])) }
        : {}),
      components: p.components,
      workspaceId,
      executors,
      name: p.name,
      title: p.title,
      description: p.description,
      format: p.format,
      version: p.version,
      source,
      repo: fetched.repo,
      ref: fetched.ref,
      subpath: p.subpath || null,
      commit: fetched.commit,
      installedAt: now,
      updatedAt: now,
      disabled: false,
      dirPath: pluginDestDir,
      entryIds: [],
      counts: {
        commands: commands.length,
        unsupported: p.counts.unsupported ?? 0,
        skills: contents.skills.length,
        mcp: contents.mcps.length,
        hooks: contents.hooks.length,
        profiles: contents.profiles.length,
        instructions: contents.instructions.length,
      },
      nativeDoubleLoadWarning: doubleLoad,
    };

    return { record, items: contributions(contents, root), commands };
  }

  #reviewChange(
    input: PluginChange,
    plan: ReturnType<typeof commandPlan>,
    review: (change: PluginChange) => PluginImpact,
  ): PluginImpact {
    if (!plan) return review(input);
    const preview = review({ name: input.name, action: input.action });
    const version = resourceDigest([preview.version, plan.version]);
    if (input.version && input.version !== version)
      throw new CommandError("command_conflict", "Plugin or commands changed. Review again.");
    const result = input.version ? plan.commit(() => review({ ...input, version: preview.version })) : preview;
    const status = plan.changed ? (input.version ? "applied" : "preview") : result.status;
    const delivery = input.version
      ? this.#readRegistry().find((entry) => entry.name === input.name)?.delivery
      : undefined;
    const { delivery: staged, ...impact } = result;
    const pending = input.action === "remove" ? staged : delivery;
    return { ...impact, status, version, commandChanges: plan.changes, ...(pending ? { delivery: pending } : {}) };
  }

  async review(input: PluginChange, signal?: AbortSignal): Promise<PluginImpact> {
    signal?.throwIfAborted();
    const prior = this.#readRegistry().find((p) => p.name === input.name);
    if (input.action !== "update")
      return this.#reviewChange(input, commandPlan(this.#repo, input, prior), (change) =>
        this.#installations.reviewLocal(change, this.#now()),
      );
    if (!prior?.generation) throw new CommandError("not_found", "Plugin not found");
    const expected = prior.generation;
    const fetched = await this.#fetchSourceDir(prior.source, { skipCache: true, signal });
    try {
      signal?.throwIfAborted();
      const root = containedPluginPath(fetched.rootDir, resolve(fetched.rootDir, fetched.subpath));
      const matches = this.#discoverPluginsInDir(root, fetched.rootDir).plugins.filter((p) => p.name === prior.name);
      const plugin = matches[0];
      if (
        !plugin ||
        matches.length !== 1 ||
        plugin.format !== prior.format ||
        (plugin.subpath || null) !== (prior.subpath || null)
      )
        throw new CommandError("command_conflict", "Plugin source changed");
      const current = this.#readRegistry().find((p) => p.name === prior.name);
      if (!current || resourceDigest(current) !== resourceDigest(prior))
        throw new CommandError("command_conflict", "Plugin changed during source inspection");
      if (current.workspaceId) {
        const workspace = this.#repo.workspace(current.workspaceId);
        if (!workspace || workspace.archived) throw new CommandError("not_found", "Workspace unavailable");
      }
      // Snapshot once. Both metadata and any eventual publication use exactly those bytes.
      return this.#installations.files.inspect(plugin.dir, plugin.name, "bundle", ({ dir, digest, destination }) => {
        const { record, items, commands } = this.#candidate(
          plugin,
          prior.source,
          fetched,
          dir,
          destination,
          this.#now(),
          this.detectClaudeNativeDoubleLoad(plugin.name),
          prior.workspaceId ?? null,
          prior.executors ?? [],
        );
        return this.#reviewChange(input, commandPlan(this.#repo, input, prior, commands), (change) => {
          const { impact } = this.#installations.activate(expected, record, digest, items, [], { input: change, dir });
          if (!impact) throw new Error("Missing plugin impact");
          return impact;
        });
      });
    } finally {
      fetched.cleanup();
    }
  }

  toggle(name: string, disabled: boolean): LibraryPluginEntry {
    const prior = this.#readRegistry().find((p) => p.name === name);
    const plan = commandPlan(this.#repo, { name, action: disabled ? "disable" : "enable" }, prior);
    const toggle = () => this.#installations.toggle(name, disabled, this.#now());
    return LibraryPluginEntry.parse(plan ? plan.commit(toggle) : toggle());
  }

  async update(
    name: string,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<LibraryPluginEntry> {
    const existing = this.#readRegistry().find((p) => p.name === name);
    if (!existing) throw new Error(`Plugin not found: ${name}`);
    const res = await this.install({
      source: existing.source,
      names: [existing.name],
      replaceExisting: true,
      skipCache: true,
      operationId: options.operationId,
      signal: options.signal,
    });
    const updated = res.installed[0];
    if (!updated) throw new Error(`Failed to update plugin: ${name}`);
    return updated;
  }

  remove(name: string): { removedEntries: number } {
    const prior = this.#readRegistry().find((p) => p.name === name);
    const plan = commandPlan(this.#repo, { name, action: "remove" }, prior);
    const remove = () => this.#installations.remove(name, this.#now());
    return plan ? plan.commit(remove) : remove();
  }
}
