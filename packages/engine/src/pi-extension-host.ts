import { once } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";
import { AgentFailure } from "@ramulus/core";
import type { PiWorkerOptions, PiWorkerRequest } from "./pi-extension-worker.ts";
import type { EngineToolDefinition } from "./types.ts";

export interface PiToolOutput {
  content: readonly { type: string; text?: string; data?: unknown; mimeType?: unknown }[];
  isError: boolean;
  structuredContent?: unknown;
}

export async function startPiExtensionHost(options: PiWorkerOptions) {
  const worker = new Worker(new URL("./pi-extension-worker.ts", import.meta.url), {
    workerData: options,
    execArgv: [],
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => /^(PATH|TMPDIR|TEMP|TMP|SystemRoot)$/i.test(key)),
      ),
      PI_OFFLINE: "1",
      PI_CODING_AGENT_DIR: options.agentDir,
    },
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  const stopped = new AbortController();
  worker.once("error", () => stopped.abort());
  worker.once("exit", () => stopped.abort());

  async function send<Result>(request: PiWorkerRequest, signal: AbortSignal): Promise<Result> {
    const lifetime = AbortSignal.any([signal, stopped.signal]);
    lifetime.throwIfAborted();
    const { port1, port2 } = new MessageChannel();
    try {
      worker.postMessage({ request, port: port2 }, [port2]);
      const [reply] = await once(port1, "message", { signal: lifetime });
      if (reply.failed) throw Error("Pi extension request failed.");
      return reply.value;
    } finally {
      if (signal.aborted) port1.postMessage("cancel");
      port1.close();
    }
  }

  async function close() {
    try {
      if (!stopped.signal.aborted) await send({ type: "close" }, AbortSignal.timeout(2000));
    } finally {
      await worker.terminate();
    }
  }

  try {
    const definitions = await send<EngineToolDefinition[]>({ type: "open" }, AbortSignal.timeout(15000));
    return {
      definitions,
      execute: (name: string, args: Record<string, unknown>, signal: AbortSignal) =>
        send<PiToolOutput>({ type: "execute", name, args }, signal),
      close,
    };
  } catch {
    await close().catch(() => undefined);
    throw new AgentFailure(
      "library_configuration",
      "Cannot load the selected Pi extensions or tools. Check the file and tool names.",
    );
  }
}
