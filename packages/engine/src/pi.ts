import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { ExtensionToolContext, ResolvedResource } from "@earendil-works/pi-coding-agent";
import {
  AgentFailure,
  LibraryMcp,
  LibrarySkill,
  type SlashCommand,
  type StartOptions,
  type TurnInput,
} from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import { type PiToolOutput, startPiExtensionHost } from "./pi-extension-host.ts";
import { type BuiltinToolResult, extractToolImages, truncateToolText } from "./tools.ts";
import type { EngineProviderConfig, EngineProviderKind, EngineToolDefinition } from "./types.ts";

export interface PiImportOptions {
  agentDir?: string;
  trustedProject?: string;
  allowMcpServers?: readonly string[];
  native?: { allow: readonly string[] } & (
    | { context: Pick<ExtensionToolContext, "cwd" | "tools" | "executeTool"> }
    | { extensions: readonly string[] }
  );
}

interface NativeTool {
  definition: EngineToolDefinition;
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<BuiltinToolResult>;
}

export interface PiProfile {
  provider: string | undefined;
  configuredProviders: string[];
  model: string | undefined;
  effort: string | undefined;
  defaultTools: string[] | undefined;
  codemodeInlineBudget: number;
  systemPrompt: string | undefined;
  append: string;
  skills: LibrarySkill[];
  commands: SlashCommand[];
  extensions: string[];
  models: { id: string; name: string; api: string; contextWindow: number }[];
  servers: { name: string; server: LibraryMcp; visible: (tool: string) => boolean }[];
  diagnostics: string[];
  tools: Map<string, NativeTool>;
  expand(input: TurnInput): TurnInput;
}

function agentDirectory(options: PiImportOptions, env: NodeJS.ProcessEnv) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const path = options.agentDir || env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
  return resolve(path.startsWith("~/") ? join(home, path.slice(2)) : path);
}

function readText(file: string) {
  if (!existsSync(file)) return undefined;
  const info = statSync(file);
  if (!info.isFile() || info.size > 1024 * 1024)
    throw new AgentFailure("library_configuration", `Invalid or oversized Pi resource: ${basename(file)}`);
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

function readObject(file: string): Record<string, unknown> {
  const raw = readText(file);
  if (raw === undefined) return {};
  try {
    const parsed = JSON.parse(
      basename(file) === "models.json" ? stripJsonComments(raw, { trailingCommas: true }) : raw,
    );
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw new AgentFailure("library_configuration", `Invalid Pi configuration in ${basename(file)}`);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const importedSkills = new WeakSet<LibrarySkill>();

export function isPiSkill(skill: LibrarySkill) {
  return importedSkills.has(skill);
}

function readReferences(baseDir: string) {
  const root = join(baseDir, "references");
  const references: Record<string, string> = Object.create(null);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return references;
  let remaining = 1_048_576;
  let files = 0;
  function collect(path: string, prefix: string, depth: number) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (files >= 32 || remaining <= 0) return;
      const key = prefix + entry.name;
      if (key.length > 160 || !/^[a-z0-9][a-z0-9_-]*(?:\.md)?$/i.test(entry.name)) continue;
      const target = join(path, entry.name);
      if (entry.isDirectory() && depth < 4 && !entry.name.includes(".")) collect(target, `${key}/`, depth + 1);
      if (!entry.isFile() || !/\.md$/i.test(key) || entry.isSymbolicLink()) continue;
      const size = statSync(target).size;
      if (size > Math.min(remaining, 65_536)) continue;
      references[key] = readText(target) ?? "";
      remaining -= size;
      files++;
    }
  }
  collect(root, "", 0);
  return references;
}

function readSettings(dir: string, diagnostics: string[]) {
  const source = readObject(join(dir, "settings.json"));
  delete source.npmCommand;
  const invalid = () => new AgentFailure("library_configuration", "Invalid Pi settings.json field.");
  for (const key of ["defaultModel", "defaultProvider", "defaultThinkingLevel"]) {
    const value = source[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) throw invalid();
  }
  for (const key of ["defaultTools", "prompts", "extensions", "themes", "skills"]) {
    const value = source[key];
    if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== "string")))
      throw invalid();
  }
  if (source.packages !== undefined) {
    if (!Array.isArray(source.packages)) throw invalid();
    source.packages = source.packages.filter((entry) => {
      const spec = typeof entry === "string" ? entry : record(entry).source;
      if (typeof spec !== "string" || !spec.trim()) throw invalid();
      if (!spec.startsWith("npm:")) return true;
      const name = /^npm:\s*((?:@[\w.-]+\/)?[\w.-]+)(?:@.*)?$/.exec(spec)?.[1];
      if (
        name &&
        !name.split("/").some((part) => part === "." || part === "..") &&
        existsSync(join(dir, "npm", "node_modules", name))
      )
        return true;
      diagnostics.push("Skipped a Pi npm package without a managed installation.");
      return false;
    });
  }
  return source;
}

