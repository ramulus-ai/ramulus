import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { LibraryLaunch, LibraryMcp } from "@ramulus/core";
import { AgentError } from "./errors.ts";
import { libraryJsonHooks } from "./library-hooks.ts";
import {
  isBuiltinSystemSkill,
  isSkillRoutable,
  SKILL_ROUTER_NAME,
  type StageSkillRouterResult,
  SYSTEM_SKILL_ROUTER_NAME,
  stageSkillsWithRouter,
  stageSystemSkillRouter,
  writeSkillDir,
} from "./skill-router.ts";
import { renderSubagentFile } from "./subagents.ts";

async function writeOwned(path: string, text: string, ensureDir = true) {
  if (ensureDir) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, text, { flag: "wx", mode: 0o600 });
    await rename(staging, path);
  } catch (error) {
    await unlink(staging).catch(() => undefined);
    throw error;
  }
}

async function writeOwnedIfChanged(path: string, text: string): Promise<void> {
  try {
    const existing = await readFile(path, "utf8");
    if (existing === text) return;
  } catch {
    // Missing or unreadable — write fresh below.
  }
  await writeOwned(path, text);
}

export interface StageLibraryResult {
  systemRouterPath: string | null;
  userRouter: StageSkillRouterResult | null;
  directUserNames: string[];
}

function resolveSharedSystemSkillCacheRoot(libraryDirectory: string): string | undefined {
  const parent = dirname(libraryDirectory);
  if (basename(parent) === "agents") {
    return join(dirname(parent), ".system-skill-cache");
  }
  return undefined;
}

export async function stageLibrary(
  library: LibraryLaunch,
  instructionPath: string,
  skillsRoot: string,
  options: { executor?: string; claudeCommandsDir?: string } = {},
): Promise<StageLibraryResult> {
  const instructionsTask = library.instructions
    ? writeOwnedIfChanged(instructionPath, `${library.instructions}\n`)
    : null;
  const builtinSkills = library.skills.filter(isBuiltinSystemSkill);
  const userSkills = library.skills.filter((s) => !isBuiltinSystemSkill(s));
  const sharedCacheRoot = resolveSharedSystemSkillCacheRoot(library.directory);

  // Built-in Ramulus skills route through the dedicated zero-install `ramulus-env` router when any are enabled,
  // independent of the user's opt-in `library.skillRouter` setting.
  const preserveTopLevel = new Set([SYSTEM_SKILL_ROUTER_NAME]);

  if (library.skillRouter?.enabled && userSkills.length > 0) {
    const [, systemRouter, userRouter] = await Promise.all([
      instructionsTask,
      stageSystemSkillRouter({ skills: builtinSkills, skillsRoot, sharedCacheRoot }),
      stageSkillsWithRouter({
        executor: options.executor ?? "generic",
        skills: userSkills,
        skillsRoot,
        ...(options.claudeCommandsDir ? { claudeCommandsDir: options.claudeCommandsDir } : {}),
        generateSlashStubs: library.skillRouter.generateSlashStubs ?? true,
        preserveTopLevel,
      }),
    ]);
    return {
      systemRouterPath: systemRouter?.routerSkillPath ?? null,
      userRouter,
      directUserNames: userRouter.directNames,
    };
  }

  // Clean stale skill subdirectories from prior turns/revisions inside the Host-owned staging root,
  // preserving `ramulus-env` when built-in skills are staged alongside direct user skills.
  const activeNames = new Set([...preserveTopLevel, ...userSkills.map((s) => s.name)]);
  const [, systemRouter] = await Promise.all([
    instructionsTask,
    stageSystemSkillRouter({ skills: builtinSkills, skillsRoot, sharedCacheRoot }),
    (async () => {
      const existing = await readdir(skillsRoot).catch(() => [] as string[]);
      const stale = existing.filter((name) => !activeNames.has(name));
      await Promise.all([
        ...stale.map((name) => rm(join(skillsRoot, name), { recursive: true, force: true })),
        ...userSkills.map((skill) => writeSkillDir(join(skillsRoot, skill.name), skill)),
      ]);
    })(),
  ]);
  return {
    systemRouterPath: systemRouter?.routerSkillPath ?? null,
    userRouter: null,
    directUserNames: userSkills.map((s) => s.name),
  };
}

export function requiredVariable(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new AgentError("library_configuration", `Library MCP environment variable is not set: ${name}`);
  return value;
}

export function vaultEnvVarName(credentialId: string, field = "bearerToken"): string {
  const safeId = credentialId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  const safeField = field.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  return `RAMULUS_VAULT_${safeId}_${safeField}`;
}

