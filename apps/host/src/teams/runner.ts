import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import {
  AgentEvent,
  NativeRef,
  RequestAnswer,
  TeamAttachment,
  TeamId,
  TeamRuntime,
  TeamSelection,
} from "@ramulus/core";
import { z } from "zod";
import { nonce, requireTeam } from "./proofs.ts";

import { sendRunnerAttachments } from "./runner-attachments.ts";

const RunnerInfo = TeamRuntime.extend({ attachments: z.boolean().optional() });
type RunnerInfo = z.infer<typeof RunnerInfo>;
export const RunnerTurn = z.strictObject({
  workspaceId: TeamId,
  threadId: TeamId,
  turnId: TeamId,
  text: z.string().max(32000),
  ref: NativeRef.nullable(),
  selection: TeamSelection.optional(),
  attachments: z.array(TeamAttachment).max(16).optional(),
});
export const RunnerAnswer = z.strictObject({ requestId: z.string(), answer: RequestAnswer });
export type TeamRun = { stop: () => void; answer: (requestId: string, answer: RequestAnswer) => void };
export interface TeamRunner {
  ready(): boolean;
  describe?(): Promise<RunnerInfo | undefined>;
  start(turn: z.infer<typeof RunnerTurn>, event: (e: AgentEvent | null) => void, files?: readonly string[]): TeamRun;
}
export function runnerPayload(challenge: string, data: string) {
  return new TextEncoder().encode(JSON.stringify(["ramulus-team-runner-v1", challenge, data]));
}
export function socketRunner(path: string | undefined, sign: (v: Uint8Array) => string): TeamRunner {
  // The service is installed by the operator under a separate, restricted OS account.
  function ready() {
    if (!path || !isAbsolute(path) || !process.getuid) return false;
    try {
      const s = lstatSync(path);
      return s.isSocket() && s.uid !== process.getuid() && s.uid !== 0 && (s.mode & 7) === 0;
    } catch {
      return false;
    }
  }
  function authorize(socket: ReturnType<typeof createConnection>, challenge: string, payload: unknown) {
    const data = JSON.stringify(payload);
    socket.write(`${JSON.stringify({ id: nonce(), data, signature: sign(runnerPayload(challenge, data)) })}\n`);
  }

  // Old runners reject the signed description request without starting a turn.
  // Cache across long polls and discard on socket replacement.
  let cached: { identity: string; until: number; value: Promise<RunnerInfo | undefined> } | undefined;
  async function describe() {
    if (!path || !ready()) return;
    const { dev, ino, ctimeMs } = lstatSync(path);
    const identity = `${dev}:${ino}:${ctimeMs}`;
    if (cached?.identity === identity && Date.now() < cached.until) return cached.value;
    const socket = createConnection(path);
    const lines = createInterface({ input: socket });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => lines.close());
    const deadline = setTimeout(() => socket.destroy(), 1500);
    const value = (async () => {
      try {
        const iterator = lines[Symbol.asyncIterator]();
        const challenge = TeamId.parse((await iterator.next()).value);
        authorize(socket, challenge, { type: "describe", attachments: true });
        const line = await iterator.next();
        return line.done ? undefined : RunnerInfo.parse(JSON.parse(line.value));
      } catch {
        return undefined;
      } finally {
        clearTimeout(deadline);
        lines.close();
        socket.destroy();
      }
    })();
    cached = { identity, until: Date.now() + 30000, value };
    return value;
  }
  return {
    ready,
    describe,
    start(turn, event, files) {
      const transfer = new AbortController();
      let uploading = false;
      requireTeam(path && ready(), 403);
      const socket = createConnection(path);
      const lines = createInterface({ input: socket });
      lines.on("error", () => socket.destroy());
      let started = false,
        stopping = false,
        done = false;
      const deadline = setTimeout(() => socket.destroy(), 10000);
      let stopDeadline: ReturnType<typeof setTimeout> | undefined;
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        transfer.abort();
        clearTimeout(deadline);
        clearTimeout(stopDeadline);
        lines.close();
        if (!done) event(null);
      });
      lines.on("line", (line) => {
        try {
          if (done) return;
          if (!started) {
            const challenge = TeamId.parse(line);
            if (stopping) {
              socket.destroy();
              return;
            }
            authorize(socket, challenge, turn);
            started = true;
            if (files?.length) {
              uploading = true;
              void sendRunnerAttachments(socket, files, transfer.signal).then(
                () => {
                  uploading = false;
                },
                () => socket.destroy(),
              );
            }
            clearTimeout(deadline);
            return;
          }
          const e = AgentEvent.parse(JSON.parse(line));
          if (e.type === "turn.done") {
            done = true;
            socket.end();
          }
          event(e);
        } catch {
          socket.destroy();
        }
      });
      return {
        stop() {
          if (stopping || done) return;
          stopping = true;
          if (!started || uploading) socket.destroy();
          else {
            socket.write("stop\n");
            // Output can continue after cancellation. Bound the wait even on an active socket.
            stopDeadline = setTimeout(() => socket.destroy(), 5000);
          }
        },
        answer(requestId, answer) {
          requireTeam(started && !done && !stopping, 409);
          socket.write(`${JSON.stringify({ requestId, answer })}\n`);
        },
      };
    },
  };
}