export function piUserDefaults(options: PiImportOptions, env: NodeJS.ProcessEnv) {
  const settings = readSettings(agentDirectory(options, env), []);
  const provider = typeof settings.defaultProvider === "string" ? settings.defaultProvider : undefined;
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel : undefined;
  const level = provider && model ? record(settings.modelThinkingLevels)[`${provider}/${model}`] : undefined;
  const effort = level ?? settings.defaultThinkingLevel;
  return { provider, model, effort: typeof effort === "string" ? effort : undefined };
}

function readMcpServers(
  agentDir: string,
  projectDir: string | undefined,
  allow: readonly string[],
  diagnostics: string[],
) {
  if (!allow.length) return [];
  const user = record(readObject(join(agentDir, "mcp.json")).mcpServers);
  const project = projectDir ? record(readObject(join(projectDir, "mcp.json")).mcpServers) : {};
  const servers: PiProfile["servers"] = [];
  for (const name of new Set(allow)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new AgentFailure("library_configuration", "Invalid Pi MCP server name.");
    const base = record(user[name]);
    const override = record(project[name]);
    const entry =
      override.command || override.url || override.type
        ? override
        : {
            ...base,
            enabled: override.enabled ?? base.enabled,
            exposure: override.exposure ?? base.exposure,
            toolExposure: override.toolExposure ?? base.toolExposure,
          };
    const exposure = record(entry.toolExposure);
    const modes = ["hidden", "direct", "deferred", "codemode"];
    if (entry.enabled === false || (entry.exposure === "hidden" && !Object.keys(exposure).length)) continue;
    const hidden = Object.entries(exposure).flatMap(([tool, mode]) =>
      mode === "hidden" && !tool.includes("*") ? [tool] : [],
    );
    const patterns = Object.entries(exposure)
      .filter(([key]) => key.includes("*"))
      .map(([key, mode]) => ({
        pattern: new RegExp(
          `^${key
            .split("*")
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join(".*")}$`,
        ),
        mode,
      }));
    const env = Object.entries(record(entry.env)).map(([key, value]) => ({
      name: key,
      variable:
        typeof value === "string"
          ? (/^\$\{([A-Za-z_]\w*)\}$/.exec(value)?.[1] ?? /^\$([A-Za-z_]\w*)$/.exec(value)?.[1])
          : undefined,
    }));
    const headers = Object.entries(record(entry.headers)).map(([key, value]) => ({ name: key, value }));
    const unsupported =
      entry.cwd ||
      entry.oauth ||
      entry.auth ||
      (entry.protocol && entry.protocol !== "auto") ||
      (entry.type && !["http", "streamable-http", "stdio"].includes(String(entry.type))) ||
      (entry.type && (entry.type === "stdio") !== Boolean(entry.command)) ||
      (entry.command && entry.url) ||
      (entry.exposure !== undefined && !modes.includes(String(entry.exposure))) ||
      Object.values(exposure).some((mode) => !modes.includes(String(mode))) ||
      (entry.enabled !== undefined && typeof entry.enabled !== "boolean") ||
      (entry.toolExposure !== undefined && entry.toolExposure !== exposure) ||
      (entry.command ? entry.headers : entry.env) ||
      env.some((item) => !item.variable || /^RAMULUS_/i.test(item.variable) || /^RAMULUS_/i.test(item.name)) ||
      headers.some(
        (item) => typeof item.value !== "string" || item.value.startsWith("!") || /\$\{RAMULUS_/i.test(item.value),
      );
    const parsed = LibraryMcp.safeParse(
      entry.command
        ? { transport: "stdio", command: entry.command, args: entry.args ?? [], env, disabledTools: hidden }
        : { transport: "http", url: entry.url, headers, bearerTokenEnv: null, disabledTools: hidden },
    );
    if (unsupported || !parsed.success) {
      diagnostics.push(`Skipped unknown or unsupported Pi MCP server "${name}".`);
      continue;
    }
    servers.push({
      name,
      server: parsed.data,
      visible(tool) {
        const mode = Object.hasOwn(exposure, tool)
          ? exposure[tool]
          : patterns.find((item) => item.pattern.test(tool))?.mode;
        return (mode ?? entry.exposure) !== "hidden";
      },
    });
  }
  return servers;
}

function templateArgs(raw: string) {
  const args: string[] = [];
  let value = "";
  let quote = "";
  let started = false;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (!char) continue;
    if (quote) {
      if (char === quote) quote = "";
      else if (char === "\\" && raw[index + 1] === quote) {
        value += quote;
        index++;
      } else value += char;
    } else if (!started && (char === '"' || char === "'") && raw.includes(char, index + 1)) {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(value);
      started = false;
      value = "";
    } else {
      value += char;
      started = true;
    }
  }
  if (started) args.push(value);
  return args;
}

