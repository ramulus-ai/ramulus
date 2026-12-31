import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { AgentEvent, NativeRef, RequestAnswer, TeamId } from "@ramulus/core";
import { z } from "zod";
import { nonce, requireTeam } from "./proofs.ts";

export const RunnerTurn = z.strictObject({
  workspaceId: TeamId,
  threadId: TeamId,
  turnId: TeamId,
  text: z.string().max(32000),
  ref: NativeRef.nullable(),
});
export const RunnerAnswer = z.strictObject({ requestId: z.string(), answer: RequestAnswer });
export type TeamRun = { stop: () => void; answer: (requestId: string, answer: RequestAnswer) => void };
export interface TeamRunner {
  ready(): boolean;
  start(turn: z.infer<typeof RunnerTurn>, event: (e: AgentEvent | null) => void): TeamRun;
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
  return {
    ready,
    start(turn, event) {
      requireTeam(path && ready(), 403);
      const socket = createConnection(path);
      const lines = createInterface({ input: socket });
      lines.on("error", () => socket.destroy());
      let started = false,
        stopping = false,
        done = false;
      const deadline = setTimeout(() => socket.destroy(), 10000);
      let stopDeadline: ReturnType<typeof setTimeout> | undefined;
      const id = nonce();
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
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
            const data = JSON.stringify({ ...turn });
            socket.write(`${JSON.stringify({ id, data, signature: sign(runnerPayload(challenge, data)) })}\n`);
            started = true;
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
          if (!started) socket.destroy();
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