/** Expands `${VAR}` placeholders using the supplied variable resolver. */
function expandHeaderValue(raw: string, variable: (name: string) => string): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => variable(name));
}

/** Config for native clients that resolve references themselves or receive values over their private protocol. */
export function mcpConfig(
  server: LibraryMcp,
  variable: (name: string) => string,
): Record<string, string | string[] | Record<string, string>> {
  if (server.transport === "stdio") {
    return {
      command: server.command,
      args: server.args,
      env: Object.fromEntries(server.env.map((entry) => [entry.name, variable(entry.variable)])),
    };
  }
  const headers: Record<string, string> = {};
  for (const h of server.headers ?? []) {
    if (h.credentialId) {
      headers[h.name] = variable(vaultEnvVarName(h.credentialId, h.credentialField ?? "apiKey"));
    } else {
      headers[h.name] = expandHeaderValue(h.value, variable);
    }
  }
  const bearerVar =
    server.bearerTokenEnv ??
    (server.bearerCredentialId ? vaultEnvVarName(server.bearerCredentialId, "bearerToken") : undefined);
  if (bearerVar && !headers.Authorization) {
    headers.Authorization = `Bearer ${variable(bearerVar)}`;
  }
  return {
    type: server.transport === "sse" ? "sse" : "http",
    url: server.url,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

/** Stages Codex runtime subagents under `<library.directory>/agents/<name>.toml` and returns config paths. */
export async function stageCodexSubagents(
  library: LibraryLaunch,
): Promise<Array<{ name: string; description: string; configFile: string }>> {
  if (!library.subagents?.length) return [];
  const agentsDir = join(library.directory, "agents");
  await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  return Promise.all(
    library.subagents.map(async (sub) => {
      const configFile = join(agentsDir, `${sub.name}.toml`);
      await writeOwnedIfChanged(configFile, renderSubagentFile("codex-toml", sub));
      return { name: sub.name, description: sub.description, configFile };
    }),
  );
}

export async function stageClaudeLibrary(library: LibraryLaunch) {
  const instructions = join(library.directory, "instructions.md");
  const skillsDir = join(library.directory, ".claude", "skills");
  const commandsDir = join(library.directory, ".claude", "commands");
  const args: string[] = [];
  const deniedMcpTools: string[] = [];
  for (const { name, server } of library.servers) {
    for (const tool of server.disabledTools ?? []) {
      deniedMcpTools.push(`mcp__${name}__${tool}`);
    }
  }
  const tasks: Promise<unknown>[] = [
    stageLibrary(library, instructions, skillsDir, { executor: "claude", claudeCommandsDir: commandsDir }),
  ];
  const agentsDir = join(library.directory, ".claude", "agents");
  const subagents = library.subagents ?? [];
  const activeSubFiles = new Set(subagents.map((sub) => `${sub.name}.md`));
  tasks.push(
    (async () => {
      const existing = await readdir(agentsDir).catch(() => [] as string[]);
      const stale = existing.filter((name) => !activeSubFiles.has(name));
      if (subagents.length > 0) await mkdir(agentsDir, { recursive: true, mode: 0o700 });
      await Promise.all([
        ...stale.map((name) => rm(join(agentsDir, name), { recursive: true, force: true })),
        ...subagents.map((sub) =>
          writeOwnedIfChanged(join(agentsDir, `${sub.name}.md`), renderSubagentFile("claude-md", sub)),
        ),
      ]);
    })(),
  );
  if (library.hooks.length || deniedMcpTools.length) {
    const path = join(library.directory, "claude-settings.json");
    const settingsPayload: Record<string, unknown> = {};
    if (library.hooks.length) settingsPayload.hooks = libraryJsonHooks("claude", library.hooks);
    if (deniedMcpTools.length) settingsPayload.permissions = { deny: deniedMcpTools };
    tasks.push(writeOwnedIfChanged(path, JSON.stringify(settingsPayload)));
    args.push("--settings", path);
  }
  if (library.instructions) args.push("--append-system-prompt-file", instructions);
  if (library.skills.length || library.subagents?.length) args.push("--add-dir", library.directory);
  if (library.servers.length) {
    const path = join(library.directory, "mcp.json");
    const mcpServers = Object.fromEntries(
      library.servers.map(({ name, server }) => [
        name,
        { type: server.transport, ...mcpConfig(server, (key) => `\${${key}}`) },
      ]),
    );
    tasks.push(writeOwnedIfChanged(path, JSON.stringify({ mcpServers })));
    args.push("--mcp-config", path);
  }
  await Promise.all(tasks);
  return args;
}

const MAX_COMPACTION_GUIDANCE_CHARS = 1400;

function compactGuidanceText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length <= MAX_COMPACTION_GUIDANCE_CHARS) return trimmed;
  const slice = trimmed.slice(0, MAX_COMPACTION_GUIDANCE_CHARS);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const head = cut > MAX_COMPACTION_GUIDANCE_CHARS * 0.7 ? slice.slice(0, cut) : slice;
  return `${head.trimEnd()}…`;
}

