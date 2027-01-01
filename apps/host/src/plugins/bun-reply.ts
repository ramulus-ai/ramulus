import { decodePluginJson, PluginRunProgress } from "@ramulus/core";
import { z } from "zod";
import type { TrustedCall } from "../application/plugins/trusted-runtime.ts";

export const bunProtocol = {
  protocol: 1,
  frame: 65536,
  window: 262144,
  features: ["chunks", "progress", "abort"],
} as const;

/** Only the pipe carries partial output. Publish one complete value after
 * the runtime checks it against the installed action's output schema. */
export class BunReply {
  readonly #format: "text" | "items" | undefined;
  readonly #progress: TrustedCall["progress"];
  #head?: "text" | "items" | "json";
  #parts: unknown[] = [];
  #bytes = 0;
  #notifications = 0;
  constructor(format?: "text" | "items", progress?: TrustedCall["progress"]) {
    this.#format = format;
    this.#progress = progress;
  }
  receive(reply: Record<string, unknown>) {
    if (["result", "error", "head", "chunk", "progress"].filter((key) => Object.hasOwn(reply, key)).length !== 1)
      throw Error("invalid_frame");
    if (Object.hasOwn(reply, "error")) return { done: true, failed: true, value: undefined } as const;
    if (Object.hasOwn(reply, "progress")) {
      if (++this.#notifications > 320) throw Error("quota_exceeded");
      this.#progress?.(PluginRunProgress.parse(reply.progress));
      return { done: false, credit: false } as const;
    }
    if (Object.hasOwn(reply, "head")) {
      if (this.#head || reply.head !== (this.#format ?? "json")) throw Error("invalid_frame");
      this.#head = this.#format ?? "json";
      return { done: false, credit: false } as const;
    }
    if (Object.hasOwn(reply, "chunk")) {
      const value = reply.chunk;
      if (
        !this.#head ||
        reply.seq !== this.#parts.length ||
        this.#parts.length >= 2048 ||
        (this.#head !== "items" && typeof value !== "string")
      )
        throw Error("invalid_frame");
      this.#bytes += Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
      if (this.#bytes > bunProtocol.window + 4096) throw Error("quota_exceeded");
      this.#parts.push(value);
      return { done: false, credit: true } as const;
    }
    let value = reply.result;
    if (this.#head) {
      if (reply.chunks !== this.#parts.length || value !== null) throw Error("invalid_frame");
      value =
        this.#head === "items"
          ? this.#parts
          : this.#head === "text"
            ? this.#parts.join("")
            : decodePluginJson(this.#parts.join(""), z.unknown());
    } else if (this.#format || Object.hasOwn(reply, "chunks")) throw Error("invalid_frame");
    return { done: true, failed: false, value } as const;
  }
}