function renderTemplate(body: string, raw: string) {
  const args = templateArgs(raw);
  return body.replace(
    /\$(?:\{(@|ARGUMENTS|\d+):-([^}]*)\}|\{@:(\d+)(?::(\d+))?\}|(@|ARGUMENTS|\d+))/g,
    (_match, key, fallback, from, length, token) => {
      if (from) {
        const start = Math.max(0, Number(from) - 1);
        return args.slice(start, length ? start + Number(length) : undefined).join(" ");
      }
      const target = key || token;
      const value = target === "@" || target === "ARGUMENTS" ? args.join(" ") : args[Number(target) - 1];
      return value || fallback || "";
    },
  );
}

function allowedNativeName(name: string) {
  return (
    /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,59}$/.test(name) &&
    !/^(?:codemode|tool_search|read|write|edit|bash|ls|grep|find|powershell)$|^mcp__/i.test(name)
  );
}

function nativeTool(
  definition: EngineToolDefinition,
  invoke: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<PiToolOutput>,
): NativeTool {
  return {
    definition: { ...definition, name: `pi__${definition.name}` },
    async execute(args, signal) {
      signal.throwIfAborted();
      const { content, structuredContent, isError } = await invoke(definition.name, args, signal);
      const output = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      return {
        output: truncateToolText(output || JSON.stringify(structuredContent ?? null)),
        structuredContent,
        images: extractToolImages(content),
        isError,
        diffs: null,
        locations: [],
        exitCode: null,
      };
    },
  };
}

function nativeTools(native: PiImportOptions["native"], cwd: string) {
  const tools = new Map<string, NativeTool>();
  if (!native || !("context" in native)) return tools;
  const { context, allow } = native;
  if (realpathSync(context.cwd) !== realpathSync(cwd))
    throw new AgentFailure("library_configuration", "Pi tools require the same workspace.");
  for (const tool of context.tools) {
    if (!allow.includes(tool.name) || !allowedNativeName(tool.name)) continue;
    const bridge = nativeTool(
      { name: tool.name, description: tool.description, inputSchema: tool.parameters as Record<string, unknown> },
      async (name, args, signal) => {
        const { result, isError } = await context.executeTool(name, args, { signal });
        return { ...result, isError };
      },
    );
    tools.set(bridge.definition.name, bridge);
  }
  return tools;
}

