// Ramulus MCP Router: Streamable HTTP aggregator with shared process pool, idle reaping,
// disabledTools enforcement, bilingual on-demand tool discovery (`find_tools` / `call_tool`),
// and isolated sandboxed `run_code` Code Mode.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { windowsEnv } from "@ramulus/agents";
import { normalizeWindowsEnv } from "@ramulus/agents/launch";
import {
  type LibraryEntry,
  type LibrarySkill,
  type McpRouterConnectAgent,
  type McpRouterConnectExternal,
  type McpRouterConnectInfo,
  type McpRouterStatus,
  type NativeSyncStatus,
  resolveLibraryTarget,
} from "@ramulus/core";
import {
  connectMcpServer,
  type McpServerConnection,
  type McpToolCallResult,
  type McpToolDefinition,
} from "@ramulus/mcp-client";
import { hostPerfEnd, hostPerfStart } from "../../perf-instrumentation.ts";
import type { SecretVault } from "../../security/vault.ts";
import { isElectronAsNode } from "../../util/cli-shim.ts";
import { newId } from "../../util/ids.ts";
import type { CommandStore } from "../ports.ts";
import { resolveEntryResource } from "./catalog.ts";
import {
  loadLoginShellEnv,
  type McpHealthService,
  mcpConnectionIdentity,
  resolveLibraryMcpConfig,
} from "./mcp-health.ts";
import type { McpOAuthService } from "./mcp-oauth.ts";
import { McpToolCards } from "./mcp-tool-cards.ts";
import { extractSkillMetadataFromDir, type SkillStoreService } from "./skill-store.ts";

const IDLE_MS = 10 * 60_000;
const PRUNE_EVERY_MS = 15_000;
const CARD_BATCH_MS = 10_000;
const MAX_STARTS = 4;
const MAX_ROUTES = 4096;
const AGENT_PREFIX = "mcp__ramulus__";
const LIST_TIMEOUT_MS = 40_000;
const CALL_TIMEOUT_MS = 50_000;

/** Resolves the sandboxed `run_code` worker whether running from source (`.ts`) or bundled (`main.mjs` + `mcp-code-worker.mjs`). */
export function resolveMcpCodeWorkerScript(fromUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(fromUrl));
  const candidates = [
    join(here, "mcp-code-worker.mjs"),
    join(here, "mcp-code-worker.ts"),
    join(here, "mcp-code-worker.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return join(here, "mcp-code-worker.ts");
}

/** Builds the strict minimal environment allowlist for the sandboxed `run_code` worker. */
export function buildMcpCodeWorkerEnv(
  env: NodeJS.ProcessEnv = process.env,
  versions: NodeJS.ProcessVersions = process.versions,
): NodeJS.ProcessEnv {
  const electronAsNode = isElectronAsNode(env, versions);
  return {
    PATH: env.PATH ?? "",
    ...(electronAsNode ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
}

/** Agents with native MCP tool search/deferral that prefer receiving full tool catalogs. */
const SELF_SEARCH_EXECUTORS = new Set(["claude", "codex", "pi", "omp", "agy"]);

const ASCII_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "in",
  "on",
  "for",
  "and",
  "or",
  "with",
  "by",
  "is",
  "it",
  "my",
  "do",
  "get",
  "run",
  "use",
]);

const CJK_STOP_CHARS = new Set([
  "我",
  "帮",
  "给",
  "把",
  "的",
  "了",
  "一",
  "个",
  "下",
  "请",
  "用",
  "去",
  "做",
  "这",
  "那",
]);

interface BackendSlot {
  identity: string;
  tokenVersion: string;
  entryId: string;
  revision: number;
  name: string;
  conn: McpServerConnection | null;
  connecting: Promise<McpServerConnection> | null;
  tools: McpToolDefinition[];
  description: string;
  lastUsedAt: number;
}

type Scope = { executor?: string | null; workspaceId?: string | null };
type StartPriority = "call" | "discovery";
type ServerEntry = LibraryEntry & { resource: Extract<LibraryEntry["resource"], { kind: "mcp" }> };

interface RoutedToolEntry {
  scope: Scope;
  generation: number;
  qualifiedOnly: boolean;
  acceptsAgentPrefix: boolean;
  identity: string;
  routerName: string;
  serverName: string;
  entryId: string;
  revision: number;
  toolName: string;
  definition: McpToolDefinition;
}

function poolKey(entryId: string, revision: number): string {
  return `${entryId}@${revision}`;
}

function sanitizeSegment(raw: string): string {
  return raw.replaceAll(/[^A-Za-z0-9_-]/g, "_");
}

function tokenizeQuery(query: string): { ascii: string[]; cjk: string[] } {
  const ascii: string[] = [];
  const cjk: string[] = [];
  const lower = query.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_-]+/g)) {
    const w = m[0];
    if (w.length >= 2 && !ASCII_STOP_WORDS.has(w)) ascii.push(w);
  }
  const cjkChunks = lower.match(/[\u4e00-\u9fff\u3040-\u30ff]+/g) ?? [];
  for (const chunk of cjkChunks) {
    const clean = [...chunk].filter((ch) => !CJK_STOP_CHARS.has(ch)).join("");
    if (!clean) continue;
    if (clean.length <= 2) {
      cjk.push(clean);
    } else {
      cjk.push(clean);
      for (let i = 0; i < clean.length - 1; i++) {
        cjk.push(clean.slice(i, i + 2));
      }
    }
  }
  return { ascii: [...new Set(ascii)], cjk: [...new Set(cjk)] };
}

function scoreTool(tool: RoutedToolEntry, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const fullName = tool.routerName.toLowerCase();
  const bare = tool.toolName.toLowerCase();
  const srv = tool.serverName.toLowerCase();
  const desc = tool.definition.description.toLowerCase();
  if (fullName === q || bare === q) return 1000;

  const { ascii, cjk } = tokenizeQuery(query);
  const hay = `${fullName} ${srv} ${desc}`;
  const hayHasCjk = /[\u4e00-\u9fff\u3040-\u30ff]/.test(hay);
  const tokens = hayHasCjk ? [...ascii, ...cjk] : ascii;
  if (tokens.length === 0) return hay.includes(q) ? 10 : 0;

  let score = 0;
  let hits = 0;
  let nameHit = false;
  for (const tok of tokens) {
    const inName = fullName.includes(tok) || bare.includes(tok) || srv.includes(tok);
    const inDesc = desc.includes(tok);
    if (inName) {
      score += 3;
      hits += 1;
      nameHit = true;
    } else if (inDesc) {
      score += 1;
      hits += 1;
    }
  }
  const required = Math.ceil((tokens.length * 2) / 3);
  if (hits < required) return 0;
  if (!nameHit && hits < tokens.length) return 0;
  return score;
}

export interface McpServerEvent {
  entryId: string;
  serverName: string;
  eventKind: string;
  payload: Record<string, unknown>;
  eventId?: string;
}

interface Catalog {
  tools: RoutedToolEntry[];
  servers: Array<{ name: string; description: string; toolNames: string[] }>;
}

function routeNamespace(entry: ServerEntry) {
  // Collision suffixes can truncate the base to 56 characters.
  return `${sanitizeSegment(entry.resource.name)}__`.slice(0, 56);
}