function formatBuiltinRosterPreview(builtinSkills: readonly { name: string }[]): string {
  const names = builtinSkills.map((s) => s.name);
  const maxShown = 16;
  const shown = names.slice(0, maxShown).join(", ");
  const extra = names.length > maxShown ? `, +${names.length - maxShown} more` : "";
  return `${builtinSkills.length} built-in Ramulus skills: ${shown}${extra}`;
}

/** Builds a compact staged Skills manifest pointing to on-disk `SKILL.md` files for prompt fallback. */
export function formatGenericAcpSkillsManifest(library: LibraryLaunch, skillsRoot: string): string {
  if (library.skills.length === 0) return "";
  const builtinSkills = library.skills.filter(isBuiltinSystemSkill);
  const userSkills = library.skills.filter((s) => !isBuiltinSystemSkill(s));
  const lines: string[] = [
    "## Ramulus Staged Skills (load on demand)",
    "When a task matches one of the skills below, read its `SKILL.md` (and any `references/*.md` it links to) before proceeding:",
  ];
  if (builtinSkills.length > 0) {
    lines.push(
      `- **${SYSTEM_SKILL_ROUTER_NAME}** (${formatBuiltinRosterPreview(builtinSkills)}): Read \`${join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md")}\``,
    );
  }
  if (library.skillRouter?.enabled && userSkills.length > 0) {
    const routed = userSkills.filter(isSkillRoutable);
    const direct = userSkills.filter((s) => !isSkillRoutable(s));
    if (routed.length > 0) {
      lines.push(
        `- **${SKILL_ROUTER_NAME}** (${routed.length} routed skills): Read \`${join(skillsRoot, SKILL_ROUTER_NAME, "SKILL.md")}\``,
      );
    }
    for (const s of direct) {
      const desc = s.description.replace(/\s+/g, " ").trim().slice(0, 140);
      lines.push(`- **${s.name}**: ${desc} — Read \`${join(skillsRoot, s.name, "SKILL.md")}\``);
    }
  } else {
    for (const s of userSkills) {
      const desc = s.description.replace(/\s+/g, " ").trim().slice(0, 140);
      lines.push(`- **${s.name}**: ${desc} — Read \`${join(skillsRoot, s.name, "SKILL.md")}\``);
    }
  }
  return lines.join("\n");
}

/** Builds the first-turn fallback context block for ACP agents without native instruction/skill flags. */
export function buildGenericAcpPromptContext(library: LibraryLaunch, skillsRoot: string): string | null {
  const parts: string[] = [];
  if (library.instructions.trim()) parts.push(library.instructions.trim());
  const skillsBlock = formatGenericAcpSkillsManifest(library, skillsRoot);
  if (skillsBlock) parts.push(skillsBlock);
  if (parts.length === 0) return null;
  return `<ramulus-library-context>\n${parts.join("\n\n")}\n</ramulus-library-context>`;
}

/** Builds a compact post-compaction reminder to refresh Ramulus environment awareness on generic ACP sessions. */
export function buildGenericAcpCompactionReminder(library: LibraryLaunch, skillsRoot: string): string | null {
  const parts: string[] = [];
  const guidance = library.l0Bootstrap?.trim() || compactGuidanceText(library.instructions);
  if (guidance) parts.push(guidance);
  const builtinSkills = library.skills.filter(isBuiltinSystemSkill);
  if (builtinSkills.length > 0) {
    parts.push(
      `- **${SYSTEM_SKILL_ROUTER_NAME}** (${formatBuiltinRosterPreview(builtinSkills)}): Read \`${join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md")}\``,
    );
  }
  if (parts.length === 0) return null;
  return `<ramulus-env-reminder>\n${parts.join("\n\n")}\n</ramulus-env-reminder>`;
}

