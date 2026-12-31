/**
 * Scripted Realtime peer. See apps/host/src/computer/live-runner.ts for the wire
 * format. The model can act only after observing both the new image over WS
 * and an instruction from the SDK. Each generated step has the same delay.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import type { Protocol, Trial } from "./bench-computer-live-trace.ts";

const { WebSocketServer } = createRequire(new URL("../apps/host/package.json", import.meta.url))("ws");
type Peer = {
  on(type: "message", handler: (input: Buffer) => void): void;
  send(message: string): void;
  terminate(): void;
};
type Call = Trial["calls"][number];

export const stepMs = 48;
// Use the same cadence for three individual calls and one streamed call.
// With a 96 ms move this leaves time to observe a third step in flight.
export const sequenceStepMs = 72;

function readReceipt(call: Call, output: string, kinds: string[], protocol: Protocol) {
  const parsed = JSON.parse(output);
  const result = parsed.error ?? parsed;
  if (parsed.error || result.stopped) {
    const code = result.stopped ?? result.code;
    call.error = typeof code === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(code) ? code : "tool_error";
  }
  if (protocol === "single") {
    if (!call.error && (result.status === "sent" || result.status === "confirmed")) call.statuses = [result.status];
    call.confirmed = !call.error && result.status === "confirmed";
    return;
  }
  const { completedSteps, results, verificationPending } = result;
  if (
    !Number.isInteger(completedSteps) ||
    !Array.isArray(results) ||
    completedSteps !== results.length ||
    typeof verificationPending !== "boolean" ||
    !results.every((r, i) => r.kind === kinds[i] && ["confirmed", "sent", "matched"].includes(r.status))
  ) {
    call.error ??= "invalid_plan_receipt";
    return;
  }
  call.statuses = results.map((result) => result.status);
  call.completedSteps = completedSteps;
  call.verificationPending = verificationPending;
  call.confirmed =
    !call.error &&
    !verificationPending &&
    completedSteps === kinds.length &&
    results.every((r) => r.status === (r.kind === "wait_control" ? "matched" : "confirmed"));
}

export class RealtimePeer {
  readonly trial: Trial;
  readonly protocol: Protocol;
  readonly now: () => number;
  readonly calls = new Map<string, { call: Call; kinds: string[] }>();
  readonly requests: unknown[] = [];
  readonly text: string[] = [];
  readonly tools = new Set<string>();
  socket?: Peer;
  blank = false;
  pixels?: Buffer;
  private changedFrame?: number;
  private suggestion?: { nx: number; ny: number; frame: number };
  private readonly compact: boolean;
  constructor(trial: Trial, protocol: Protocol, now: () => number, compact = false) {
    this.trial = trial;
    this.protocol = protocol;
    this.now = now;
    this.compact = compact && protocol === "plan" && trial.scenario === "move-move-click";
  }

  attach(socket: Peer) {
    this.socket = socket;
    socket.on("message", (data) => {
      try {
        const { type, item, response, session } = JSON.parse(data.toString());
        if (type === "session.update") {
          for (const tool of session.tools) this.tools.add(tool.name);
          this.send({ type: "session.updated", session: { id: "loopback" } });
        } else if (type === "response.create") {
          this.trial.modelRequests = (this.trial.modelRequests ?? 0) + 1;
          if (response?.conversation === "none") {
            assert(response.tool_choice === "none" && response.tools?.length === 0);
            assert(typeof response.metadata?.ramulus_lookahead === "string");
            this.predict(response.metadata);
          } else this.requests.push(response?.metadata);
        } else if (type === "response.cancel") {
          if (this.trial.interruptMs !== undefined) this.trial.cancelledMs ??= this.now();
          else this.trial.error = "unexpected_cancel";
        } else if (item?.type === "function_call_output") {
          const ref = this.calls.get(item.call_id);
          if (!ref) this.trial.error = "unknown_call_id";
          else if (ref.call.receiptMs !== undefined) this.trial.error = "duplicate_receipt";
          else {
            ref.call.receiptMs = this.now();
            readReceipt(ref.call, item.output, ref.kinds, this.protocol);
            if (this.trial.lookahead) {
              const candidate = JSON.parse(item.output).nextTargetCandidate;
              const expected = this.suggestion;
              this.trial.lookahead.matched =
                !!expected &&
                candidate?.forFrameSeq === expected.frame &&
                candidate.nx === expected.nx &&
                candidate.ny === expected.ny;
            }
          }
        } else if (type === "conversation.item.create" && item?.type === "message") {
          const part = item.content[0];
          if (part?.type === "input_image") {
            // The fixture uses a single grayscale IDAT chunk following IHDR.
            const png = Buffer.from(part.image_url.split(",")[1], "base64");
            const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
            if (pixels[40 * 101 + 31] === 255) this.blank = true;
            else {
              this.pixels = pixels;
              this.trial.frameMs ??= this.now();
              const expectedX = this.trial.scenario === "correction" ? 70 : 30;
              if (pixels[40 * 101 + expectedX + 1] === 0) {
                this.trial.feedbackMs ??= this.now();
                if (this.trial.lookahead) {
                  const observation = JSON.parse(item.content[1].text);
                  if (observation.context?.duringInput) this.changedFrame = observation.frameAnchor.frameSeq;
                }
              }
            }
          } else if (part?.type === "input_text" && !item.id) {
            this.trial.requestMs ??= this.now();
            this.trial.instructions++;
            this.text.push(part.text);
          }
          if (item.id)
            this.send({ type: "conversation.item.added", item: { id: item.id, type: "message", role: "user" } });
        }
      } catch {
        this.trial.error = "invalid_provider_message";
      }
    });
  }

  // This response sees the changed pixels but has no tools. It identifies
  // the other button and must not cause another action or continuation.
  private predict(metadata: unknown) {
    const draft = this.trial.lookahead;
    const frame = this.changedFrame;
    assert(draft && draft.requestMs === undefined && frame !== undefined && this.pixels);
    assert.equal(this.pixels[40 * 101 + 31], 0);
    draft.requestMs = this.now();
    const response = { id: "separate", metadata };
    this.send({ type: "response.created", response });
    const point = this.point(true);
    this.suggestion = { ...point, frame };
    void sleep(stepMs)
      .then(() => {
        draft.doneMs = this.now();
        this.send({
          type: "response.done",
          response: {
            ...response,
            status: "completed",
            output: [
              { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(point) }] },
            ],
          },
        });
      })
      .catch(() => {
        this.trial.error = "lookahead_failed";
      });
  }

  send(message: object) {
    assert(this.socket);
    this.socket.send(JSON.stringify(message));
  }

  // Derive both coordinates from the delivered image. The negative control
  // intentionally chooses the opposite button.
  point(right: boolean) {
    const pixels = this.pixels;
    assert(pixels);
    const centres: number[] = [];
    for (let i = 0; i < pixels.length; i++) {
      if (pixels[i] === 64 && (right ? i % 101 > 50 : i % 101 <= 50)) centres.push(i);
    }
    const centre = centres[Math.floor(centres.length / 2)];
    assert(centre);
    return { nx: ((centre % 101) - 1) / 100, ny: Math.floor(centre / 101) / 100 };
  }

  async begin(kind: "click" | "pointer_move", partialSingle = false) {
    const n = this.calls.size;
    const id = `resp_${n}`;
    const callId = `call_${n}`;
    const itemId = `item_${n}`;
    const name = this.protocol === "plan" ? "computer_plan" : "computer_act";
    const response = { id, metadata: this.requests[n] };
    const ref = { response_id: id, item_id: itemId, output_index: 0 };
    this.send({ type: "response.created", response });
    this.send({
      type: "response.output_item.added",
      response_id: id,
      output_index: 0,
      item: { id: itemId, type: "function_call", call_id: callId, name, arguments: "" },
    });
    const plan = this.protocol === "plan";
    const sequence = this.trial.scenario === "move-move-click";
    const right = sequence ? n === 0 : this.text.at(-1) === "Click right" || this.trial.scenario === "wrong-click";
    await sleep(sequence ? sequenceStepMs : stepMs);
    const waiting = plan && this.trial.scenario === "wait-click";
    const control = { role: "button", name: "Continue" };
    const pointer = (action: "click" | "pointer_move", side: boolean) => {
      const { nx, ny } = this.point(side);
      return this.compact
        ? JSON.stringify(`${action === "click" ? "C" : "M"}${Math.round(nx * 1000)},${Math.round(ny * 1000)}`)
        : JSON.stringify({ kind: action, nx, ny });
    };
    const first = waiting
      ? JSON.stringify({ kind: "wait_control", ...control })
      : pointer(plan ? "pointer_move" : kind, right);
    const encoding = this.compact ? "path" : "steps";
    let prefix = plan ? `{"${encoding}":[${first},` : partialSingle ? first.slice(0, -1) : first;
    const call: Call = { deltaMs: this.now() };
    if (!partialSingle || plan) call.firstStepMs = call.deltaMs;
    call.argumentDeltasMs = [call.deltaMs];
    if (plan && sequence) call.stepReadyMs = [call.deltaMs];
    const kinds = !plan
      ? [kind]
      : waiting
        ? ["wait_control", "click_control"]
        : sequence
          ? ["pointer_move", "pointer_move", "click"]
          : ["pointer_move", "click"];
    this.calls.set(callId, { call, kinds });
    this.trial.calls.push(call);
    const delta = (value: string) =>
      this.send({ type: "response.function_call_arguments.delta", ...ref, delta: value });
    delta(prefix);
    if (plan && sequence) {
      await sleep(sequenceStepMs);
      const second = `${pointer("pointer_move", false)},`;
      prefix += second;
      call.nextStepMs = this.now();
      call.argumentDeltasMs.push(call.nextStepMs);
      call.stepReadyMs?.push(call.nextStepMs);
      delta(second);
    }
    return {
      cancel: () => this.send({ type: "response.done", response: { ...response, status: "cancelled" } }),
      finish: () => {
        // Generate the next step from the freshest frame, after sending the
        // reversible prefix. Keep the original intent for a retired response.
        let args = first;
        if (plan) {
          const step = waiting
            ? JSON.stringify({ kind: "click_control", ...control })
            : pointer("click", sequence ? false : right);
          args = `${prefix}${step}]}`;
          if (sequence) call.stream = { encoding, bytes: Buffer.byteLength(args) };
        }
        if (prefix.length < args.length) {
          const at = this.now();
          call.firstStepMs ??= at;
          if (plan) call.nextStepMs ??= at;
          call.argumentDeltasMs?.push(at);
          call.stepReadyMs?.push(at);
          delta(args.slice(prefix.length));
        }
        call.doneMs = this.now();
        const done = { type: "response.function_call_arguments.done", ...ref, call_id: callId, name, arguments: args };
        this.send(done);
        if (this.trial.scenario === "replay") this.send(done);
        this.send({ type: "response.done", response: { ...response, status: "completed" } });
      },
      call,
    };
  }
}

export async function openModel() {
  const path = `/v1/realtime/${randomUUID()}`;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path });
  await once(server, "listening");
  let next: RealtimePeer | undefined;
  server.on("connection", (socket: Peer) => {
    if (!next) return socket.terminate();
    next.attach(socket);
    next = undefined;
  });
  return {
    endpointUrl: `ws://127.0.0.1:${server.address().port}${path}`,
    select(peer: RealtimePeer) {
      next = peer;
    },
    async close() {
      for (const ws of server.clients) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
