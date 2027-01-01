// Run as a dedicated user inside an operator-managed execution environment.
import { createPublicKey, verify } from "node:crypto";
import { chmodSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { createAgentAdapters } from "@ramulus/agents";
import { type AgentSession, allowsTeamSelection, TeamRuntime } from "@ramulus/core";
import { z } from "zod";
import { nonce } from "./proofs.ts";
import { RunnerAnswer, RunnerTurn, runnerPayload } from "./runner.ts";
import { stageRunnerAttachments } from "./runner-attachments.ts";

const config = z
  .strictObject({
    socket: z.string().min(1),
    hostPublicKey: z.string(),
    ...TeamRuntime.partial({ models: true }).shape,
    workspaces: z.record(z.string(), z.string()),
  })
  .parse(JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")));
if (!process.getuid?.() || process.env.RAMULUS_AGENT_TOKEN || process.env.RAMULUS_HOST_SOCKET)
  throw new Error("Dedicated account required");
const key = createPublicKey({ type: "spki", format: "der", key: Buffer.from(config.hostPublicKey, "base64url") });
const adapter = createAgentAdapters().find((a) => a.id === config.executor);
if (!adapter || key.asymmetricKeyType !== "ed25519") throw new Error("Invalid team runner configuration");
const runtime: TeamRuntime = { executor: config.executor, model: config.model, models: [...(config.models ?? [])] };
if (config.model && !runtime.models.some((m) => m.id === config.model)) runtime.models.unshift({ id: config.model });
if (new Set(runtime.models.map((m) => m.id)).size !== runtime.models.length) throw new Error("Duplicate team model");
TeamRuntime.parse(runtime);
const active = new Set<string>();
process.umask(0o077);
const server = createServer((socket) => {
  const challenge = nonce();
  socket.on("error", () => socket.destroy());
  socket.setTimeout(10000, () => socket.destroy());
  socket.write(`${challenge}\n`);
  const lines = createInterface({ input: socket });
  lines.on("error", () => socket.destroy());
  let session: AgentSession | undefined;
  let finished = false;
  const stop = async () => {
    if (finished) return;
    finished = true;
    await session?.cancel().catch(() => {});
    await session?.close().catch(() => {});
  };
  socket.once("close", () => {
    void stop();
  });
  async function run() {
    const iterator = lines[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done) return;
    const { signature, data } = z.object({ signature: z.string(), data: z.string() }).parse(JSON.parse(first.value));
    if (!verify(null, runnerPayload(challenge, data), key, Buffer.from(signature, "base64url"))) return;
    const input = JSON.parse(data);
    if (input?.type === "describe") {
      socket.end(`${JSON.stringify(input.attachments ? { ...runtime, attachments: true } : runtime)}\n`);
      return;
    }
    const turn = RunnerTurn.parse(input);
    if (turn.selection && !allowsTeamSelection(runtime, turn.selection)) {
      socket.end(`${JSON.stringify({ type: "turn.done", status: "failed", message: null })}\n`);
      return;
    }
    const dir = Object.hasOwn(config.workspaces, turn.workspaceId) && config.workspaces[turn.workspaceId];
    if (!dir || active.has(turn.threadId) || !adapter) return;
    active.add(turn.threadId);
    let staged: Awaited<ReturnType<typeof stageRunnerAttachments>> | undefined;
    try {
      if (turn.attachments?.length) staged = await stageRunnerAttachments(turn.attachments, iterator);
      if (finished || socket.destroyed) return;
      socket.setTimeout(0);
      const options = {
        cwd: realpathSync(dir),
        permissionMode: "ask" as const,
        model: turn.selection?.model ?? config.model,
        effort: turn.selection?.effort ?? null,
      };
      session = turn.ref ? await adapter.resume(turn.ref, options) : await adapter.start(options);
      if (finished || socket.destroyed) {
        await session.close();
        return;
      }
      const live = session;
      const receive = async () => {
        for (;;) {
          const input = await iterator.next();
          if (input.done || finished) return;
          if (input.value === "stop") {
            await live.cancel();
            return;
          }
          const { requestId, answer } = RunnerAnswer.parse(JSON.parse(input.value));
          await live.answer(requestId, answer);
        }
      };
      void receive().catch(() => socket.destroy());
      await live.send({ text: turn.text, mentions: [], ...(staged && { attachments: staged.attachments }) });
      for await (const event of live.events()) {
        if (socket.destroyed) return;
        if (event.type === "turn.done") {
          const ref = live.nativeRef();
          if (ref) socket.write(`${JSON.stringify({ type: "session.ref", ref })}\n`);
          finished = true;
          await live.close();
          socket.end(`${JSON.stringify(event)}\n`);
          return;
        }
        if (event.type === "subagent.started" || event.type === "subagent.updated" || event.type === "subagent.done") {
          const { type, subagentId, title } = event;
          const lifecycle =
            event.type === "subagent.started"
              ? { parentSubagentId: event.parentSubagentId, parentToolCallId: null }
              : { status: event.status, summary: null };
          socket.write(`${JSON.stringify({ type, subagentId, title, ...lifecycle })}\n`);
          continue;
        }
        if (
          [
            "text.delta",
            "text.done",
            "permission.requested",
            "question.requested",
            "request.cancelled",
            "session.ref",
            "error",
          ].includes(event.type)
        )
          socket.write(`${JSON.stringify(event)}\n`);
      }
    } finally {
      await stop();
      active.delete(turn.threadId);
      await staged?.close();
    }
  }
  void run()
    .catch(() => socket.destroy())
    .finally(() => {
      if (!socket.writableEnded) socket.destroy();
    });
});
server.listen(config.socket, () => chmodSync(config.socket, 0o660));