/** Stages Skills and Instructions for ACP agents without native skill-root config, with env pointers and prompt fallback. */
export async function stageGenericAcpLibrary(library: LibraryLaunch, env: NodeJS.ProcessEnv, executor = "generic") {
  if (!library.instructions && !library.skills.length) return env;
  const instructions = join(library.directory, "instructions.md");
  const skills = join(library.directory, "skills");
  await stageLibrary(library, instructions, skills, { executor });
  return {
    ...env,
    ...(library.skills.length ? { RAMULUS_SKILLS_DIR: skills } : {}),
    ...(library.instructions ? { RAMULUS_INSTRUCTIONS_FILE: instructions } : {}),
  };
}

export async function stagePiLibrary(library: LibraryLaunch, env: NodeJS.ProcessEnv) {
  const instructions = join(library.directory, "instructions.md");
  const skills = join(library.directory, "skills");
  const staged = await stageLibrary(library, instructions, skills, { executor: "pi" });
  const args: string[] = [];
  if (library.instructions) args.push("--append-system-prompt", instructions);
  if (staged.systemRouterPath) args.push("--skill", staged.systemRouterPath);
  if (staged.userRouter) {
    if (staged.userRouter.routerSkillPath) args.push("--skill", staged.userRouter.routerSkillPath);
    for (const name of staged.userRouter.directNames) args.push("--skill", join(skills, name, "SKILL.md"));
    for (const stubPath of staged.userRouter.stubPaths) args.push("--skill", stubPath);
  } else {
    for (const name of staged.directUserNames) args.push("--skill", join(skills, name, "SKILL.md"));
  }
  if (library.servers.length) {
    // Pi calls this extension's registration on native startup. The file contains only
    // variable references and trusted code generated here, never executable Skill content.
    // Pi's `@earendil-works/pi-mcp` rejects `type: "sse"` (streamable HTTP only), accepts
    // `timeout` in seconds, and hides disabled tools via `toolExposure: { [tool]: "hidden" }`.
    const entries = library.servers.map(({ name, server }) => {
      const base: Record<string, unknown> = mcpConfig(server, (key) => {
        requiredVariable(env, key);
        return `\${${key}}`;
      });
      if (base.type === "sse") base.type = "http";
      if (typeof server.startupTimeoutSec === "number" && server.startupTimeoutSec > 0) {
        base.timeout = server.startupTimeoutSec;
      }
      if (server.disabledTools?.length) {
        base.toolExposure = Object.fromEntries(server.disabledTools.map((tool) => [tool, "hidden"]));
      }
      return [name, base];
    });
    const path = join(library.directory, "mcp.mjs");
    await writeOwnedIfChanged(
      path,
      `export default function (pi) {\n  for (const [name, config] of ${JSON.stringify(entries)}) {\n    pi.registerMcpServer(name, config);\n  }\n}\n`,
    );
    args.push("--extension", path);
  }
  return args;
}

function parseOpenCodeOverrides(content: string | undefined) {
  if (!content) return {};
  try {
    const parsed: Record<string, unknown> = JSON.parse(content);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("Expected a JSON object");
    return parsed;
  } catch {
    throw new AgentError("library_configuration", "Cannot merge OPENCODE_CONFIG_CONTENT: must be a JSON object");
  }
}

/**
 * Merges a top-level OpenCode `permission` policy ("ask" | "allow") into `OPENCODE_CONFIG_CONTENT`
 * while preserving any staged Library instructions, skills, subagents or user JSON overrides.
 */
export function mergeOpenCodePermissionConfig(env: NodeJS.ProcessEnv, permission: "ask" | "allow"): NodeJS.ProcessEnv {
  const overrides = parseOpenCodeOverrides(env.OPENCODE_CONFIG_CONTENT);
  overrides.permission = permission;
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(overrides),
  };
}

export async function stageOpenCodeLibrary(library: LibraryLaunch, env: NodeJS.ProcessEnv) {
  if (!library.instructions && !library.skills.length && !library.subagents?.length) return env;
  const instructions = join(library.directory, "instructions.md");
  const skills = join(library.directory, "skills");
  await stageLibrary(library, instructions, skills, { executor: "opencode" });
  const overrides = parseOpenCodeOverrides(env.OPENCODE_CONFIG_CONTENT);
  if (library.subagents?.length) {
    const agentsDir = join(library.directory, "agents");
    const existingAgents =
      overrides.agent && typeof overrides.agent === "object" && !Array.isArray(overrides.agent)
        ? { ...(overrides.agent as Record<string, unknown>) }
        : {};
    await mkdir(agentsDir, { recursive: true, mode: 0o700 });
    await Promise.all(
      library.subagents.map((sub) => {
        if (!Object.hasOwn(existingAgents, sub.name)) {
          existingAgents[sub.name] = {
            description: sub.description,
            mode: "subagent",
            prompt: sub.text.trim(),
            ...(sub.model ? { model: sub.model } : {}),
          };
        }
        return writeOwnedIfChanged(join(agentsDir, `${sub.name}.md`), renderSubagentFile("opencode-md", sub));
      }),
    );
    overrides.agent = existingAgents;
  }
  const append = (key: string, value: string) => {
    const existing = overrides[key];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new AgentError("library_configuration", `OpenCode ${key} configuration must be an array`);
    }
    overrides[key] = [...(existing ?? []), value];
  };
  if (library.instructions) append("instructions", instructions);
  if (library.skills.length) append("skills", skills);
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(overrides),
    ...(library.skills.length ? { RAMULUS_SKILLS_DIR: skills } : {}),
  };
}

