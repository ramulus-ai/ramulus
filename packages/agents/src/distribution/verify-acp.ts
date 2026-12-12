import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { AgentProcess } from "../internal/process.ts";

export async function verifyAcp(
  binary: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const proc = new AgentProcess(binary, args, { cwd, env });
  const connection = client({ name: "ramulus" }).connect(
    ndJsonStream(
      Writable.toWeb(proc.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  const abort = () => connection.close(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  void proc.exited.then(({ error, code, signal }) =>
    connection.close(new Error(error ?? `Agent exited during ACP initialize (${code ?? signal})`)),
  );
  try {
    const result = await connection.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "ramulus", version: "0.0.0" },
    });
    if (connection.signal.aborted) throw connection.signal.reason;
    if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error("Unexpected ACP protocol version");
  } catch (cause) {
    signal.throwIfAborted();
    throw new Error("Staged Agent failed ACP v1 initialization", { cause });
  } finally {
    signal.removeEventListener("abort", abort);
    connection.close();
    await proc.terminate(250);
  }
}
