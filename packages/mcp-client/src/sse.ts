// Legacy HTTP+SSE JSON-RPC 2.0 MCP client (2024-11-05 SSE spec).
import {
  extractContentText,
  type McpConnectionOptions,
  type McpContentBlock,
  McpHttpError,
  type McpResourceDefinition,
  type McpServerConfig,
  type McpServerConnection,
  type McpServerInfo,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./types.ts";

const MCP_SSE_PROTOCOL_VERSION = "2024-11-05";
const MAX_TOOL_PAGES = 20;

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class SseMcpConnection implements McpServerConnection {
  readonly serverName: string;
  protocolVersion = MCP_SSE_PROTOCOL_VERSION;
  serverInfo: McpServerInfo | undefined;
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #timeoutMs: number;
  readonly #pending = new Map<number, PendingRpc>();
  readonly #streamAbort = new AbortController();
  #postUrl: string | null = null;
  #nextId = 1;
  #closed = false;

  constructor(
    serverName: string,
    config: Extract<McpServerConfig, { transport: "sse" }>,
    options: McpConnectionOptions,
  ) {
    this.serverName = serverName;
    this.#url = config.url;
    this.#headers = { ...(config.headers ?? {}) };
    this.#timeoutMs = options.timeoutMs ?? 60_000;
  }

  #rejectAll(err: Error) {
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      this.#pending.delete(id);
      p.reject(err);
    }
  }

  async connect(signal?: AbortSignal): Promise<void> {
    const connectAbort = new AbortController();
    const onExternal = () => connectAbort.abort();
    signal?.addEventListener("abort", onExternal, { once: true });
    const timeout = setTimeout(() => connectAbort.abort(new Error("MCP SSE connect timed out")), this.#timeoutMs);
    timeout.unref();

    const response = await fetch(this.#url, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        ...this.#headers,
      },
      signal: AbortSignal.any([this.#streamAbort.signal, connectAbort.signal]),
    }).catch((err) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onExternal);
      throw err;
    });

    if (!response.ok) {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onExternal);
      const body = await response.text().catch(() => "");
      throw new McpHttpError(
        response.status,
        `MCP SSE HTTP ${response.status}: ${body.slice(0, 240) || response.statusText}`,
        response.headers.get("www-authenticate"),
      );
    }

    const body = response.body;
    if (!body) {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onExternal);
      throw new Error("MCP SSE endpoint returned an empty body");
    }

    let endpointResolve!: (url: string) => void;
    let endpointReject!: (err: Error) => void;
    const endpointPromise = new Promise<string>((resolve, reject) => {
      endpointResolve = resolve;
      endpointReject = reject;
    });

    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let dataLines: string[] = [];
    let resolved = false;

    const flushEvent = () => {
      if (dataLines.length === 0) {
        eventName = "message";
        return;
      }
      const data = dataLines.join("\n").trim();
      const ev = eventName;
      eventName = "message";
      dataLines = [];

      if (ev === "endpoint" && data) {
        try {
          const target = new URL(data, this.#url).toString();
          this.#postUrl = target;
          if (!resolved) {
            resolved = true;
            endpointResolve(target);
          }
        } catch (err) {
          if (!resolved) {
            resolved = true;
            endpointReject(err instanceof Error ? err : new Error(String(err)));
          }
        }
        return;
      }

      if (!data) return;
      try {
        const msg = JSON.parse(data) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          const pending = this.#pending.get(msg.id);
          if (pending) {
            this.#pending.delete(msg.id);
            clearTimeout(pending.timer);
            if (msg.error && typeof msg.error === "object") {
              const err = msg.error as Record<string, unknown>;
              pending.reject(new Error(typeof err.message === "string" ? err.message : "MCP JSON-RPC error"));
            } else {
              pending.resolve(
                (msg.result && typeof msg.result === "object" ? msg.result : {}) as Record<string, unknown>,
              );
            }
          }
        }
      } catch {
        // ignore keepalive / non-JSON SSE data
      }
    };

    void (async () => {
      try {
        while (!this.#closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line === "") {
              flushEvent();
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim() || "message";
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch (err) {
        if (!resolved) {
          resolved = true;
          endpointReject(err instanceof Error ? err : new Error(String(err)));
        }
        if (!this.#closed) {
          this.#rejectAll(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        if (!resolved) {
          resolved = true;
          endpointReject(new Error("MCP SSE stream closed before receiving endpoint event"));
        }
        this.#rejectAll(new Error("MCP SSE stream closed"));
      }
    })();

    try {
      await endpointPromise;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onExternal);
    }
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!this.#postUrl) throw new Error("MCP SSE endpoint not connected");
    const id = this.#nextId++;
    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`MCP SSE ${method} timed out after ${Math.round(this.#timeoutMs / 1000)}s`));
      }, this.#timeoutMs);
      timer.unref();
      this.#pending.set(id, { resolve, reject, timer });
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            if (!this.#pending.has(id)) return;
            this.#pending.delete(id);
            clearTimeout(timer);
            reject(new Error(`MCP SSE ${method} aborted`));
          },
          { once: true },
        );
      }
    });

    const postTimeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = signal ? AbortSignal.any([signal, postTimeout]) : postTimeout;
    const res = await fetch(this.#postUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...this.#headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: combined,
    });
    if (!res.ok) {
      const p = this.#pending.get(id);
      if (p) {
        clearTimeout(p.timer);
        this.#pending.delete(id);
      }
      const txt = await res.text().catch(() => "");
      throw new McpHttpError(
        res.status,
        `MCP SSE POST ${res.status}: ${txt.slice(0, 240) || res.statusText}`,
        res.headers.get("www-authenticate"),
      );
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const json = (await res.json()) as Record<string, unknown>;
      const p = this.#pending.get(id);
      if (p) {
        clearTimeout(p.timer);
        this.#pending.delete(id);
      }
      if (json.error && typeof json.error === "object") {
        const err = json.error as Record<string, unknown>;
        throw new Error(typeof err.message === "string" ? err.message : "MCP JSON-RPC error");
      }
      return (json.result && typeof json.result === "object" ? json.result : {}) as Record<string, unknown>;
    }
    await res.body?.cancel().catch(() => undefined);
    return responsePromise;
  }

  async initialize(options: McpConnectionOptions): Promise<void> {
    const res = await this.#request(
      "initialize",
      {
        protocolVersion: MCP_SSE_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: options.clientName ?? "ramulus", version: options.clientVersion ?? "0.0.0" },
      },
      options.signal,
    );
    if (typeof res.protocolVersion === "string" && res.protocolVersion) {
      this.protocolVersion = res.protocolVersion;
    }
    const info =
      res.serverInfo && typeof res.serverInfo === "object" ? (res.serverInfo as Record<string, unknown>) : null;
    this.serverInfo = {
      ...(typeof info?.name === "string" ? { name: info.name } : {}),
      ...(typeof info?.title === "string" ? { title: info.title } : {}),
      ...(typeof info?.version === "string" ? { version: info.version } : {}),
      ...(typeof info?.description === "string" ? { description: info.description } : {}),
      ...(typeof res.instructions === "string" ? { instructions: res.instructions } : {}),
    };
    if (this.#postUrl) {
      await fetch(this.#postUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.#headers },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
    }
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDefinition[]> {
    const out: McpToolDefinition[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const res = await this.#request("tools/list", cursor ? { cursor } : {}, signal);
      const list = Array.isArray(res.tools) ? res.tools : [];
      for (const t of list) {
        if (!t || typeof t !== "object") continue;
        const rec = t as Record<string, unknown>;
        const name = String(rec.name ?? "");
        if (!name) continue;
        out.push({
          name,
          description: typeof rec.description === "string" ? rec.description : "",
          inputSchema:
            rec.inputSchema && typeof rec.inputSchema === "object"
              ? (rec.inputSchema as Record<string, unknown>)
              : { type: "object", properties: {} },
        });
      }
      if (typeof res.nextCursor === "string" && res.nextCursor) cursor = res.nextCursor;
      else break;
    }
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallResult> {
    const res = await this.#request("tools/call", { name, arguments: args }, signal);
    const content = Array.isArray(res.content) ? (res.content as McpContentBlock[]) : [];
    return {
      content,
      isError: res.isError === true,
      text: extractContentText(content),
      ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    };
  }

  async listResources(signal?: AbortSignal): Promise<McpResourceDefinition[]> {
    const res = await this.#request("resources/list", {}, signal);
    const list = Array.isArray(res.resources) ? res.resources : [];
    return list
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
      .map((r) => ({
        uri: String(r.uri ?? ""),
        name: String(r.name ?? r.uri ?? ""),
        description: typeof r.description === "string" ? r.description : undefined,
        mimeType: typeof r.mimeType === "string" ? r.mimeType : undefined,
      }))
      .filter((r) => Boolean(r.uri));
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<string> {
    const res = await this.#request("resources/read", { uri }, signal);
    return extractContentText(res.contents);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#streamAbort.abort();
    this.#rejectAll(new Error("MCP SSE connection closed"));
  }
}

export async function connectSseMcp(
  serverName: string,
  config: Extract<McpServerConfig, { transport: "sse" }>,
  options: McpConnectionOptions = {},
): Promise<McpServerConnection> {
  const conn = new SseMcpConnection(serverName, config, options);
  try {
    await conn.connect(options.signal);
    await conn.initialize(options);
    return conn;
  } catch (err) {
    await conn.close().catch(() => undefined);
    throw err;
  }
}