export async function attachPiExtensions(
  profile: PiProfile,
  options: PiImportOptions,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const native = options.native;
  if (!native || !("extensions" in native) || !native.allow.length || !native.extensions.length) return;
  const allow = [...new Set(native.allow)];
  const paths = [...new Set(native.extensions)];
  if (allow.some((name) => !allowedNativeName(name)))
    throw new AgentFailure("library_configuration", "Invalid or reserved Pi tool name.");
  if (
    paths.some(
      (path) =>
        !isAbsolute(path) ||
        !profile.extensions.includes(path) ||
        !lstatSync(path, { throwIfNoEntry: false })?.isFile(),
    )
  )
    throw new AgentFailure("library_configuration", "Select enabled Pi extension files from this workspace's profile.");
  const host = await startPiExtensionHost({ paths, allow, cwd, agentDir: agentDirectory(options, env) });
  for (const definition of host.definitions) {
    const tool = nativeTool(definition, host.execute);
    profile.tools.set(tool.definition.name, tool);
  }
  return async () => {
    profile.tools.clear();
    await host.close();
  };
}

export async function loadPiProfile(
  cwd: string,
  options: PiImportOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<PiProfile> {
  const { SettingsManager, DefaultPackageManager, loadSkills, parseFrontmatter } = await import(
    "@earendil-works/pi-coding-agent"
  );
  const agentDir = agentDirectory(options, env);
  const projectTrusted = Boolean(options.trustedProject && realpathSync(options.trustedProject) === realpathSync(cwd));
  const projectDir = join(cwd, ".pi");
  const diagnostics: string[] = [];
  const settings = SettingsManager.fromStorage(
    {
      withLock(scope, consume) {
        const source = readSettings(scope === "global" ? agentDir : projectDir, diagnostics);
        consume(JSON.stringify(source));
      },
    },
    { projectTrusted },
  );
  const errors = settings.drainErrors();
  if (errors.length)
    throw new AgentFailure("library_configuration", `Cannot read Pi ${errors[0]?.scope} settings.json`);
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: settings, builtinExtensions: ["mcp"] });
  const resources = await manager.resolve(async () => {
    diagnostics.push("Skipped a Pi package that is not installed.");
    return "skip";
  });
  const include = (resource: ResolvedResource) =>
    resource.enabled &&
    (resource.metadata.scope === "user" || projectTrusted) &&
    (resource.metadata.origin === "package" || basename(resource.metadata.baseDir ?? "") !== ".agents");
  const discovered = loadSkills({
    cwd,
    agentDir,
    includeDefaults: false,
    skillPaths: resources.skills.filter(include).map((entry) => entry.path),
  });
  const skills: LibrarySkill[] = [];
  const commands: SlashCommand[] = [];
  const templates = new Map<string, string>();
  for (const skill of discovered.skills) {
    const content = readText(skill.filePath);
    if (!content) continue;
    const parsed = LibrarySkill.safeParse({
      kind: "skill",
      name: skill.name,
      description: skill.description,
      linkedDir: skill.baseDir,
      text: parseFrontmatter(content).body,
      references: basename(skill.filePath) === "SKILL.md" ? readReferences(skill.baseDir) : {},
      disableModelInvocation: skill.disableModelInvocation,
      userInvocable: settings.getEnableSkillCommands(),
      routerPolicy: "routed",
    });
    if (!parsed.success) {
      diagnostics.push("Skipped a Pi skill outside the Library skill format or size limits.");
      continue;
    }
    importedSkills.add(parsed.data);
    skills.push(parsed.data);
    if (settings.getEnableSkillCommands())
      commands.push({
        id: `pi:skill:${skill.name}`,
        name: skill.name,
        invokeText: `/skill:${skill.name}`,
        description: skill.description,
        nativePath: skill.filePath,
        source: "agent_skill",
        execution: "prompt",
        behavior: "insert_chip",
        availableWhileRunning: true,
      });
  }
  for (const resource of resources.prompts.filter(include)) {
    const name = basename(resource.path, ".md");
    if (templates.has(name)) continue;
    const content = readText(resource.path);
    if (!content) continue;
    const { frontmatter, body } = parseFrontmatter(content);
    templates.set(name, body);
    commands.push({
      id: `pi:prompt:${name}`,
      name,
      nativePath: resource.path,
      scope: resource.metadata.scope,
      description:
        typeof frontmatter.description === "string"
          ? frontmatter.description
          : (body.trim().split("\n")[0]?.slice(0, 160) ?? ""),
      ...(typeof frontmatter["argument-hint"] === "string" ? { argumentHint: frontmatter["argument-hint"] } : {}),
      source: "agent_prompt",
      execution: "prompt",
      behavior: "insert_chip",
      availableWhileRunning: true,
    });
  }
  const preferred = (file: string) =>
    (projectTrusted ? readText(join(projectDir, file)) : undefined) ?? readText(join(agentDir, file));
  const provider = settings.getDefaultProvider();
  const model = settings.getDefaultModel();
  const thinking = provider && model ? settings.getModelThinkingLevel(provider, model) : undefined;
  const { providers, configuredProviders } = await piProviderCatalog(options, env, [], provider, diagnostics);
  const budget = settings.getSettings().codemode?.inlineBudget;
  const mcpEnabled = resources.extensions.some((entry) => entry.path === "builtin:mcp" && entry.enabled);
  const instructions = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]
    .map((file) => join(agentDir, file))
    .find((file) => existsSync(file));
  if (discovered.diagnostics.length) diagnostics.push(`Pi skill diagnostics: ${discovered.diagnostics.length}`);
  return {
    provider,
    configuredProviders,
    model,
    effort: typeof thinking === "string" ? thinking : settings.getDefaultThinkingLevel(),
    defaultTools: settings.getDefaultTools(),
    codemodeInlineBudget: typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : 0,
    systemPrompt: preferred("SYSTEM.md"),
    append: [instructions ? readText(instructions) : undefined, preferred("APPEND_SYSTEM.md")]
      .filter(Boolean)
      .join("\n\n"),
    commands,
    models: providers.flatMap((entry) =>
      [...(entry.modelRoutes?.values() ?? [])].flatMap(({ piModel }) =>
        piModel
          ? [
              {
                id: `${entry.id}/${piModel.id}`,
                name: piModel.name,
                api: piModel.api,
                contextWindow: piModel.contextWindow,
              },
            ]
          : [],
      ),
    ),
    skills,
    diagnostics,
    tools: nativeTools(options.native, cwd),
    servers: readMcpServers(
      agentDir,
      projectTrusted ? projectDir : undefined,
      mcpEnabled ? (options.allowMcpServers ?? []) : [],
      diagnostics,
    ),
    extensions: resources.extensions
      .filter((entry) => include(entry) && entry.path !== "builtin:mcp")
      .map((entry) => entry.path),
    expand(input) {
      const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(input.text);
      const name = match?.[1];
      if (!name) return input;
      const raw = match?.[2] ?? "";
      const template = templates.get(name);
      if (template !== undefined) return { ...input, text: renderTemplate(template, raw) };
      const skill =
        name.startsWith("skill:") && skills.find((item) => item.name === name.slice(6) && item.userInvocable);
      if (!skill) return input;
      return {
        ...input,
        text: raw,
        mentions: [...input.mentions, { kind: "skill", ref: skill.name, label: skill.name }],
      };
    },
  };
}