async function link(source: string, destination: string) {
  try {
    await symlink(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function mirrorChildren(source: string, destination: string, except: readonly string[] = []) {
  let names: string[];
  try {
    names = await readdir(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await Promise.all(
    names.filter((name) => !except.includes(name)).map((name) => link(join(source, name), join(destination, name))),
  );
}

export async function stageGeminiLibrary(library: LibraryLaunch, env: NodeJS.ProcessEnv) {
  const home = join(library.directory, "gemini");
  if (!library.instructions && !library.skills.length && !library.hooks.length && !library.subagents?.length) {
    // Preserve a resumed Agent's native home after its only Hook was revoked.
    try {
      await stat(home);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return env;
      throw error;
    }
  }
  // ACP does not accept instructions, skill roots or hook definitions. Gemini
  // discovers them through extensions in the Agent-owned view of its home.
  const original = resolve(env.GEMINI_CLI_HOME || env.HOME || homedir());
  const originalConfig = join(original, ".gemini");
  const config = join(home, ".gemini");
  const name = `ramulus-library-${basename(library.directory)
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")}`;
  const extensions = join(config, "extensions");
  const extension = join(extensions, name);
  const agentsDir = join(config, "agents");
  const stagedSubagentFiles = (library.subagents ?? []).map((sub) => `${sub.name}.md`);
  // Ensure `config/agents` is always a real Host-owned directory, never a symlink into the user's `~/.gemini/agents`.
  try {
    if ((await lstat(agentsDir)).isSymbolicLink()) {
      await unlink(agentsDir);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await Promise.all([
    mkdir(extension, { recursive: true, mode: 0o700 }),
    mkdir(agentsDir, { recursive: true, mode: 0o700 }),
  ]);
  const activeSubFiles = new Set(stagedSubagentFiles);
  const existingAgentEntries = await readdir(agentsDir).catch(() => [] as string[]);
  await Promise.all(
    existingAgentEntries.map(async (entryName) => {
      if (activeSubFiles.has(entryName)) return;
      const full = join(agentsDir, entryName);
      const st = await lstat(full).catch(() => null);
      if (st && !st.isSymbolicLink()) {
        await rm(full, { recursive: true, force: true });
      }
    }),
  );
  const tasks: Promise<unknown>[] = [
    mirrorChildren(originalConfig, config, ["extensions", "agents"]),
    mirrorChildren(join(originalConfig, "extensions"), extensions, [name]),
    mirrorChildren(join(originalConfig, "agents"), agentsDir, stagedSubagentFiles),
    link(join(original, ".agents"), join(home, ".agents")),
    stageLibrary(library, join(extension, "GEMINI.md"), join(extension, "skills"), { executor: "gemini" }),
    writeOwnedIfChanged(
      join(extension, "hooks", "hooks.json"),
      JSON.stringify({ hooks: libraryJsonHooks("gemini", library.hooks) }),
    ),
    writeOwnedIfChanged(
      join(extension, "gemini-extension.json"),
      JSON.stringify({ name, version: "1.0.0", ...(library.instructions ? { contextFileName: "GEMINI.md" } : {}) }),
    ),
  ];
  if (library.subagents?.length) {
    tasks.push(
      Promise.all(
        library.subagents.map((sub) =>
          writeOwnedIfChanged(join(agentsDir, `${sub.name}.md`), renderSubagentFile("gemini-md", sub)),
        ),
      ),
    );
  }
  await Promise.all(tasks);
  return {
    ...env,
    GEMINI_CLI_HOME: home,
    ...(library.skills.length ? { RAMULUS_SKILLS_DIR: join(extension, "skills") } : {}),
  };
}
