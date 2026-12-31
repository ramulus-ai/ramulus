// Minimal JSON-RPC peer over a JSON-lines Agent process (used by the Codex app-server adapter).
import { type JsonObject, obj, str } from "./json.ts";
import type { AgentProcess } from "./process.ts";

export class RpcError extends Error {
  readonly code: number | null;
  readonly data: unknown;
  constructor(code: number | null, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

/** A local deadline, distinct from errors returned by the peer. */
export class RpcTimeoutError extends RpcError {}

export type RpcId = string | number;

export interface RpcHandlers {
  notification(method: string, params: JsonObject): void;
  request(id: RpcId, method: string, params: JsonObject): void;
}

export class JsonRpcConnection {
  readonly process: AgentProcess;
  #pending = new Map<RpcId, { resolve: (value: JsonObject) => void; reject: (error: Error) => void }>();
  #next = 1;
  #includeVersion: boolean;

  constructor(process: AgentProcess, handlers: RpcHandlers, options: { includeVersion?: boolean } = {}) {
    this.process = process;
    this.#includeVersion = options.includeVersion ?? false;
    process.onFrame((frame) => {
      const method = typeof frame.method === "string" ? frame.method : null;
      const id = typeof frame.id === "string" || typeof frame.id === "number" ? frame.id : null;
      if (method && id !== null) handlers.request(id, method, obj(frame.params));
      else if (method) handlers.notification(method, obj(frame.params));
      else if (id !== null) this.#settle(id, frame);
    });
    void process.exited.then((info) => {
      const reason = new RpcError(null, `Agent process exited (code ${info.code ?? info.signal ?? info.error})`);
      for (const pending of this.#pending.values()) pending.reject(reason);
      this.#pending.clear();
    });
  }

  #settle(id: RpcId, frame: JsonObject) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (frame.error !== undefined && frame.error !== null) {
      const error = obj(frame.error);
      pending.reject(
        new RpcError(
          typeof error.code === "number" ? error.code : null,
          str(error.message) || "request failed",
          error.data,
        ),
      );
    } else {
      pending.resolve(obj(frame.result));
    }
  }

  #frame(body: JsonObject): JsonObject {
    return this.#includeVersion ? { jsonrpc: "2.0", ...body } : body;
  }

  request(method: string, params: JsonObject, timeoutMs = 30_000): Promise<JsonObject> {
    const id = this.#next++;
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) reject(new RpcTimeoutError(null, `${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.process.write(this.#frame({ id, method, params })).catch((error: unknown) => {
        if (this.#pending.delete(id)) {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  notify(method: string, params?: JsonObject): Promise<void> {
    return this.process.write(this.#frame(params ? { method, params } : { method }));
  }

  respond(id: RpcId, result: JsonObject): Promise<void> {
    return this.process.write(this.#frame({ id, result }));
  }

  respondError(id: RpcId, code: number, message: string): Promise<void> {
    return this.process.write(this.#frame({ id, error: { code, message } }));
  }
}