export function adoptPiProfile(opts: StartOptions, pi: PiProfile): StartOptions {
  const library = opts.library ?? {
    directory: opts.cwd,
    instructions: "",
    skills: [],
    servers: [],
    hooks: [],
    guidanceScenario: "default" as const,
  };
  const existing = new Set(library.skills.map((skill) => skill.name.toLowerCase()));
  const serverNames = new Set(library.servers.map((entry) => entry.name.replace(/-/g, "_")));
  const servers = pi.servers.filter((entry) => {
    const key = entry.name.replace(/-/g, "_");
    if (serverNames.has(key)) return false;
    serverNames.add(key);
    return true;
  });
  return {
    ...opts,
    effort: opts.effort ?? (opts.model ? null : (pi.effort ?? null)),
    library: {
      ...library,
      instructions: [library.instructions, pi.append].filter(Boolean).join("\n\n"),
      skills: [...library.skills, ...pi.skills.filter((skill) => !existing.has(skill.name.toLowerCase()))],
      servers: [...library.servers, ...servers],
    },
  };
}

const PROVIDER_APIS = new Map<string, EngineProviderKind>([
  ["openai-completions", "openai-compatible"],
  ["openai-responses", "openai-compatible"],
  ["anthropic-messages", "anthropic"],
  ["google-generative-ai", "gemini"],
]);