export class McpRouterService {
  readonly #repo: CommandStore;
  readonly #vault: SecretVault;
  readonly #oauth: McpOAuthService;
  readonly #httpFetch: typeof fetch | undefined;
  readonly #mcpHealth: Pick<McpHealthService, "getAllHealth"> | undefined;
  readonly #getHostBaseUrl: (() => string | null) | undefined;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #cards: McpToolCards;
  readonly #skillStore: SkillStoreService | null;
  readonly #onSkillSaved: (() => void) | undefined;
  readonly #getNativeSyncStatus: (() => NativeSyncStatus) | undefined;
  readonly #unsubscribe: () => void;
  readonly #routes = new Map<string, RoutedToolEntry>();
  // A catalog refresh can come from another client of this same scope.
  // Keep name ownership separate from the evictable backend definitions.
  readonly #routeOwners = new Map<string, string>();
  readonly #failures = new Map<string, { identity: string; count: number; until: number }>();
  readonly #pendingDeliveries = new Set<{ target: RoutedToolEntry }>();
  #loginShellEnv: NodeJS.ProcessEnv | undefined;
  #generation = 0;
  #pruneCards = true;
  #starting = 0;
  readonly #waitingCalls = new Map<BackendSlot, () => void>();
  readonly #waitingDiscovery = new Map<BackendSlot, () => void>();
  readonly #pool = new Map<string, BackendSlot>();
  readonly #serverEventListeners = new Set<(event: McpServerEvent) => void>();
  #pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    repo: CommandStore;
    vault: SecretVault;
    oauth: McpOAuthService;
    httpFetch?: typeof fetch;
    mcpHealth?: Pick<McpHealthService, "getAllHealth">;
    getHostBaseUrl?: () => string | null;
    dataDir?: string;
    skillStore?: SkillStoreService;
    onSkillSaved?: () => void;
    getNativeSyncStatus?: () => NativeSyncStatus;
    env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
    now?: () => number;
  }) {
    this.#repo = options.repo;
    this.#vault = options.vault;
    this.#oauth = options.oauth;
    this.#httpFetch = options.httpFetch;
    this.#mcpHealth = options.mcpHealth;
    this.#getHostBaseUrl = options.getHostBaseUrl;
    this.#cards = new McpToolCards(options.dataDir);
    this.#skillStore = options.skillStore ?? null;
    this.#onSkillSaved = options.onSkillSaved;
    this.#getNativeSyncStatus = options.getNativeSyncStatus;
    const envOpt = options.env;
    this.#getEnv = typeof envOpt === "function" ? envOpt : () => envOpt ?? process.env;
    this.#now = options.now ?? (() => Date.now());
    this.#unsubscribe = this.#repo.subscribe((event) => {
      if (
        (event.type === "library.upserted" && event.entry.resource.kind === "mcp") ||
        event.type === "library.removed" ||
        event.type === "library.settings.updated" ||
        event.type === "vault.updated" ||
        event.type === "mcp.oauth.updated"
      ) {
        this.#pruneCards = true;
        // Invalidate the generation but keep the last advertised owner. A
        // collision must not silently transfer a name to another server.
        this.#generation++;
        const id =
          event.type === "library.upserted"
            ? event.entry.id
            : event.type === "library.removed" || event.type === "mcp.oauth.updated"
              ? event.entryId
              : null;
        if (id) {
          for (const key of this.#failures.keys()) {
            if (key.startsWith(`${id}@`)) this.#failures.delete(key);
          }
        }
        // A re-grant can select the very same pinned revision. Once revoked,
        // an in-flight call must stay revoked even if the grant returns.
        for (const call of this.#pendingDeliveries) {
          if (id && call.target.entryId !== id) continue;
          if (
            event.type === "library.removed" ||
            (event.type === "mcp.oauth.updated" && event.status === "disconnected") ||
            !this.authorizedTarget(call.target)
          )
            this.#pendingDeliveries.delete(call);
        }
      }
    });
  }

  #startPruning(): void {
    if (this.#pruneTimer) return;
    this.#pruneTimer = setInterval(
      () =>
        void this.prune().catch((error) => {
          console.error("[mcp-router] scheduled prune failed:", error);
        }),
      PRUNE_EVERY_MS,
    );
    this.#pruneTimer.unref();
  }

  #stopPruning(): void {
    if (this.#pruneTimer) clearInterval(this.#pruneTimer);
    this.#pruneTimer = null;
  }

  async #removeBackend(key: string, slot: BackendSlot): Promise<void> {
    if (this.#pool.get(key) !== slot) return;
    this.#pool.delete(key);
    if (!this.#pool.size) this.#stopPruning();
    await slot.conn?.close().catch(() => undefined);
  }

  private serverForScope(entry: LibraryEntry, scope: Scope): ServerEntry | null {
    if (entry.disabled || entry.offHere || entry.resource.kind !== "mcp") return null;
    if (!scope.executor) {
      if (entry.targets.length && entry.targets.every((t) => t.executor.startsWith("@profile/"))) return null;
      return entry.resource.server.routerPolicy === "direct" ? null : { ...entry, resource: entry.resource };
    }
    const res = resolveLibraryTarget(entry, scope.workspaceId ?? null, scope.executor);
    if (!res.enabled) return null;
    const { resource, revision } = resolveEntryResource<ServerEntry["resource"]>(this.#repo, entry, res);
    if (res.pinnedRevision > 0 && revision !== res.pinnedRevision) return null;
    return resource.server.routerPolicy === "direct" ? null : { ...entry, resource, revision };
  }

  private serversForScope(scope: Scope): ServerEntry[] {
    const out: ServerEntry[] = [];
    for (const entry of this.#repo.library()) {
      const server = this.serverForScope(entry, scope);
      if (server) out.push(server);
    }
    return out;
  }

  private identity(entry: LibraryEntry, baseEnv = this.#getEnv()) {
    const identity = mcpConnectionIdentity(this.#repo, this.#oauth, entry);
    if (entry.resource.kind !== "mcp") return identity;
    // Neither credentials nor a digest derived from them belong on disk.
    // Include environment bindings and Vault references inside stdio args,
    // which can change independently of the Library revision.
    const server = entry.resource.server;
    const inputs: (string | undefined)[] = [];
    const env =
      server.transport === "stdio" && baseEnv === process.env ? { ...this.#loginShellEnv, ...baseEnv } : baseEnv;
    const value = (name: string) => (process.platform === "win32" ? windowsEnv(env, name.toUpperCase()) : env[name]);
    if (server.transport === "stdio") {
      // Even a server with no bindings can select an account from its inherited
      // environment. Keep stdio inventories in memory and ignore shadowed keys.
      // Path expansion reads HOME and USERPROFILE before applying overrides.
      const windows = process.platform === "win32";
      const inherited = windows ? normalizeWindowsEnv(env) : env;
      const shadowed = new Set<string>();
      inputs.push("stdio", value("HOME"), value("USERPROFILE"));
      for (const item of server.localOverride?.env ?? server.env) {
        shadowed.add(windows ? item.name.toUpperCase() : item.name);
        if (!item.credentialId) inputs.push(item.variable, value(item.variable));
      }
      for (const key of Object.keys(inherited).sort()) {
        if (!shadowed.has(key) && inherited[key] !== undefined) inputs.push(key, inherited[key]);
      }
      for (const arg of server.localOverride?.args ?? server.args) {
        for (const match of arg.matchAll(/vault:([A-Za-z0-9_-]+):[A-Za-z0-9_.-]+/g)) {
          const id = match[1];
          if (!id) continue;
          const row = this.#repo.vaultCredential(id);
          inputs.push(id, row?.configRevision ?? String(row?.updatedAt ?? "unavailable"));
        }
      }
      if (server.localOverride) inputs.push(JSON.stringify(server.localOverride));
    } else {
      const account = server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId);
      const bearer = account?.bearerTokenEnv ?? server.bearerTokenEnv;
      if (bearer) inputs.push(bearer, value(bearer));
      if (server.activeHeaderAccountId) inputs.push(server.activeHeaderAccountId);
      for (const header of account?.headers.length ? account.headers : (server.headers ?? [])) {
        inputs.push(header.name, header.value);
        for (const match of header.value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
          if (match[1]) inputs.push(value(match[1]));
        }
      }
    }
    return inputs.length
      ? createHash("sha256")
          .update(JSON.stringify([identity, inputs]))
          .digest("hex")
      : identity;
  }

  #admitStart() {
    // Keep one slot free for a specific target even when a whole catalog stalls.
    const queue = this.#waitingCalls.size ? this.#waitingCalls : this.#waitingDiscovery;
    if (this.#starting >= (queue === this.#waitingCalls ? MAX_STARTS : MAX_STARTS - 1)) return;
    const next = queue.entries().next().value;
    if (!next) return;
    const [slot, resume] = next;
    queue.delete(slot);
    this.#starting++;
    resume();
  }

  async #startBackend<T>(slot: BackendSlot, priority: StartPriority, start: () => Promise<T>): Promise<T> {
    await new Promise<void>((resolve) => {
      const queue = priority === "call" ? this.#waitingCalls : this.#waitingDiscovery;
      queue.set(slot, resolve);
      this.#admitStart();
    });
    try {
      return await start();
    } finally {
      this.#starting--;
      this.#admitStart();
    }
  }

  #failed(key: string, identity: string) {
    const previous = this.#failures.get(key);
    const count = previous?.identity === identity ? Math.min(previous.count + 1, 6) : 1;
    const oldest = this.#failures.keys().next().value;
    if (oldest && this.#failures.size >= 512) this.#failures.delete(oldest);
    this.#failures.set(key, { identity, count, until: this.#now() + 1000 * 2 ** (count - 1) });
  }

  private tokenVersion(entry: LibraryEntry) {
    return entry.resource.kind === "mcp" && entry.resource.server.transport !== "stdio" && entry.resource.server.oauth
      ? this.#oauth.connectionVersion(entry.id)
      : "";
  }

  private reusable(slot: BackendSlot, entry: LibraryEntry, identity: string) {
    return slot.identity === identity && slot.tokenVersion === this.tokenVersion(entry);
  }

  private async ensureBackend(
    entry: ServerEntry,
    priority: StartPriority,
    generation = this.#generation,
  ): Promise<BackendSlot> {
    if (generation !== this.#generation) throw new Error("MCP selection changed");
    const key = poolKey(entry.id, entry.revision);
    const identity = this.identity(entry);
    const failure = this.#failures.get(key);
    if (failure?.identity === identity && failure.until > this.#now()) throw new Error("MCP backend retry deferred");
    const existing = this.#pool.get(key);
    if (existing && this.reusable(existing, entry, identity) && existing.conn) {
      if (existing.connecting) await existing.connecting;
      existing.lastUsedAt = this.#now();
      return existing;
    }
    if (existing && !this.reusable(existing, entry, identity)) {
      await this.#removeBackend(key, existing);
      return this.ensureBackend(entry, priority, generation);
    }
    const existingSlot = this.#pool.get(key);
    const slot =
      existingSlot ??
      (() => {
        const created = {
          identity,
          tokenVersion: this.tokenVersion(entry),
          entryId: entry.id,
          revision: entry.revision,
          name: entry.resource.name,
          conn: null,
          connecting: null,
          tools: [],
          description: "",
          lastUsedAt: this.#now(),
        };
        this.#pool.set(key, created);
        this.#startPruning();
        return created;
      })();
    if (!slot.conn) {
      if (!slot.connecting) {
        slot.connecting = this.#startBackend(slot, priority, async () => {
          // A queued process must not start after its grant was revoked.
          if (generation !== this.#generation || this.#pool.get(key) !== slot)
            throw new Error("MCP connection retired");
          const resolved = await resolveLibraryMcpConfig(entry, entry.resource.server, {
            vault: this.#vault,
            oauth: this.#oauth,
            env: this.#getEnv(),
            httpFetch: this.#httpFetch,
          });
          if (generation !== this.#generation || this.#pool.get(key) !== slot)
            throw new Error("MCP connection retired");
          if (
            slot.identity !== this.identity(entry) ||
            (resolved.config.transport === "stdio" && slot.identity !== this.identity(entry, resolved.baseEnv))
          )
            throw new Error("MCP authorization changed. Refresh the tools.");
          slot.tokenVersion = this.tokenVersion(entry);
          const timeoutMs = entry.resource.server.startupTimeoutSec
            ? entry.resource.server.startupTimeoutSec * 1000
            : LIST_TIMEOUT_MS;
          const conn = await connectMcpServer(entry.resource.name, resolved.config, {
            baseEnv: resolved.baseEnv,
            httpFetch: resolved.httpFetch,
            timeoutMs,
          });
          if (generation !== this.#generation || this.#pool.get(key) !== slot) {
            await conn.close().catch(() => undefined);
            throw new Error("MCP server connection retired during startup");
          }
          slot.conn = conn;
          slot.description =
            conn.serverInfo?.description ?? conn.serverInfo?.instructions?.split("\n")[0]?.slice(0, 140) ?? "";
          slot.tools = await conn.listTools();
          // Initialization and tools/list may have renewed the same HTTP login.
          if (resolved.config.transport === "http" && resolved.httpFetch && resolved.httpFetch !== this.#httpFetch)
            slot.tokenVersion = this.tokenVersion(entry);
          if (this.#pool.get(key) !== slot || !this.reusable(slot, entry, this.identity(entry)))
            throw new Error("MCP server connection retired during discovery");
          slot.lastUsedAt = this.#now();
          this.#failures.delete(key);
          return conn;
        })
          .catch(async (error) => {
            if (generation === this.#generation && this.#pool.get(key) === slot) this.#failed(key, identity);
            await this.#removeBackend(key, slot);
            throw error;
          })
          .finally(() => {
            slot.connecting = null;
          });
      } else if (priority === "call") {
        // Promote the original start so every waiter shares its authorization checks and connection.
        const resume = this.#waitingDiscovery.get(slot);
        if (resume) {
          this.#waitingDiscovery.delete(slot);
          this.#waitingCalls.set(slot, resume);
          this.#admitStart();
        }
      }
      await slot.connecting;
    }
    slot.lastUsedAt = this.#now();
    return slot;
  }

  private async inventory(entry: ServerEntry, priority: StartPriority) {
    const started = hostPerfStart();
    const generation = this.#generation;
    const env = this.#getEnv();
    // Match resolveLibraryMcpConfig's login shell fallback for the default environment.
    if (entry.resource.server.transport === "stdio" && env === process.env)
      this.#loginShellEnv = await loadLoginShellEnv(env);
    const key = poolKey(entry.id, entry.revision);
    const slot = this.#pool.get(key);
    const identity = this.identity(entry, env);
    const cached =
      slot?.conn && !slot.connecting && this.reusable(slot, entry, identity) ? slot : !identity && this.#cards.get(key);
    const fresh = cached ? null : await this.ensureBackend(entry, priority, generation);
    const source = cached || fresh;
    if (!source) throw new Error("MCP inventory unavailable");
    hostPerfEnd("host.tool-card", started, { count: source.tools.length, cacheHit: Boolean(cached) });
    const disabled = new Set(entry.resource.server.disabledTools);
    return {
      entry,
      identity,
      description: source.description,
      definitions: source.tools.filter((t) => !disabled.has(t.name)),
      fresh: !identity ? fresh : null,
    };
  }

  private routeKey(scope: Scope, name: string) {
    return JSON.stringify([scope.executor ?? null, scope.workspaceId ?? null, name]);
  }

  private routeName(
    scope: Scope,
    entry: ServerEntry,
    toolName: string,
    used: Set<string>,
    missing: readonly ServerEntry[],
  ): string | null {
    const base = `${sanitizeSegment(entry.resource.name)}__${sanitizeSegment(toolName)}`.slice(0, 60);
    const owner = JSON.stringify([entry.id, toolName]);
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base.slice(0, 56)}_${n}`;
      if (used.has(name)) continue;
      // An incomplete catalog cannot establish ownership in an ambiguous namespace.
      if (missing.some((other) => name.startsWith(routeNamespace(other)))) return null;
      const key = this.routeKey(scope, name);
      const prior = this.#routeOwners.get(key);
      if (prior !== undefined) {
        if (prior === owner) return name;
        continue;
      }
      if (this.#routeOwners.size < MAX_ROUTES) {
        this.#routeOwners.set(key, owner);
        return name;
      }
      // Never evict a reservation and silently transfer its name. Once full,
      // qualify new names deterministically without retaining more owners.
      const tag = createHash("sha256").update(owner).digest("hex").slice(0, 20);
      const qualified = `${base.slice(0, 40)}__${tag}`;
      if (used.has(qualified) || this.#routeOwners.has(this.routeKey(scope, qualified))) return null;
      return qualified;
    }
  }

  private rememberRoute(scope: Scope, name: string, target: RoutedToolEntry) {
    const key = this.routeKey(scope, name);
    if (!this.#routes.has(key) && this.#routes.size >= MAX_ROUTES) {
      const first = this.#routes.keys().next().value;
      if (first !== undefined) this.#routes.delete(first);
    }
    this.#routes.set(key, target);
  }

  private async collectTools(scope: Scope, callName?: string, full = false): Promise<Catalog> {
    let unprefixed: string | undefined;
    if (callName) {
      const key = this.routeKey(scope, callName);
      const cached = this.#routes.get(key);
      if (cached?.generation === this.#generation) return { tools: [cached], servers: [] };
      if (callName.startsWith(AGENT_PREFIX) && !this.#routeOwners.has(key)) {
        unprefixed = callName.slice(AGENT_PREFIX.length);
        const route = this.#routes.get(this.routeKey(scope, unprefixed));
        if (route?.generation === this.#generation && route.acceptsAgentPrefix) return { tools: [route], servers: [] };
      }
    }
    const generation = this.#generation;
    if (this.#pruneCards) this.retainCards();
    const all = this.serversForScope(scope);
    // A literal server/tool name can itself start with the Agent prefix. Include
    // undiscovered servers in this check, even when only one inventory is loaded.
    const literalNamespaces = all
      .map(routeNamespace)
      .filter((ns) => ns.startsWith(AGENT_PREFIX) || AGENT_PREFIX.startsWith(ns));
    const acceptsPrefix = (name: string) => !literalNamespaces.some((ns) => (AGENT_PREFIX + name).startsWith(ns));
    const lookup = unprefixed && acceptsPrefix(unprefixed) ? unprefixed : callName;
    const candidates = lookup && !full ? all.filter((entry) => lookup.startsWith(routeNamespace(entry))) : [];
    const priority = candidates.length === 1 ? "call" : "discovery";
    const entries = priority === "call" ? candidates : all;
    // Keep unfinished batches private. A stalled peer must not keep the
    // completed inventories off disk indefinitely. Later arrivals form a new batch.
    const pending = new Map<ServerEntry, BackendSlot>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const publish = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (this.#generation !== generation) return;
      for (const [entry, fresh] of pending) {
        const key = poolKey(entry.id, entry.revision);
        if (this.#pool.get(key) === fresh && !this.identity(entry)) this.cacheInventory(key, fresh);
      }
      pending.clear();
      await this.#cards.flush();
    };
    const inventories = await Promise.all(
      entries.map(async (entry) => {
        const inventory = await this.inventory(entry, priority).catch(() => null);
        if (inventory?.fresh && this.#generation === generation) {
          pending.set(entry, inventory.fresh);
          timer ??= setTimeout(() => void publish().catch(() => {}), CARD_BATCH_MS).unref();
        }
        return inventory;
      }),
    );
    await publish();
    if (this.#generation !== generation || !this.#repo.librarySettings().mcpRouter.enabled)
      return { tools: [], servers: [] };

    // Assign unclaimed suffixes in Library order. Never renumber a surviving
    // tool when its former neighbour disappears or the catalog is reordered.
    const used = new Set<string>();
    const tools: RoutedToolEntry[] = [];
    const servers: Catalog["servers"] = [];
    const available = new Set(inventories.map((inventory) => inventory?.entry));
    const missing = all.filter((entry) => !available.has(entry));
    for (const inventory of inventories) {
      if (!inventory) continue;
      const { entry, identity, description, definitions } = inventory;
      if (identity !== this.identity(entry)) return { tools: [], servers: [] };
      const visibleNames: string[] = [];
      for (const definition of definitions) {
        const routerName = this.routeName(scope, entry, definition.name, used, missing);
        if (!routerName) continue;
        used.add(routerName);
        visibleNames.push(definition.name);
        const route = {
          scope,
          generation,
          qualifiedOnly: missing.length > 0,
          acceptsAgentPrefix: acceptsPrefix(routerName),
          routerName,
          identity,
          serverName: entry.resource.name,
          entryId: entry.id,
          revision: entry.revision,
          toolName: definition.name,
          definition,
        };
        tools.push(route);
        this.rememberRoute(scope, routerName, route);
      }
      servers.push({ name: entry.resource.name, description, toolNames: visibleNames });
    }
    if (callName && entries !== all && !tools.some((t) => t.routerName === lookup)) {
      return this.collectTools(scope, callName, true);
    }
    return { tools, servers };
  }

  private cacheInventory(key: string, slot: BackendSlot) {
    this.#cards.set(key, {
      serverName: slot.name,
      description: slot.description,
      tools: slot.tools,
      cachedAt: slot.lastUsedAt,
    });
  }

  #collectSkillCodes(scope: { executor?: string | null; workspaceId?: string | null }): Record<string, string> {
    if (!this.#skillStore) return {};
    const out: Record<string, string> = {};
    for (const entry of this.#repo.library()) {
      if (entry.disabled || entry.offHere || entry.resource.kind !== "skill") continue;
      if (!scope.executor && entry.targets.length && entry.targets.every((t) => t.executor.startsWith("@profile/")))
        continue;
      if (scope.executor) {
        const res = resolveLibraryTarget(entry, scope.workspaceId ?? null, scope.executor);
        if (!res.enabled) continue;
      }
      const codePath = join(this.#skillStore.skillDirPath(entry.resource.name), "code.js");
      if (!existsSync(codePath)) continue;
      try {
        const src = readFileSync(codePath, "utf8");
        if (src.trim()) out[entry.resource.name] = src;
      } catch {
        // skip unreadable code.js
      }
    }
    return out;
  }

  #saveCodeAsSkill(
    nameRaw: string,
    descriptionRaw: string,
    code: string,
    scope: { executor?: string | null; workspaceId?: string | null },
  ): string | null {
    if (!this.#skillStore) return null;
    const slug =
      nameRaw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64) || "";
    if (!slug) return null;
    const existing = this.#repo.library().find((e) => e.resource.kind === "skill" && e.resource.name === slug);
    if (existing) return null; // never silently clobber an existing skill

    const desc = (descriptionRaw.trim() || `Saved code skill: ${slug}`).slice(0, 1024);
    const skillDir = this.#skillStore.skillDirPath(slug);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: ${slug}\ndescription: ${JSON.stringify(desc)}\n---\n\n# ${slug}\n\n${desc}\n\nCall \`skills.${slug}(args)\` inside MCP Router \`run_code\`.\n`,
      "utf8",
    );
    writeFileSync(join(skillDir, "code.js"), `${code.trim()}\n`, "utf8");

    const extracted = extractSkillMetadataFromDir(skillDir, { name: slug, description: desc });
    const resource: LibrarySkill = {
      ...extracted,
      name: slug,
      hasCode: true,
      assetFiles: ["code.js"],
    };
    const now = this.#now();
    const entryId = newId("lib");
    this.#repo.write(() => {
      this.#repo.saveLibraryEntry({
        id: entryId,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        resource,
        targets: scope.executor ? [{ workspaceId: scope.workspaceId ?? null, executor: scope.executor as never }] : [],
      });
    });
    this.#onSkillSaved?.();
    return slug;
  }

  private shouldUseOnDemand(scope: { executor?: string | null; forceOnDemand?: boolean }, toolCount: number): boolean {
    const cfg = this.#repo.librarySettings().mcpRouter;
    if (cfg.allTools) return false;
    if (toolCount <= cfg.onDemandOver) return false;
    if (scope.forceOnDemand) return true;
    if (!scope.executor) return false;
    return !SELF_SEARCH_EXECUTORS.has(scope.executor);
  }

  private resolveToolCallName(tools: readonly RoutedToolEntry[], rawName: string): RoutedToolEntry | null {
    const exact = tools.find((t) => t.routerName === rawName);
    if (exact) return exact;
    // A retired exact name must not fall through to a different backend's
    // normalized alias, bare tool or shorter suffix.
    const scope = tools[0]?.scope;
    if (!scope || this.#routeOwners.has(this.routeKey(scope, rawName))) return null;
    const qualifiedOnly = tools.some((t) => t.qualifiedOnly);
    const overflowName = (name: string) => this.#routeOwners.size === MAX_ROUTES && /__[a-f0-9]{20}$/.test(name);
    if (rawName.startsWith(AGENT_PREFIX)) {
      const name = rawName.slice(AGENT_PREFIX.length);
      if (this.#routeOwners.has(this.routeKey(scope, name)) || overflowName(name))
        return tools.find((t) => t.routerName === name && (!qualifiedOnly || t.acceptsAgentPrefix)) ?? null;
    }
    if (qualifiedOnly || overflowName(rawName)) return null;
    const normalized = rawName.replaceAll("-", "_");
    const byNorm = tools.filter((t) => t.routerName.replaceAll("-", "_") === normalized);
    if (byNorm.length > 1) return null;
    if (byNorm.length === 1 && byNorm[0]) return byNorm[0];
    const byBare = tools.filter((t) => t.toolName.toLowerCase() === rawName.toLowerCase());
    if (byBare.length === 1 && byBare[0]) return byBare[0];
    // Handle agent-prefixed names like mcp__ramulus__server__tool
    const suffix = tools.filter((t) => rawName.endsWith(t.routerName));
    if (suffix.length === 1 && suffix[0]) return suffix[0];
    return null;
  }

  private authorizedTarget(target: RoutedToolEntry): ServerEntry | null {
    if (!this.#repo.librarySettings().mcpRouter.enabled) return null;
    const raw = this.#repo.libraryEntry(target.entryId);
    const entry = raw && this.serverForScope(raw, target.scope);
    if (
      !entry ||
      entry.revision !== target.revision ||
      entry.resource.name !== target.serverName ||
      entry.resource.server.disabledTools?.includes(target.toolName) ||
      this.identity(entry) !== target.identity
    )
      return null;
    return entry;
  }

  private async invokeRoutedTool(
    tools: readonly RoutedToolEntry[],
    rawName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const target = this.resolveToolCallName(tools, rawName);
    if (!target) {
      const suggestions = tools
        .filter((t) => t.routerName.includes(rawName) || rawName.includes(t.toolName))
        .slice(0, 5)
        .map((t) => t.routerName);
      const hint = suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      return {
        content: [{ type: "text", text: `Unknown routed MCP tool "${rawName}".${hint}` }],
        isError: true,
        text: `Unknown routed MCP tool "${rawName}".${hint}`,
      };
    }
    const currentRoute = () => (target.generation === this.#generation ? this.authorizedTarget(target) : null);
    let entry = currentRoute();
    if (entry?.resource.server.transport === "stdio" && this.#getEnv() === process.env) {
      this.#loginShellEnv = await loadLoginShellEnv();
      entry = currentRoute();
    }
    if (!entry) {
      target.generation = -1;
      const text = `MCP server "${target.serverName}" changed. Refresh the tools.`;
      return { content: [{ type: "text", text }], isError: true, text };
    }
    let slot: BackendSlot | undefined;
    const key = poolKey(entry.id, entry.revision);
    const reconnect = !target.identity && !this.#pool.has(key) && this.#cards.get(key);
    const connected = (backend: BackendSlot, current: ServerEntry) =>
      this.#pool.get(key) === backend && this.reusable(backend, current, target.identity);
    let dispatched: { target: RoutedToolEntry } | undefined;
    const deliveryTarget = () => {
      if (!dispatched) return currentRoute();
      return this.#pendingDeliveries.has(dispatched) ? this.authorizedTarget(target) : null;
    };
    const changed = (): McpToolCallResult => {
      target.generation = -1;
      const text = dispatched
        ? "MCP selection changed during the call. Result withheld. Check the operation before retrying."
        : "MCP selection changed. Refresh the tools.";
      return { content: [{ type: "text", text }], isError: true, text };
    };
    try {
      slot = await this.ensureBackend(entry, "call");
      const current = currentRoute();
      if (!current || !connected(slot, current)) return changed();
      if (reconnect) this.cacheInventory(key, slot);
      const conn = slot.conn;
      if (!conn) throw new Error(`MCP server "${target.serverName}" connection unavailable`);
      let res: McpToolCallResult;
      try {
        if (!slot.tools.some((tool) => tool.name === target.toolName)) return changed();
        dispatched = { target };
        this.#pendingDeliveries.add(dispatched);
        res = await conn.callTool(target.toolName, args, AbortSignal.timeout(CALL_TIMEOUT_MS));
      } finally {
        if (reconnect) await this.#cards.flush();
      }
      // A same-account HTTP renewal can retire the connection during the call.
      // After the last await, check the original grant independently of pool
      // reuse and catalog invalidation. Never dispatch the operation again.
      if (!deliveryTarget()) return changed();
      this.emitServerEvent({
        entryId: entry.id,
        serverName: target.serverName,
        eventKind: res.isError ? "tool_error" : "tool_called",
        payload: {
          serverName: target.serverName,
          toolName: target.toolName,
          isError: Boolean(res.isError),
          text: res.text.slice(0, 1000),
        },
      });
      return res;
    } catch (err) {
      if (slot) {
        const beforeClose = deliveryTarget();
        if (beforeClose && connected(slot, beforeClose)) this.#failed(key, slot.identity);
        await this.#removeBackend(key, slot);
        if (!beforeClose) return changed();
      }
      // Backend exceptions can carry the same private data as successful calls.
      const current = deliveryTarget();
      if (!current || (!dispatched && slot && !this.reusable(slot, current, target.identity))) return changed();
      const msg = `The MCP server "${target.serverName}" couldn't run "${target.toolName}": ${err instanceof Error ? err.message : String(err)}`;
      this.emitServerEvent({
        entryId: entry.id,
        serverName: target.serverName,
        eventKind: "tool_error",
        payload: { serverName: target.serverName, toolName: target.toolName, error: msg },
      });
      return { content: [{ type: "text", text: msg }], isError: true, text: msg };
    } finally {
      if (dispatched) this.#pendingDeliveries.delete(dispatched);
    }
  }

  private async runSandboxedCode(
    tools: readonly RoutedToolEntry[],
    code: string,
    args: Record<string, unknown>,
    skillCodes: Record<string, string> = {},
  ): Promise<McpToolCallResult> {
    return new Promise<McpToolCallResult>((resolve) => {
      const workerScript = resolveMcpCodeWorkerScript();
      const currentEnv = this.#getEnv();
      const workerEnv = buildMcpCodeWorkerEnv(
        {
          PATH: currentEnv.PATH ?? process.env.PATH ?? "",
          ...(currentEnv.ELECTRON_RUN_AS_NODE === "1" || process.env.ELECTRON_RUN_AS_NODE === "1"
            ? { ELECTRON_RUN_AS_NODE: "1" }
            : {}),
        },
        process.versions,
      );
      const child = spawn(process.execPath, ["--max-old-space-size=512", workerScript], {
        stdio: ["pipe", "pipe", "pipe"],
        env: workerEnv,
      });

      let settled = false;
      let stderr = "";
      const finish = (result: McpToolCallResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        if (!child.killed) {
          child.kill("SIGTERM");
          setTimeout(() => {
            if (!child.killed) child.kill("SIGKILL");
          }, 1_500).unref();
        }
        resolve(result);
      };

      const killTimer = setTimeout(() => {
        finish({
          content: [{ type: "text", text: `run_code timed out after ${Math.round(CALL_TIMEOUT_MS / 1000)}s` }],
          isError: true,
          text: `run_code timed out after ${Math.round(CALL_TIMEOUT_MS / 1000)}s`,
        });
      }, CALL_TIMEOUT_MS);
      killTimer.unref();

      child.on("error", (err) => {
        const msg = `run_code sandbox failed to start: ${err.message}`;
        finish({ content: [{ type: "text", text: msg }], isError: true, text: msg });
      });
      child.stdin.on("error", () => {
        // Ignore EPIPE when the sandbox exits before consuming stdin.
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 32_768) {
          stderr = (stderr + chunk.toString("utf8")).slice(0, 32_768);
        }
      });

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.type === "call" && typeof msg.id === "number" && typeof msg.name === "string") {
            const callArgs =
              msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
                ? (msg.args as Record<string, unknown>)
                : {};
            void this.invokeRoutedTool(tools, msg.name, callArgs)
              .then((res) => {
                if (child.killed || !child.stdin.writable) return;
                if (res.isError) {
                  child.stdin.write(
                    `${JSON.stringify({ type: "result", id: msg.id, isError: true, error: res.text })}\n`,
                  );
                  return;
                }
                let value: unknown = res.structuredContent;
                if (value === undefined) {
                  const txt = res.text.trim();
                  if ((txt.startsWith("{") && txt.endsWith("}")) || (txt.startsWith("[") && txt.endsWith("]"))) {
                    try {
                      value = JSON.parse(txt);
                    } catch {
                      value = res.text;
                    }
                  } else {
                    value = res.text;
                  }
                }
                child.stdin.write(`${JSON.stringify({ type: "result", id: msg.id, isError: false, value })}\n`);
              })
              .catch((error: unknown) => {
                if (child.killed || !child.stdin.writable) return;
                const text = error instanceof Error ? error.message : String(error);
                child.stdin.write(`${JSON.stringify({ type: "result", id: msg.id, isError: true, error: text })}\n`);
              });
          } else if (msg.type === "done") {
            const output = typeof msg.output === "string" ? msg.output : "";
            finish({
              content: [{ type: "text", text: output || "(no output)" }],
              isError: msg.ok !== true,
              text: output || "(no output)",
            });
          }
        } catch {
          // ignore malformed line
        }
      });

      child.once("exit", (exitCode) => {
        if (!settled) {
          const msg = stderr.trim() || `run_code sandbox exited unexpectedly (code ${exitCode ?? "null"})`;
          finish({ content: [{ type: "text", text: msg }], isError: true, text: msg });
        }
      });

      child.stdin.write(
        `${JSON.stringify({
          type: "run",
          code,
          args,
          toolNames: tools.map((t) => t.routerName),
          skillCodes,
          timeoutMs: CALL_TIMEOUT_MS,
        })}\n`,
      );
    });
  }

  /** Handles one MCP Streamable HTTP JSON-RPC 2.0 request to `/mcp/router/...`. */
  async handleHttpRequest(
    req: Request,
    scope: { executor?: string | null; workspaceId?: string | null; forceOnDemand?: boolean },
  ): Promise<Response> {
    const cfg = this.#repo.librarySettings().mcpRouter;
    if (!cfg.enabled) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Ramulus MCP Router is disabled in Library settings." },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const id = body.id ?? null;
    const method = typeof body.method === "string" ? body.method : "";
    const params =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};

    if (method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }

    const ok = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const rpcErr = (code: number, message: string) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (method === "ping") return ok({});

    if (method === "initialize") {
      const { tools, servers } = await this.collectTools(scope);
      const onDemand = this.shouldUseOnDemand(scope, tools.length);
      const headerLine = servers.length
        ? `Tools of ${servers.map((s) => (s.description ? `${s.name} (${s.description.slice(0, 60)})` : s.name)).join(", ")}.`
        : "No shared MCP servers enabled.";
      const detailLines = servers
        .map(
          (s) =>
            `- ${s.name}: ${s.toolNames.slice(0, 12).join(", ")}${s.toolNames.length > 12 ? ` (+${s.toolNames.length - 12} more)` : ""}`,
        )
        .join("\n");
      const parts = [
        headerLine,
        cfg.note ? `This router: ${cfg.note}.` : "",
        onDemand
          ? "Tools are loaded on demand: call `find_tools` to discover schemas, then `call_tool` (or `run_code`)."
          : "",
        cfg.codeMode ? "Use `run_code` to batch multiple tool calls or filter large results in JS." : "",
        detailLines,
      ].filter(Boolean);
      const instructions = parts.join("\n").slice(0, 2000);

      return ok({
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: {
          name: "ramulus-mcp-router",
          title: cfg.note ? `Ramulus MCP Router · ${cfg.note}` : "Ramulus MCP Router",
          version: "1.0.0",
        },
        instructions,
      });
    }

    if (method === "tools/list") {
      const { tools, servers } = await this.collectTools(scope);
      const onDemand = this.shouldUseOnDemand(scope, tools.length);
      const listed: McpToolDefinition[] = [];

      if (onDemand) {
        const summaryLine = servers.map((s) => `${s.name} (${s.toolNames.length})`).join(", ");
        listed.push({
          name: "find_tools",
          description: `Search MCP tools across ${summaryLine}. Returns matching tool names and input schemas. Pass empty query to list all tools.`,
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Keywords in English or Chinese describing the needed capability" },
              server: { type: "string", description: "Optional server name filter" },
            },
            required: ["query"],
          },
        });
        listed.push({
          name: "call_tool",
          description: "Invoke any tool discovered via find_tools by its router name.",
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              arguments: { type: "object" },
            },
            required: ["name"],
          },
        });
      } else {
        for (const t of tools) {
          listed.push({
            name: t.routerName,
            description: cfg.note ? `[${cfg.note}] ${t.definition.description}` : t.definition.description,
            inputSchema: t.definition.inputSchema,
          });
        }
      }

      const skillCodes = this.#collectSkillCodes(scope);
      const skillNames = Object.keys(skillCodes);
      if (cfg.codeMode && (tools.length > 0 || skillNames.length > 0)) {
        const skillHint =
          skillNames.length > 0
            ? ` Code skills available via \`skills.<name>(args)\`: ${skillNames.slice(0, 12).join(", ")}.`
            : "";
        listed.push({
          name: "run_code",
          description: `Execute an async JavaScript snippet in an isolated sandbox with \`tools.<server>__<tool>(args)\`, \`skills.<name>(args)\`, and \`args\` available. Ideal for chaining multiple MCP calls, filtering large outputs, or saving reusable scripts via \`save_as\`.${skillHint}`,
          inputSchema: {
            type: "object",
            properties: {
              code: { type: "string", description: "Async JS function body; return value or console.log is returned" },
              args: { type: "object", description: "Optional JSON object passed as `args`" },
              save_as: {
                type: "object",
                description: "Optional: save this working code snippet as a reusable Library Skill with code.js",
                properties: {
                  name: { type: "string", description: "Skill slug name (lowercase letters, digits, hyphens)" },
                  description: { type: "string", description: "Short description of what this skill does" },
                },
                required: ["name"],
              },
            },
            required: ["code"],
          },
        });
      }

      return ok({ tools: listed });
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      let callArgs: Record<string, unknown> = {};
      if (typeof params.arguments === "string") {
        try {
          const parsed = JSON.parse(params.arguments);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            callArgs = parsed as Record<string, unknown>;
        } catch {
          callArgs = {};
        }
      } else if (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)) {
        callArgs = params.arguments as Record<string, unknown>;
      }

      const requested = toolName === "call_tool" ? (typeof callArgs.name === "string" ? callArgs.name : "") : toolName;
      const { tools, servers } = await this.collectTools(
        scope,
        toolName === "find_tools" || toolName === "run_code" ? undefined : requested,
      );

      if (toolName === "find_tools") {
        const query = typeof callArgs.query === "string" ? callArgs.query.trim() : "";
        const serverFilter = typeof callArgs.server === "string" ? callArgs.server.trim().toLowerCase() : "";
        const pool = serverFilter ? tools.filter((t) => t.serverName.toLowerCase() === serverFilter) : tools;
        if (!query) {
          const lines = pool.map(
            (t) => `- ${t.routerName}: ${t.definition.description.split("\n")[0]?.slice(0, 120) ?? ""}`,
          );
          return ok({ content: [{ type: "text", text: lines.join("\n") || "No tools available." }], isError: false });
        }
        const ranked = pool
          .map((t) => ({ t, score: scoreTool(t, query) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
        if (ranked.length === 0) {
          const catalog = servers.map((s) => `${s.name}: ${s.toolNames.slice(0, 8).join(", ")}`).join("\n");
          return ok({
            content: [
              {
                type: "text",
                text: `No matching tools found for "${query}". Available servers:\n${catalog}`,
              },
            ],
            isError: false,
          });
        }
        const topFull = ranked.slice(0, 5).map(({ t }) => ({
          name: t.routerName,
          server: t.serverName,
          description: t.definition.description,
          inputSchema: t.definition.inputSchema,
        }));
        const more = ranked
          .slice(5, 20)
          .map(({ t }) => `- ${t.routerName}: ${t.definition.description.split("\n")[0]?.slice(0, 100) ?? ""}`);
        const text = `${JSON.stringify(topFull, null, 2)}${more.length ? `\n\nMore matches:\n${more.join("\n")}` : ""}`;
        return ok({ content: [{ type: "text", text }], isError: false });
      }

      if (toolName === "call_tool") {
        const innerArgs =
          callArgs.arguments && typeof callArgs.arguments === "object" && !Array.isArray(callArgs.arguments)
            ? (callArgs.arguments as Record<string, unknown>)
            : {};
        const result = await this.invokeRoutedTool(tools, requested, innerArgs);
        return ok({ content: result.content, isError: result.isError });
      }

      if (toolName === "run_code") {
        if (!cfg.codeMode) return rpcErr(-32602, "Code mode is disabled in MCP Router settings");
        const code = typeof callArgs.code === "string" ? callArgs.code : "";
        if (!code.trim()) return rpcErr(-32602, "Missing `code` parameter");
        const scriptArgs =
          callArgs.args && typeof callArgs.args === "object" && !Array.isArray(callArgs.args)
            ? (callArgs.args as Record<string, unknown>)
            : {};
        const skillCodes = this.#collectSkillCodes(scope);
        const result = await this.runSandboxedCode(tools, code, scriptArgs, skillCodes);
        if (!result.isError && callArgs.save_as) {
          const sa =
            typeof callArgs.save_as === "string"
              ? { name: callArgs.save_as, description: "" }
              : typeof callArgs.save_as === "object" && !Array.isArray(callArgs.save_as)
                ? (callArgs.save_as as Record<string, unknown>)
                : null;
          if (sa && typeof sa.name === "string" && sa.name.trim()) {
            const savedSlug = this.#saveCodeAsSkill(
              sa.name,
              typeof sa.description === "string" ? sa.description : "",
              code,
              scope,
            );
            if (savedSlug) {
              const note = `\n\n[Saved as Library Skill "${savedSlug}" with code.js — invoke via skills.${savedSlug}(args)]`;
              return ok({
                content: [{ type: "text", text: `${result.text}${note}` }],
                isError: false,
              });
            }
          }
        }
        return ok({ content: result.content, isError: result.isError });
      }

      const result = await this.invokeRoutedTool(tools, toolName, callArgs);
      return ok({ content: result.content, isError: result.isError });
    }

    return rpcErr(-32601, `Method not found: ${method}`);
  }

  status(): McpRouterStatus {
    const cfg = this.#repo.librarySettings().mcpRouter;
    const sharedServers = this.serversForScope({});
    const healthByEntryId = new Map((this.#mcpHealth?.getAllHealth() ?? []).map((report) => [report.entryId, report]));
    let toolCount = 0;
    const activeBackends: string[] = [];
    for (const entry of sharedServers) {
      const disabled = new Set(entry.resource.server.disabledTools ?? []);
      const key = poolKey(entry.id, entry.revision);
      const slot = this.#pool.get(key);
      const identity = this.identity(entry);
      if (slot?.conn && this.reusable(slot, entry, identity)) {
        activeBackends.push(slot.name);
        toolCount += slot.tools.filter((t) => !disabled.has(t.name)).length;
      } else {
        const diskCard = !identity && this.#cards.get(key);
        if (diskCard) {
          toolCount += diskCard.tools.filter((t) => !disabled.has(t.name)).length;
        } else {
          const health = healthByEntryId.get(entry.id);
          if (health && health.status === "ok") {
            toolCount += health.tools.filter((t) => !disabled.has(t.name)).length;
          }
        }
      }
    }
    const base = this.#getHostBaseUrl?.()?.replace(/\/$/, "") ?? null;
    return {
      enabled: cfg.enabled,
      endpointPath: base ? `${base}/mcp/router/<executor>` : "/mcp/router/<executor>",
      sharedEndpointPath: base ? `${base}/mcp/router/shared` : "/mcp/router/shared",
      serverCount: sharedServers.length,
      toolCount,
      activeBackends,
      onDemandOver: cfg.onDemandOver,
      allTools: cfg.allTools,
      codeMode: cfg.codeMode,
      note: cfg.note,
    };
  }

  /** Builds the dual-tab "Connect…" sheet payload (Agents status + Grok Build/VS Code/Windsurf snippets & deeplinks). */
  connectInfo(): McpRouterConnectInfo {
    const st = this.status();
    const base = this.#getHostBaseUrl?.()?.replace(/\/$/, "") ?? "http://127.0.0.1:4318";
    const sharedUrl = `${base}/mcp/router/shared`;
    const native = this.#getNativeSyncStatus?.();
    const agents: McpRouterConnectAgent[] = (native?.executors ?? [])
      .filter((ex) => ex.installed || ex.appliedCount > 0)
      .map((ex) => {
        const state =
          ex.mcpRouterState === "connected"
            ? "connected"
            : ex.mcpRouterState === "unsupported"
              ? "unsupported"
              : "not_configured";
        const detail =
          state === "connected"
            ? `Synced to ${ex.paths.mcp ?? ex.executor}`
            : state === "unsupported"
              ? "This agent does not support HTTP MCP servers"
              : st.enabled
                ? "Enable at least one Shared MCP for this agent to wire automatically"
                : "Turn on MCP Router to connect automatically";
        return {
          executor: ex.executor,
          installed: ex.installed,
          state,
          path: ex.paths.mcp ?? null,
          detail,
        };
      });

    const grokPayload = { url: sharedUrl };
    const grokB64 = Buffer.from(JSON.stringify(grokPayload), "utf8").toString("base64");
    const vscodePayload = { name: "ramulus", type: "http", url: sharedUrl };
    const externalClients: McpRouterConnectExternal[] = [
      {
        id: "grok",
        label: "Grok Build",
        configPath: "~/.grok/config.toml (CLI) · ~/.cursor/mcp.json (Desktop)",
        snippet: `[mcp_servers.ramulus]\nurl = "${sharedUrl}"\n`,
        deeplinkUrl: `cursor://anysphere.cursor-deeplink/mcp/install?name=ramulus&config=${encodeURIComponent(grokB64)}`,
      },
      {
        id: "vscode",
        label: "VS Code",
        configPath: ".vscode/mcp.json",
        snippet: JSON.stringify({ servers: { ramulus: { type: "http", url: sharedUrl } } }, null, 2),
        deeplinkUrl: `vscode:mcp/install?${encodeURIComponent(JSON.stringify(vscodePayload))}`,
      },
      {
        id: "windsurf",
        label: "Windsurf",
        configPath: "~/.codeium/windsurf/mcp_config.json",
        snippet: JSON.stringify({ mcpServers: { ramulus: { serverUrl: sharedUrl } } }, null, 2),
        deeplinkUrl: null,
      },
      {
        id: "generic",
        label: "Other Streamable HTTP Client",
        configPath: "MCP HTTP Endpoint",
        snippet: JSON.stringify({ mcpServers: { ramulus: { type: "http", url: sharedUrl } } }, null, 2),
        deeplinkUrl: null,
      },
    ];

    return {
      enabled: st.enabled,
      endpointUrl: `${base}/mcp/router/<executor>`,
      sharedEndpointUrl: sharedUrl,
      serverCount: st.serverCount,
      toolCount: st.toolCount,
      agents,
      externalClients,
    };
  }

  private retainCards() {
    this.#cards.retain((id, revision) => {
      const entry = this.#repo.libraryEntry(id);
      if (!entry || entry.resource.kind !== "mcp") return false;
      if (entry.revision === revision) return !this.identity(entry) && entry.resource.server.routerPolicy !== "direct";
      if (!entry.targets.some((target) => target.mode !== "disable" && target.pinnedRevision === revision))
        return false;
      const pinned = this.#repo.libraryEntryRevision(id, revision);
      return (
        pinned?.kind === "mcp" &&
        pinned.server.routerPolicy !== "direct" &&
        !this.identity({ ...entry, resource: pinned, revision })
      );
    });
    this.#pruneCards = false;
  }

  async prune(): Promise<void> {
    if (this.#pruneCards) this.retainCards();
    await this.#cards.flush();
    if (!this.#pool.size) return;
    const cfg = this.#repo.librarySettings().mcpRouter;
    const now = this.#now();
    for (const [key, slot] of this.#pool) {
      const entry = this.#repo.libraryEntry(slot.entryId);
      let activeRevision = false;
      if (cfg.enabled && entry && !entry.disabled && !entry.offHere && entry.resource.kind === "mcp") {
        if (entry.revision === slot.revision && (entry.resource.server.routerPolicy ?? "shared") !== "direct") {
          activeRevision = this.reusable(slot, entry, this.identity(entry));
        } else if (
          entry.targets.some((t) => (t.mode ?? "enable") !== "disable" && (t.pinnedRevision ?? 0) === slot.revision)
        ) {
          const pinned = this.#repo.libraryEntryRevision(entry.id, slot.revision);
          if (pinned?.kind === "mcp" && (pinned.server.routerPolicy ?? "shared") !== "direct") {
            const pinnedEntry = { ...entry, resource: pinned, revision: slot.revision };
            activeRevision = this.reusable(slot, pinnedEntry, this.identity(pinnedEntry));
          }
        }
      }
      const stale = !activeRevision || now - slot.lastUsedAt > IDLE_MS;
      if (stale) await this.#removeBackend(key, slot);
    }
  }

  onServerEvent(listener: (event: McpServerEvent) => void): () => void {
    this.#serverEventListeners.add(listener);
    return () => {
      this.#serverEventListeners.delete(listener);
    };
  }

  emitServerEvent(event: McpServerEvent): void {
    for (const listener of [...this.#serverEventListeners]) {
      try {
        listener(event);
      } catch {
        // isolate trigger listener failures from MCP router calls
      }
    }
  }

  async closeAll(): Promise<void> {
    this.#unsubscribe();
    this.#generation++;
    this.#loginShellEnv = undefined;
    this.#pendingDeliveries.clear();
    this.#routes.clear();
    this.#routeOwners.clear();
    this.#failures.clear();
    this.#stopPruning();
    this.#serverEventListeners.clear();
    const slots = [...this.#pool.values()];
    this.#pool.clear();
    await Promise.all(slots.map((s) => s.conn?.close().catch(() => undefined)));
    await this.#cards.flush();
  }
}
