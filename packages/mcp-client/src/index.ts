// Public entry for @ramulus/mcp-client. Responsibilities and boundaries: ../README.md
import { connectHttpMcp } from "./http.ts";
import { connectSseMcp } from "./sse.ts";
import { connectStdioMcp } from "./stdio.ts";
import {
  type McpConnectionOptions,
  McpHttpError,
  type McpProbeResult,
  type McpResourceDefinition,
  type McpServerConfig,
  type McpServerConnection,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./types.ts";

export { connectHttpMcp } from "./http.ts";
export { connectSseMcp } from "./sse.ts";
export { connectStdioMcp } from "./stdio.ts";
export type {
  McpConnectionOptions,
  McpContentBlock,
  McpProbeResult,
  McpResourceDefinition,
  McpServerConfig,
  McpServerConnection,
  McpServerInfo,
  McpToolCallResult,
  McpToolDefinition,
} from "./types.ts";
export { McpHttpError } from "./types.ts";

export async function connectMcpServer(
  serverName: string,
  config: McpServerConfig,
  options: McpConnectionOptions = {},
): Promise<McpServerConnection> {
  if (config.transport === "stdio") {
    return connectStdioMcp(serverName, config, options);
  }
  if (config.transport === "sse") {
    return connectSseMcp(serverName, config, options);
  }
  return connectHttpMcp(serverName, config, options);
}

/** Connects to an MCP server, lists its tools with per-step diagnostics, and closes the connection cleanly. */
export async function probeMcpServer(
  serverName: string,
  config: McpServerConfig,
  options: McpConnectionOptions = {},
): Promise<McpProbeResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? (config.transport === "stdio" ? 30_000 : 60_000);
  let step: McpProbeResult["step"] = config.transport === "sse" ? "connect" : "initialize";
  let conn: McpServerConnection | null = null;
  try {
    conn = await connectMcpServer(serverName, config, { ...options, timeoutMs });
    step = "tools/list";
    const tools = await conn.listTools(options.signal);
    return {
      status: "ok",
      step: "done",
      latencyMs: Date.now() - startedAt,
      serverInfo: conn.serverInfo,
      tools,
      error: null,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    if (err instanceof McpHttpError && (err.status === 401 || err.status === 403)) {
      return {
        status: "needs_auth",
        step,
        latencyMs,
        tools: [],
        error: err.message,
        httpStatus: err.status,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout =
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) || /timed?\s*out/i.test(msg);
    return {
      status: isTimeout ? "timeout" : "error",
      step,
      latencyMs,
      tools: [],
      error: msg,
    };
  } finally {
    await conn?.close().catch(() => undefined);
  }
}

export interface NamespacedMcpTool {
  qualifiedName: string;
  serverName: string;
  toolName: string;
  definition: McpToolDefinition;
}

export interface McpPoolServerEntry {
  config: McpServerConfig;
  options?: McpConnectionOptions | undefined;
}

/** Manages multiple MCP server connections for one Agent session. */
export class McpClientPool {
  readonly #connections = new Map<string, McpServerConnection>();
  readonly #configs = new Map<string, McpPoolServerEntry>();
  readonly #tools = new Map<string, NamespacedMcpTool>();

  #registerServerTools(serverName: string, tools: McpToolDefinition[], disabled?: ReadonlySet<string>): void {
    for (const [k, v] of this.#tools) {
      if (v.serverName === serverName) this.#tools.delete(k);
    }
    const safeServer = serverName.replace(/[^A-Za-z0-9_]/g, "_");
    for (const def of tools) {
      if (disabled?.has(def.name)) continue;
      const safeTool = def.name.replace(/[^A-Za-z0-9_]/g, "_");
      const qualifiedName = `mcp__${safeServer}__${safeTool}`;
      this.#tools.set(qualifiedName, {
        qualifiedName,
        serverName,
        toolName: def.name,
        definition: def,
      });
    }
  }

  async addServer(serverName: string, config: McpServerConfig, options?: McpConnectionOptions): Promise<void> {
    this.#configs.set(serverName, { config, options });
    const conn = await connectMcpServer(serverName, config, options);
    this.#connections.set(serverName, conn);
    const tools = await conn.listTools(options?.signal);
    this.#registerServerTools(serverName, tools, options?.disabledTools);
  }

  async reconnectServer(serverName: string, signal?: AbortSignal): Promise<boolean> {
    const entry = this.#configs.get(serverName);
    if (!entry) return false;
    const prev = this.#connections.get(serverName);
    if (prev) {
      this.#connections.delete(serverName);
      await prev.close().catch(() => undefined);
    }
    const opts = signal ? { ...entry.options, signal } : entry.options;
    const conn = await connectMcpServer(serverName, entry.config, opts);
    this.#connections.set(serverName, conn);
    const tools = await conn.listTools(signal ?? entry.options?.signal);
    this.#registerServerTools(serverName, tools, entry.options?.disabledTools);
    return true;
  }

  listServerNames(): string[] {
    return Array.from(this.#connections.keys());
  }

  listServerInstructions(): Array<{ serverName: string; instructions: string }> {
    const out: Array<{ serverName: string; instructions: string }> = [];
    for (const [serverName, conn] of this.#connections) {
      const instructions = conn.serverInfo?.instructions?.trim();
      if (instructions) out.push({ serverName, instructions });
    }
    return out;
  }

  listTools(): NamespacedMcpTool[] {
    return Array.from(this.#tools.values());
  }

  hasTool(qualifiedName: string): boolean {
    return this.#tools.has(qualifiedName);
  }

  async listResources(
    serverName?: string,
    signal?: AbortSignal,
  ): Promise<Array<McpResourceDefinition & { serverName: string }>> {
    const targets = serverName
      ? (() => {
          const conn = this.#connections.get(serverName);
          return conn ? [[serverName, conn] as const] : [];
        })()
      : Array.from(this.#connections.entries());
    const out: Array<McpResourceDefinition & { serverName: string }> = [];
    for (const [name, conn] of targets) {
      const resources = await conn.listResources(signal).catch(() => []);
      for (const r of resources) out.push({ ...r, serverName: name });
    }
    return out;
  }

  async readResource(serverName: string, uri: string, signal?: AbortSignal): Promise<string> {
    const conn = this.#connections.get(serverName);
    if (!conn) throw new Error(`MCP server not connected: ${serverName}`);
    try {
      return await conn.readResource(uri, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const reconnected = await this.reconnectServer(serverName, signal).catch(() => false);
      if (!reconnected) throw error;
      const fresh = this.#connections.get(serverName);
      if (!fresh) throw error;
      return fresh.readResource(uri, signal);
    }
  }

  async callTool(
    qualifiedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const entry = this.#tools.get(qualifiedName);
    if (!entry) throw new Error(`Unknown MCP tool: ${qualifiedName}`);
    const conn = this.#connections.get(entry.serverName);
    if (!conn) throw new Error(`MCP server disconnected: ${entry.serverName}`);
    try {
      return await conn.callTool(entry.toolName, args, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      const isTransportClosed = /closed|disconnected|stdin is closed|EPIPE|ECONNRESET|fetch failed/i.test(msg);
      if (!isTransportClosed) throw error;
      const reconnected = await this.reconnectServer(entry.serverName, signal).catch(() => false);
      if (!reconnected) throw error;
      const fresh = this.#connections.get(entry.serverName);
      if (!fresh) throw error;
      return fresh.callTool(entry.toolName, args, signal);
    }
  }

  async closeAll(): Promise<void> {
    const conns = Array.from(this.#connections.values());
    this.#connections.clear();
    this.#configs.clear();
    this.#tools.clear();
    await Promise.all(conns.map((c) => c.close().catch(() => undefined)));
  }
}