function credential(value: unknown, env: NodeJS.ProcessEnv) {
  if (typeof value !== "string" || value.startsWith("!")) return undefined;
  let missing = false;
  const result = value.replace(/\$(?:\{([a-zA-Z_]\w*)\}|([a-zA-Z_]\w*)|([!$]))/g, (_match, braced, plain, escaped) => {
    if (escaped) return escaped;
    const key = braced ?? plain;
    if (!Object.hasOwn(env, key) || !env[key] || /^RAMULUS_/i.test(key)) missing = true;
    return env[key] ?? "";
  });
  return missing ? undefined : result;
}

const API_KEY_NAMES = new Map([
  ["openai", "OPENAI_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["google", "GEMINI_API_KEY"],
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["groq", "GROQ_API_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
  ["xai", "XAI_API_KEY"],
]);

function piHeaders(env: NodeJS.ProcessEnv, ...sources: unknown[]) {
  const headers = new Headers();
  for (const source of sources) {
    if (source !== undefined && source !== record(source)) return;
    for (const [name, value] of Object.entries(record(source))) {
      const resolved = credential(value, env);
      if (resolved === undefined) return;
      try {
        headers.set(name, resolved);
      } catch {
        return;
      }
    }
  }
  return Object.fromEntries(headers);
}

function endpointFor(kind: EngineProviderKind, url: string) {
  if (!URL.canParse(url) || /[{}]/.test(url)) return;
  const address = new URL(url);
  if (
    !["https:", "http:"].includes(address.protocol) ||
    address.username ||
    address.password ||
    address.search ||
    address.hash
  )
    return;
  const endpoint = url.replace(/\/+$/, "");
  return kind === "anthropic"
    ? endpoint.replace(/\/v1$/, "")
    : kind === "gemini"
      ? endpoint.replace(/\/v1beta$/, "")
      : endpoint;
}

export async function resolvePiProviders(
  options: PiImportOptions,
  env: NodeJS.ProcessEnv,
  existing: EngineProviderConfig[],
  preferred = piUserDefaults(options, env).provider,
) {
  return (await piProviderCatalog(options, env, existing, preferred, [])).providers;
}

async function piProviderCatalog(
  options: PiImportOptions,
  env: NodeJS.ProcessEnv,
  existing: EngineProviderConfig[],
  preferred: string | undefined,
  diagnostics: string[],
) {
  const modelsPath = join(agentDirectory(options, env), "models.json");
  const { providers = {} } = readObject(modelsPath);
  if (!providers || typeof providers !== "object" || Array.isArray(providers))
    throw new AgentFailure("library_configuration", "Expected a providers object in Pi models.json.");
  const entries = new Map(Object.entries(providers));
  const configuredProviders = new Set(entries.keys());
  if (preferred) configuredProviders.add(preferred);
  const result = { providers: [...existing], configuredProviders: [...configuredProviders] };
  if (preferred && API_KEY_NAMES.has(preferred) && !entries.has(preferred)) entries.set(preferred, {});
  if (!entries.size) return result;
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { InMemoryCredentialStore, InMemoryModelsStore } = await import("@earendil-works/pi-ai");
  const runtime = await ModelRuntime.create({
    modelsPath,
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    refreshOnCreate: false,
  });
  try {
    if (runtime.getError()) {
      diagnostics.push("Pi could not validate models.json. Check the provider APIs and model declarations.");
      return result;
    }
    for (const [id, value] of entries) {
      if (!id.trim() || id.includes("/") || result.providers.some((entry) => entry.id === id || entry.provider === id))
        continue;
      const config = record(value);
      const models = runtime.getModels(id);
      const declared = new Map<string, Record<string, unknown>>();
      if (Array.isArray(config.models))
        for (const item of config.models) {
          if (typeof item?.id === "string" && (!item.type || item.type === "chat")) declared.set(item.id, record(item));
        }
      const implicitKey = API_KEY_NAMES.get(id);
      const allowImplicit = implicitKey && !config.baseUrl && ![...declared.values()].some((item) => item.baseUrl);
      const key = credential(config.apiKey ?? (allowImplicit ? `$${implicitKey}` : ""), env);
      const headers = piHeaders(env, config.headers);
      if (key === undefined || !headers || (config.authHeader && !key) || config.oauth || /[\r\n]/.test(key)) {
        diagnostics.push(`Skipped unavailable credentials or authentication for Pi provider "${id}".`);
        continue;
      }
      if (config.authHeader && key) headers.authorization = `Bearer ${key}`;
      const routes = new Map<string, EngineProviderConfig>();
      for (const model of models) {
        const kind = PROVIDER_APIS.get(model.api);
        const baseUrl = kind && endpointFor(kind, model.baseUrl);
        const override = record(record(config.modelOverrides)[model.id]);
        const resolved = piHeaders(
          env,
          config.headers,
          model.headers,
          declared.get(model.id)?.headers,
          override.headers,
        );
        const sampling = [model.samplingParams, ...Object.values(model.samplingParamsByThinkingLevel ?? {})];
        if (
          !kind ||
          !baseUrl ||
          !resolved ||
          !model.id.trim() ||
          sampling.some((params) =>
            Object.keys(params ?? {}).some((key) =>
              [
                "model",
                "messages",
                "input",
                "tools",
                "instructions",
                "stream",
                "store",
                "previous_response_id",
              ].includes(key),
            ),
          )
        )
          continue;
        if (config.authHeader && key) resolved.authorization = `Bearer ${key}`;
        routes.set(model.id, {
          id,
          provider: id,
          label: typeof config.name === "string" ? config.name : id,
          kind,
          apiKey: key,
          baseUrl,
          headers: resolved,
          openAiBaseUrlIsApiRoot: true,
          source: "native_store",
          piModel: model,
        });
      }
      if (!routes.size || routes.size < models.length)
        diagnostics.push(
          `Some models for Pi provider "${id}" have unsupported APIs, endpoints, headers or sampling parameters.`,
        );
      const first = routes.values().next().value;
      if (!first) continue;
      const catalogOnly =
        first.piModel?.api === "openai-responses" ||
        routes.size !== models.length ||
        [...routes.values()].some(
          (route) =>
            route.piModel?.api !== first.piModel?.api ||
            route.baseUrl !== first.baseUrl ||
            JSON.stringify(route.headers) !== JSON.stringify(headers),
        );
      const { piModel, ...base } = first;
      result.providers.push({ ...base, headers, modelRoutes: routes, catalogOnly, defaultModels: [...routes.keys()] });
    }
  } finally {
    await runtime.dispose();
  }
  return result;
}
