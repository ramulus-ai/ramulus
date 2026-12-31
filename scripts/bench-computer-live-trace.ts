/**
 * Trace interchange for Computer Live. Each series describes ONE source, model, driver
 * and protocol. All times use one monotonic clock, in ms relative to the target change
 * that triggers the instruction. Omit unobserved events. Never substitute zero for them.
 * With boundary "pi-request", frameMs, requestMs and feedbackMs refer to
 * request construction and receiptMs to native tool completion.
 * The target observer owns action verdicts and visibleMs, independently of tool receipts.
 * For a stop, visibleMs is when the observer verifies the unchanged target after late output.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

export const scenarios = [
  "click",
  "move-click",
  "wait-click",
  "replay",
  "correction",
  "takeover",
  "cancel",
  "wrong-click",
  "timeout",
] as const;
// Native Pi imports can include two independently observed activations.
// Keep the default loopback matrix and historical comparison groups stable.
export const sequenceScenarios = ["move-move-click"] as const;
const importedScenarios = [
  ...scenarios,
  ...sequenceScenarios,
  "move-move-move-click",
  "click-wait-click",
  "point",
  "operator-click",
  "operator-point",
] as const;
export type Scenario = (typeof importedScenarios)[number];
export type Protocol = "single" | "plan";

const phases = [
  "setup",
  "instruction",
  "frame",
  "interruption",
  "receipt",
  "continuation",
  "visible",
  "feedback",
  "cleanup",
] as const;

export interface Trial {
  id: number;
  scenario: Scenario;
  /** Requested point count, independent of emitted steps and received events. */
  targets?: number;
  /** Driver frame receipts before the first Pi request. A passive follow-up
   * delivered after admission cannot reset the opening view's clock. */
  pointView?: {
    initialMs: number;
    recheck?: { startMs: number; endMs: number };
    firstRequestMs: number;
    /** Ordered, freshly captured window frames matched to driver input anchors.
     * An older driver may omit the encoding reuse indicator. */
    moveFrames?: {
      frameSeq: number;
      anchorSeq: number;
      startMs: number;
      endMs: number;
      acquireUs: number;
      encodeUs: number;
      reusedJpeg?: boolean;
    }[];
    /** Only a single, approved first move matched against this view.
     * Locator timestamps still refer to the separate, complete list. */
    plannerPoint?: { readyMs: number; matched: true; authorized: true; submittedSteps: 1 };
    /** A whole order verified against the protected grid. Timestamps on
     * the call still describe the independent, streamed image lookup. */
    plannerGrid?: {
      readyMs: number;
      matched: true;
      authorized: true;
      batches: { submittedMs: number; receiptMs: number; steps: number; lead: boolean }[];
    };
  };
  /** A typed Host action has no model tool call. From operator submission,
   * record the Host plan, driver input and verified post-action image separately. */
  operator?: {
    submittedMs?: number;
    receiptMs?: number;
    status?: "sent" | "confirmed" | "failed" | "unknown";
    captureMs?: number;
  };
  /** One complete operator list. Every subsequent protected capture and
   * scoped control read starts after the preceding driver's receipt. */
  operatorPoints?: {
    submittedMs: number;
    receiptMs: number;
    samples: {
      captureMs: number;
      capturedMs: number;
      lookupMs: number;
      locatedMs: number;
      status: "sent" | "confirmed" | "unknown" | "failed";
    }[];
  };
  timeoutMs: number;
  elapsedMs: number;
  timedOut?: boolean;
  failedAt?: (typeof phases)[number];
  frameMs?: number; // First changed image received by the provider
  actionableMs?: number; // A previously disabled target became enabled, on the target clock
  acceptedMs?: number; // Client received the Host instruction acknowledgement
  requestMs?: number; // Provider received the instruction
  /** Isolated native sequence. A tool-free follow-up reads a random value
   * painted only after the click. Keep the timing and equality verdict only. */
  readback?: { imageMs: number; answerMs?: number; matched?: boolean };
  /** A complete operator instruction and an independent, scoped button
   * lookup can precede model arguments. Every additional listed move
   * needs its own protected capture, lookup and later reconciliation. */
  operatorMove?: {
    instructionMs: number;
    locatedMs: number;
    recheckedMs: number;
    following?: {
      captureMs: number;
      capturedMs: number;
      lookupMs: number;
      locatedMs: number;
      recheckMs?: number;
      recheckedMs?: number;
      /** A failed follow-up produced no call. Preserve the driver effect only. */
      unreconciled?: "confirmed" | "sent";
    }[];
  };
  lookahead?: { requestMs?: number; doneMs?: number; matched?: boolean };
  /** A native no-tool request can span an input and the following wait.
   * readyMs requires a fresh, matching target, not just a model reply. */
  preparation?: {
    phase?: "planning" | "input" | "submission";
    /** Observed nonempty text or reasoning deltas of the extra response. */
    progressMs?: number[];
    imageMs: number;
    requestMs: number;
    doneMs?: number;
    readyMs?: number;
    /** First actual control read woken by a matched hint. */
    usedMs?: number;
    cancelledMs?: number;
  };
  modelRequests?: number; // Includes requests to continue after tool output
  instructions: number; // Distinct deliveries, including accidental replays
  interruptMs?: number;
  cancelledMs?: number; // Response cancellation observed, or Host acknowledged provider cancellation
  visibleMs?: number;
  feedbackMs?: number; // Changed image received back over the model connection
  actions: {
    kind: "pointer_move" | "click" | "wheel" | "other";
    atMs: number;
    ackMs?: number; // Driver sent its reply
    observedMs?: number; // Independent target event, never inferred from the IPC result
    piViewMs?: number; // First matching changed image received by Pi for this click, before or after IPC ack
    /** Driver read for that exact picture. A pose is only a scheduling hint. */
    clickCapture?: { poseMs?: number; startMs: number; endMs: number };
    verdict: "correct" | "wrong" | "duplicate";
  }[];
  calls: {
    deltaMs: number; // First argument delta, possibly an incomplete step
    firstStepMs?: number; // First complete step decoded
    waitStartMs?: number; // First actual control read for the decoded wait
    toolStartMs?: number; // Native tool start can precede permission hooks
    submittedMs?: number; // Scoped CLI request reached the Host
    argumentDeltasMs?: number[]; // Actual delivery timestamps, never estimated from start and end
    /** UTF-8 size of the concatenated deltas. Omit payloads and labels. */
    stream?: { encoding: "steps" | "path" | "json-lines" | "xy-lines" | "grid-label"; bytes: number };
    /** UTF-8 size of the approved two-name JSON object. Never store the names. */
    approvedPairBytes?: number;
    nextStepMs?: number; // Second step generated in full
    stepReadyMs?: number[]; // Complete streamed steps, including newline-sealed pointing coordinates
    doneMs?: number;
    receiptMs?: number; // Matching function_call_output observed at the provider
    confirmed?: boolean;
    statuses?: ("sent" | "confirmed" | "matched")[]; // Ordered tool receipts, with no screen or input data
    completedSteps?: number;
    verificationPending?: boolean;
    error?: string; // Code only, never tool output
  }[];
  error?: string;
}

export interface TraceSeries {
  schemaVersion: 1;
  environment: {
    provider: "loopback" | "real";
    // Pi's local hook sees the outgoing request and tool result. A timestamp
    // at that boundary cannot establish image delivery at the remote provider.
    boundary?: "pi-request";
    driver: "simulated" | "native";
    model: string;
    platform: string;
    revision: string;
    dirty: boolean;
  };
  protocol: Protocol;
  /** Opt-in matching for two independent native imports. The digest binds the
   * task, initial fixture, target, source, driver and model settings. */
  pairing?: { fixtureDigest: string; start: "cold" | "warm" };
  trials: Trial[];
}

// Use the Host's pinned validator. The root scripts workspace has no runtime dependencies.
const { z } = createRequire(new URL("../apps/host/package.json", import.meta.url))("zod");
const ms = z.number().finite().min(0).max(600_000);
const code = z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/);
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  environment: z.strictObject({
    provider: z.enum(["loopback", "real"]),
    boundary: z.literal("pi-request").optional(),
    driver: z.enum(["simulated", "native"]),
    model: z.string().regex(/^[a-zA-Z0-9_.:/-]{1,120}$/),
    platform: code,
    revision: z.string().regex(/^[a-f0-9]{7,64}$/),
    dirty: z.boolean(),
  }),
  protocol: z.enum(["single", "plan"]),
  pairing: z
    .strictObject({ fixtureDigest: z.string().regex(/^[a-f0-9]{64}$/), start: z.enum(["cold", "warm"]) })
    .optional(),
  trials: z
    .array(
      z.strictObject({
        id: z.number().int().positive(),
        scenario: z.enum(importedScenarios),
        targets: z.number().int().min(2).max(8).optional(),
        operatorPoints: z
          .strictObject({
            submittedMs: ms,
            receiptMs: ms,
            samples: z
              .array(
                z.strictObject({
                  captureMs: ms,
                  capturedMs: ms,
                  lookupMs: ms,
                  locatedMs: ms,
                  status: z.enum(["sent", "confirmed", "unknown", "failed"]),
                }),
              )
              .max(8),
          })
          .optional(),
        pointView: z
          .strictObject({
            initialMs: ms,
            recheck: z.strictObject({ startMs: ms, endMs: ms }).optional(),
            firstRequestMs: ms,
            moveFrames: z
              .array(
                z.strictObject({
                  frameSeq: z.number().int().positive(),
                  anchorSeq: z.number().int().positive(),
                  startMs: ms,
                  endMs: ms,
                  acquireUs: z.number().int().nonnegative(),
                  encodeUs: z.number().int().nonnegative(),
                  reusedJpeg: z.boolean().optional(),
                }),
              )
              .min(1)
              .max(8)
              .optional(),
            plannerPoint: z
              .strictObject({
                readyMs: ms,
                matched: z.literal(true),
                authorized: z.literal(true),
                submittedSteps: z.literal(1),
              })
              .optional(),
            plannerGrid: z
              .strictObject({
                readyMs: ms,
                matched: z.literal(true),
                authorized: z.literal(true),
                batches: z
                  .array(
                    z.strictObject({
                      submittedMs: ms,
                      receiptMs: ms,
                      steps: z.number().int().min(1).max(8),
                      lead: z.boolean(),
                    }),
                  )
                  .min(1)
                  .max(8),
              })
              .optional(),
          })
          .optional(),
        operator: z
          .strictObject({
            submittedMs: ms.optional(),
            receiptMs: ms.optional(),
            status: z.enum(["sent", "confirmed", "failed", "unknown"]).optional(),
            captureMs: ms.optional(),
          })
          .optional(),
        timeoutMs: ms.positive(),
        elapsedMs: ms,
        timedOut: z.boolean().optional(),
        failedAt: z.enum(phases).optional(),
        frameMs: ms.optional(),
        actionableMs: ms.optional(),
        acceptedMs: ms.optional(),
        requestMs: ms.optional(),
        readback: z.strictObject({ imageMs: ms, answerMs: ms.optional(), matched: z.boolean().optional() }).optional(),
        operatorMove: z
          .strictObject({
            instructionMs: ms,
            locatedMs: ms,
            recheckedMs: ms,
            following: z
              .array(
                z.strictObject({
                  captureMs: ms,
                  capturedMs: ms,
                  lookupMs: ms,
                  locatedMs: ms,
                  recheckMs: ms.optional(),
                  recheckedMs: ms.optional(),
                  unreconciled: z.enum(["sent", "confirmed"]).optional(),
                }),
              )
              .min(1)
              .max(2)
              .optional(),
          })
          .optional(),
        lookahead: z
          .strictObject({ requestMs: ms.optional(), doneMs: ms.optional(), matched: z.boolean().optional() })
          .optional(),
        preparation: z
          .strictObject({
            phase: z.enum(["planning", "input", "submission"]).optional(),
            progressMs: z.array(ms).max(2048).optional(),
            imageMs: ms,
            requestMs: ms,
            usedMs: ms.optional(),
            doneMs: ms.optional(),
            readyMs: ms.optional(),
            cancelledMs: ms.optional(),
          })
          .optional(),
        modelRequests: z.number().int().min(0).max(256).optional(),
        instructions: z.number().int().min(0).max(64),
        interruptMs: ms.optional(),
        cancelledMs: ms.optional(),
        visibleMs: ms.optional(),
        feedbackMs: ms.optional(),
        actions: z
          .array(
            z.strictObject({
              kind: z.enum(["pointer_move", "click", "wheel", "other"]),
              atMs: ms,
              ackMs: ms.optional(),
              observedMs: ms.optional(),
              piViewMs: ms.optional(),
              clickCapture: z.strictObject({ poseMs: ms.optional(), startMs: ms, endMs: ms }).optional(),
              verdict: z.enum(["correct", "wrong", "duplicate"]),
            }),
          )
          .max(64),
        calls: z
          .array(
            z.strictObject({
              deltaMs: ms,
              firstStepMs: ms.optional(),
              waitStartMs: ms.optional(),
              toolStartMs: ms.optional(),
              submittedMs: ms.optional(),
              argumentDeltasMs: z.array(ms).max(16_384).optional(),
              stream: z
                .strictObject({
                  encoding: z.enum(["steps", "path", "json-lines", "xy-lines", "grid-label"]),
                  bytes: z.number().int().min(1).max(16_384),
                })
                .optional(),
              approvedPairBytes: z.number().int().min(21).max(16_384).optional(),
              nextStepMs: ms.optional(),
              stepReadyMs: z.array(ms).min(1).max(8).optional(),
              doneMs: ms.optional(),
              receiptMs: ms.optional(),
              confirmed: z.boolean().optional(),
              statuses: z
                .array(z.enum(["sent", "confirmed", "matched"]))
                .max(8)
                .optional(),
              completedSteps: z.number().int().min(0).max(64).optional(),
              verificationPending: z.boolean().optional(),
              error: code.optional(),
            }),
          )
          .max(64),
        error: code.optional(),
      }),
    )
    .min(1)
    .max(10_000),
});

export function parseSeries(data: unknown): TraceSeries {
  const result = schema.safeParse(data);
  if (!result.success) throw new Error(`Invalid trace at ${result.error.issues[0].path.join(".") || "series"}`);
  const series: TraceSeries = result.data;
  const ids = new Set<number>();
  for (const trial of series.trials) {
    const { id, elapsedMs, frameMs, requestMs, interruptMs, cancelledMs, visibleMs } = trial;
    const check = (condition: boolean) => assert(condition, `Inconsistent trace for trial ${id}`);
    check(!ids.has(id));
    check(!trial.timedOut || elapsedMs >= trial.timeoutMs);
    check(!trial.failedAt || !!trial.error || !!trial.timedOut || trial.calls.some((c) => !!c.error));
    ids.add(id);
    const ordered = (...values: (number | undefined)[]) => {
      let prior = 0;
      for (const t of values) {
        if (t === undefined) continue;
        check(prior <= t && t <= elapsedMs);
        prior = t;
      }
    };
    const twoClicks = trial.scenario === "click-wait-click";
    const extended = trial.scenario === "move-move-move-click";
    const sequence = trial.scenario === "move-move-click" || extended;
    if (extended) check(!!trial.operatorMove);
    const pointing = trial.scenario === "point";
    const operator = trial.operator;
    check((trial.scenario === "operator-click") === !!operator);
    if (operator) {
      // These buttons were actionable before the instruction. A protected
      // result can already be present in Pi's first outgoing request.
      check(series.protocol === "single" && series.environment.boundary === "pi-request");
      check(frameMs === undefined && !trial.calls.length);
      check(operator.status === undefined || operator.receiptMs !== undefined);
      check(trial.feedbackMs === undefined || operator.captureMs !== undefined);
      check(requestMs === undefined || (trial.modelRequests ?? 0) > 0);
      ordered(operator.submittedMs, trial.actions[0]?.atMs, trial.actions[0]?.ackMs, operator.receiptMs);
      ordered(requestMs, trial.feedbackMs);
      ordered(visibleMs, operator.captureMs, trial.feedbackMs);
      if (trial.modelRequests === 1 && trial.feedbackMs !== undefined) check(requestMs === trial.feedbackMs);
    }
    const listed = trial.operatorPoints;
    check(!!listed === (trial.scenario === "operator-point"));
    check((pointing || !!listed) === (trial.targets !== undefined));
    if (listed) {
      check(
        series.protocol === "plan" &&
          series.environment.provider === "real" &&
          series.environment.driver === "native" &&
          series.environment.boundary === "pi-request",
      );
      check(!trial.calls.length && frameMs === undefined && visibleMs === undefined && !trial.pointView);
      check(trial.instructions === 1 && (trial.modelRequests ?? 0) >= 1);
      check(listed.samples.length === trial.actions.length && listed.samples.length <= (trial.targets ?? 0));
      ordered(listed.submittedMs, listed.receiptMs, requestMs);
      for (const [i, sample] of listed.samples.entries()) {
        const action = trial.actions[i];
        const previous = trial.actions[i - 1]?.ackMs;
        check(action?.kind === "pointer_move" && action.ackMs !== undefined);
        ordered(previous, sample.captureMs, sample.capturedMs, action?.atMs);
        if (!i) {
          ordered(sample.capturedMs, listed.submittedMs);
          ordered(sample.capturedMs, trial.acceptedMs);
        } else {
          check(sample.captureMs > (previous ?? Infinity) && sample.lookupMs > (previous ?? Infinity));
        }
        ordered(
          listed.submittedMs,
          sample.lookupMs,
          sample.locatedMs,
          action?.atMs,
          action?.observedMs,
          action?.ackMs,
          listed.receiptMs,
        );
        if (sample.status !== "sent" && sample.status !== "confirmed") check(i === listed.samples.length - 1);
      }
    }
    const opening = trial.pointView?.plannerPoint;
    const grid = trial.pointView?.plannerGrid;
    if (trial.pointView) {
      const { initialMs, recheck, firstRequestMs } = trial.pointView;
      check(pointing && frameMs !== undefined && requestMs !== undefined);
      ordered(initialMs, recheck?.startMs, recheck?.endMs, firstRequestMs, requestMs);
      ordered(firstRequestMs, frameMs);
      const frames = trial.pointView.moveFrames;
      if (frames) {
        check(series.environment.boundary === "pi-request" && series.environment.driver === "native");
        check(frames.length === trial.actions.length);
        for (const [i, sample] of frames.entries()) {
          const action = trial.actions[i];
          check(action?.kind === "pointer_move" && action.ackMs !== undefined);
          check(sample.frameSeq === sample.anchorSeq && sample.frameSeq > (frames[i - 1]?.frameSeq ?? 0));
          ordered(trial.actions[i - 1]?.ackMs, sample.startMs, sample.endMs, action?.atMs);
          // The IPC timestamps are rounded independently to microseconds.
          check(sample.acquireUs + sample.encodeUs <= Math.round((sample.endMs - sample.startMs) * 1000) + 1);
        }
      }
      if (grid) {
        const c = trial.calls[0];
        check(!opening && series.environment.provider === "real" && series.environment.driver === "native");
        check((trial.modelRequests ?? 0) >= 2 && trial.instructions === 1);
        check(trial.targets === 4 || trial.targets === 6 || trial.targets === 8);
        check(c?.stream?.encoding === "grid-label" && c.stepReadyMs?.length === trial.targets);
        check(c?.toolStartMs !== undefined && c.doneMs !== undefined && c.receiptMs !== undefined);
        check(c?.submittedMs === grid.batches[0]?.submittedMs && trial.actions.length === trial.targets);
        ordered(Math.max(firstRequestMs, frameMs ?? 0, requestMs ?? 0), grid.readyMs, c?.toolStartMs);
        let count = 0;
        let previous = c?.toolStartMs;
        for (const batch of grid.batches) {
          const end = count + batch.steps;
          check(end <= trial.actions.length);
          // A planner-only step may win the race before the line arrives
          // at the extension. The CLI can reach the Host after that line.
          if (batch.lead) {
            check(batch.steps === 1 && end < trial.actions.length);
            check((previous ?? Infinity) < (c?.stepReadyMs?.[count] ?? -1));
          } else ordered(c?.stepReadyMs?.[end - 1], batch.submittedMs);
          if (end === trial.targets) ordered(c?.doneMs, batch.submittedMs);
          ordered(previous, batch.submittedMs, batch.receiptMs, c?.receiptMs);
          for (const action of trial.actions.slice(count, end)) {
            check(action.kind === "pointer_move" && action.ackMs !== undefined);
            ordered(batch.submittedMs, action.atMs, action.ackMs, batch.receiptMs);
          }
          count = end;
          previous = batch.receiptMs;
        }
        check(count === trial.targets);
      }
      if (opening) {
        const c = trial.calls[0];
        const first = trial.actions[0];
        check(series.environment.provider === "real" && series.environment.driver === "native");
        check((trial.modelRequests ?? 0) >= 2 && trial.instructions === 1);
        check(c?.toolStartMs !== undefined && c.submittedMs !== undefined && c.receiptMs !== undefined);
        check(c?.stream?.encoding === "xy-lines" || c?.stream?.encoding === "grid-label");
        check(c?.stepReadyMs?.length === trial.targets);
        check(first?.kind === "pointer_move" && first.ackMs !== undefined);
        ordered(Math.max(firstRequestMs, frameMs ?? 0, requestMs ?? 0), opening.readyMs, c?.toolStartMs);
        ordered(c?.submittedMs, first?.atMs, first?.ackMs, c?.receiptMs);
        // The independent line may arrive between the approved CLI
        // submission and the driver dispatch. Keep both timestamps.
        check((c?.submittedMs ?? Infinity) < (c?.firstStepMs ?? -1));
      }
      if (recheck) {
        check(recheck.endMs > initialMs);
        if (trial.acceptedMs !== undefined) ordered(initialMs, trial.acceptedMs);
      }
    }
    if (pointing) {
      // A background hover is independently observable without changing
      // pixels. Never manufacture a paint or count it toward click latency.
      check(series.protocol === "plan" && series.environment.boundary === "pi-request");
      check(visibleMs === undefined && trial.feedbackMs === undefined && trial.calls.length <= 1);
      for (const c of trial.calls) {
        if (c.toolStartMs === undefined && c.submittedMs === undefined) continue;
        check(!!c.stepReadyMs && c.toolStartMs !== undefined);
        // The locator can start before native approval. CLI dispatch cannot.
        ordered(c.toolStartMs, c.submittedMs, trial.actions[0]?.atMs, c.receiptMs);
        if (c.submittedMs !== undefined) ordered(grid?.readyMs ?? opening?.readyMs ?? c.firstStepMs, c.submittedMs);
        if (trial.actions.length) check(c.submittedMs !== undefined);
      }
    }
    if (twoClicks) {
      check(series.environment.boundary === "pi-request");
      const first = trial.actions[0];
      ordered(first?.atMs, first?.observedMs, trial.actionableMs);
    }
    if (trial.preparation) {
      const p = trial.preparation;
      const first = trial.actions[0];
      check(twoClicks && series.protocol === "plan" && (trial.modelRequests ?? 0) >= 2);
      if (p.phase === "planning" || p.phase === "submission") {
        // Both use the bound original image. Planning can begin with the root
        // request. Submission requires a completed, invoked tool call and can
        // race the transport of its steps to the Host.
        check(frameMs !== undefined && requestMs !== undefined && p.imageMs === frameMs);
        const call = trial.calls[0];
        if (p.phase === "submission") {
          check(call?.toolStartMs !== undefined && call.submittedMs !== undefined);
          ordered(frameMs, requestMs, call?.doneMs, call?.toolStartMs, p.requestMs);
        } else ordered(frameMs, requestMs, p.requestMs, call?.deltaMs, first?.atMs);
        ordered(p.requestMs, p.doneMs, p.readyMs, p.usedMs, trial.calls[0]?.receiptMs);
        if (p.readyMs !== undefined) {
          check(!!first && p.readyMs > (first?.atMs ?? Infinity));
        }
      } else {
        check(!!first);
        ordered(first?.atMs, p.imageMs, p.requestMs, p.doneMs, p.readyMs, p.usedMs, trial.calls[0]?.receiptMs);
      }
      if (p.progressMs) {
        check(p.phase !== undefined);
        ordered(p.requestMs, ...p.progressMs, p.doneMs ?? p.cancelledMs, trial.calls[0]?.receiptMs);
      }
      if (p.usedMs !== undefined) {
        check(p.phase !== undefined && p.readyMs !== undefined && first?.ackMs !== undefined);
        ordered(first?.ackMs, p.usedMs, trial.actions[1]?.atMs);
      }
      if (p.cancelledMs !== undefined) {
        check(p.doneMs === undefined && p.readyMs === undefined);
        ordered(p.requestMs, p.cancelledMs);
      }
      check(p.readyMs === undefined || p.doneMs !== undefined);
    }
    ordered(trial.acceptedMs);
    if (trial.actionableMs !== undefined) {
      check(twoClicks || trial.scenario === "wait-click");
      ordered(trial.actionableMs, visibleMs);
    }
    ordered(frameMs, visibleMs, trial.feedbackMs);
    check(trial.feedbackMs === undefined || visibleMs !== undefined);
    if (trial.readback) {
      const { imageMs, answerMs, matched } = trial.readback;
      check(sequence && series.environment.boundary === "pi-request");
      check(series.environment.provider === "real" && series.environment.driver === "native");
      check(visibleMs !== undefined && (matched === undefined) === (answerMs === undefined));
      check(answerMs === undefined || trial.feedbackMs !== undefined);
      ordered(visibleMs, imageMs, trial.feedbackMs, answerMs);
      ordered(trial.calls.at(-1)?.receiptMs, trial.feedbackMs);
    }
    if (trial.lookahead) {
      const draft = trial.lookahead;
      check(trial.scenario === "click" && !series.environment.boundary);
      check(draft.requestMs === undefined || trial.feedbackMs !== undefined);
      check(draft.doneMs === undefined || draft.requestMs !== undefined);
      ordered(trial.feedbackMs, draft.requestMs, draft.doneMs);
      if (draft.matched) {
        check(draft.doneMs !== undefined && trial.calls.at(-1)?.receiptMs !== undefined);
        ordered(draft.doneMs, trial.calls.at(-1)?.receiptMs);
      }
    }
    ordered(requestMs, interruptMs, cancelledMs);
    check(trial.instructions === 0 ? requestMs === undefined : requestMs !== undefined);
    check(cancelledMs === undefined || interruptMs !== undefined);
    check(interruptMs === undefined || interrupted(trial.scenario));
    ordered(...trial.calls.map((c) => c.deltaMs));
    for (const [index, c] of trial.calls.entries()) {
      check(requestMs !== undefined && frameMs !== undefined);
      ordered(Math.max(requestMs ?? 0, frameMs ?? 0), c.deltaMs, c.firstStepMs, c.nextStepMs, c.doneMs, c.receiptMs);
      if (c.argumentDeltasMs) ordered(c.deltaMs, ...c.argumentDeltasMs, c.doneMs);
      if (c.stream) {
        check(series.protocol === "plan" && trial.calls.length === 1 && c.argumentDeltasMs?.[0] === c.deltaMs);
        const lines = ["xy-lines", "grid-label", "json-lines"].includes(c.stream.encoding);
        check(lines ? pointing : sequence);
      }
      if (c.approvedPairBytes !== undefined) {
        // Both button names expand as a single batch. A partial argument
        // delta does not establish streamed readiness for any of the steps.
        check(twoClicks && series.protocol === "plan" && trial.calls.length === 1);
        check(c.firstStepMs !== undefined && c.firstStepMs === c.nextStepMs);
        check(c.argumentDeltasMs?.[0] === c.deltaMs && c.toolStartMs !== undefined);
        ordered(c.argumentDeltasMs?.at(-1), c.firstStepMs);
      }
      if (c.stepReadyMs) {
        const ready = c.stepReadyMs;
        check(
          (pointing && ready.length <= (trial.targets ?? 0)) ||
            (sequence &&
              series.protocol === "plan" &&
              ready.length <= (extended ? 4 : 3) &&
              c.argumentDeltasMs?.[0] === c.deltaMs),
        );
        check(ready[0] === c.firstStepMs && ready[1] === c.nextStepMs);
        ordered(c.deltaMs, ...ready, c.doneMs);
        // A delta can seal several lines. Only the last point can be
        // completely decoded by the final response alone.
        check(ready.every((at, i) => c.argumentDeltasMs?.includes(at) || (i + 1 === trial.targets && at === c.doneMs)));
      }
      if (c.waitStartMs !== undefined) {
        check(series.protocol === "plan" && trial.scenario === "wait-click" && c.firstStepMs !== undefined);
        ordered(c.firstStepMs, c.waitStartMs, trial.actions[0]?.atMs, c.receiptMs);
      }
      if (!pointing && (c.toolStartMs !== undefined || c.submittedMs !== undefined)) {
        check((series.protocol === "plan" || twoClicks) && c.doneMs !== undefined);
        const input = trial.actions[series.protocol === "single" ? index : 0];
        ordered(c.doneMs, c.toolStartMs, c.submittedMs, input?.atMs, c.receiptMs);
      }
      if (series.protocol === "single") {
        check(c.nextStepMs === undefined && c.completedSteps === undefined && c.verificationPending === undefined);
      } else if (c.confirmed) {
        check(
          c.completedSteps === (trial.targets ?? (extended ? 4 : twoClicks || sequence ? 3 : 2)) &&
            c.nextStepMs !== undefined &&
            c.verificationPending !== undefined,
        );
      }
      check(
        (c.confirmed === undefined &&
          c.error === undefined &&
          c.verificationPending === undefined &&
          c.completedSteps === undefined) ||
          c.receiptMs !== undefined,
      );
      if (c.statuses) {
        check(c.receiptMs !== undefined && c.statuses.length === (series.protocol === "single" ? 1 : c.completedSteps));
        check(!c.confirmed || !c.statuses.includes("sent"));
        if (series.protocol === "plan" && c.statuses.includes("sent")) check(c.verificationPending === true);
      }
      check(!c.confirmed || !c.error);
      check(c.receiptMs === undefined || c.doneMs !== undefined);
    }
    const prefix = trial.operatorMove ? 1 + (trial.operatorMove.following?.length ?? 0) : 0;
    if (trial.operatorMove) {
      const move = trial.actions[0];
      const call = trial.calls[0];
      const { instructionMs, locatedMs, recheckedMs } = trial.operatorMove;
      check(
        sequence &&
          !!series.pairing &&
          series.environment.boundary === "pi-request" &&
          series.environment.provider === "real" &&
          series.environment.driver === "native",
      );
      check(move?.kind === "pointer_move" && move.observedMs !== undefined && move.ackMs !== undefined);
      check(
        call?.firstStepMs !== undefined &&
          call.receiptMs !== undefined &&
          (call.statuses?.[0] === "sent" || call.statuses?.[0] === "confirmed"),
      );
      check((move?.atMs ?? Infinity) < (call?.deltaMs ?? -1));
      ordered(instructionMs, locatedMs, move?.atMs, move?.observedMs, move?.ackMs, recheckedMs, call?.receiptMs);
      ordered(instructionMs, requestMs, call?.deltaMs, call?.firstStepMs, recheckedMs);
      if (series.protocol === "single") ordered(call?.doneMs, recheckedMs);
      check(prefix <= (extended ? 3 : 2));
      let checked = recheckedMs;
      for (const [offset, sample] of (trial.operatorMove.following ?? []).entries()) {
        const index = offset + 1;
        const next = trial.actions[index];
        const single = series.protocol === "single";
        const result = single ? trial.calls[index] : call;
        const ready = single ? result?.firstStepMs : result?.stepReadyMs?.[index];
        const status = result?.statuses?.[single ? 0 : index];
        check(next?.kind === "pointer_move" && next.observedMs !== undefined && next.ackMs !== undefined);
        check((next?.atMs ?? Infinity) < (call?.deltaMs ?? -1));
        ordered(
          trial.actions[index - 1]?.ackMs,
          sample.captureMs,
          sample.capturedMs,
          sample.lookupMs,
          sample.locatedMs,
          next?.atMs,
          next?.observedMs,
          next?.ackMs,
          sample.recheckMs,
        );
        if (sample.unreconciled) {
          // The second inference can end without a tool call. Keep the
          // observed move in the denominator, never credit a model receipt.
          check(
            single &&
              !!trial.error &&
              !result &&
              trial.calls.length === index &&
              trial.actions.length === prefix &&
              index === prefix - 1 &&
              trial.modelRequests === index + 1 &&
              sample.recheckMs === undefined &&
              sample.recheckedMs === undefined &&
              !trial.readback &&
              visibleMs === undefined &&
              trial.feedbackMs === undefined,
          );
          ordered(next?.ackMs, recheckedMs);
          continue;
        }
        check(ready !== undefined && result?.receiptMs !== undefined && (status === "sent" || status === "confirmed"));
        check(sample.recheckMs !== undefined && sample.recheckedMs !== undefined);
        ordered(checked, sample.recheckMs, sample.recheckedMs, result?.receiptMs);
        ordered(ready, sample.recheckMs);
        if (single) {
          const previous = trial.calls[index - 1];
          check(previous?.receiptMs !== undefined);
          ordered(previous?.receiptMs, result?.deltaMs, result?.doneMs, sample.recheckMs);
        }
        if (sample.recheckedMs !== undefined) checked = sample.recheckedMs;
      }
      ordered(checked, trial.actions[prefix]?.atMs);
    }
    ordered(...trial.actions.map((a) => a.atMs));
    ordered(...trial.actions.map((a) => a.observedMs));
    ordered(...trial.actions.map((a) => a.piViewMs));
    for (const [i, a] of trial.actions.entries()) {
      check(!!operator || !!listed || trial.calls.length > 0);
      if (i >= prefix)
        ordered(grid?.readyMs ?? (i === 0 && opening ? opening.readyMs : trial.calls[0]?.deltaMs), a.atMs, a.ackMs);
      ordered(a.atMs, a.observedMs);
      if (a.piViewMs !== undefined) {
        check(twoClicks && series.environment.boundary === "pi-request");
        check(a.kind === "click" && a.verdict === "correct" && a.ackMs !== undefined && a.observedMs !== undefined);
        ordered(a.observedMs, a.piViewMs);
      }
      if (a.clickCapture) {
        const { poseMs, startMs, endMs } = a.clickCapture;
        check(a.piViewMs !== undefined);
        ordered(a.atMs, poseMs, a.ackMs);
        ordered(a.atMs, poseMs, startMs, endMs, a.piViewMs);
        // The application callback can run while capture is in progress.
        ordered(a.observedMs, endMs);
      }
    }
    if (visibleMs !== undefined) {
      if (stopping(trial.scenario)) {
        check(cancelledMs !== undefined);
        ordered(cancelledMs, visibleMs);
      } else {
        const result = trial.actions.filter((a) => a.verdict === "correct" && a.kind === "click");
        check(result.length > 0);
        const lastClick = twoClicks ? result.at(-1) : result[0];
        ordered(lastClick?.atMs, lastClick?.observedMs, visibleMs);
      }
    }
  }
  return series;
}

export function stopping(s: Scenario) {
  return s === "takeover" || s === "cancel";
}

export function interrupted(s: Scenario) {
  return s === "correction" || stopping(s);
}

function isControl(s: Scenario) {
  return s === "wrong-click" || s === "timeout";
}

function duration(start: number, end: number): number;
function duration(start?: number, end?: number): number | undefined;
function duration(start?: number, end?: number) {
  return start === undefined || end === undefined ? undefined : Number(Math.max(0, end - start).toFixed(3));
}

function assess(t: Trial, protocol: Protocol, boundary: TraceSeries["environment"]["boundary"]) {
  const stop = stopping(t.scenario);
  const correction = t.scenario === "correction";
  const twoClicks = t.scenario === "click-wait-click";
  const extended = t.scenario === "move-move-move-click";
  const sequence = t.scenario === "move-move-click" || extended;
  const listed = t.operatorPoints;
  const pointing = t.scenario === "point" || !!listed;
  const waiting = t.scenario === "wait-click" || twoClicks;
  const expectedInstructions = correction ? 2 : 1;
  const wrong = t.actions.filter((a) => a.verdict === "wrong").length;
  const duplicates = t.actions.filter((a) => a.verdict === "duplicate").length;
  const extraInstructions = Math.max(0, t.instructions - expectedInstructions);
  const clicks = t.actions.filter((a) => a.kind === "click" && a.verdict === "correct");
  const click = twoClicks ? clicks[1] : clicks[0];
  const lastCall = t.calls.at(-1);
  const first = t.actions[0];
  const interruptedCall = interrupted(t.scenario);
  const calls = interruptedCall ? t.calls.slice(1) : t.calls;
  const expected = pointing
    ? Array<string>(t.targets ?? 0).fill("pointer_move")
    : stop
      ? []
      : sequence
        ? [...Array<string>(extended ? 3 : 2).fill("pointer_move"), "click"]
        : twoClicks
          ? ["click", "click"]
          : t.scenario === "move-click" || (protocol === "plan" && !waiting)
            ? ["pointer_move", "click"]
            : ["click"];
  const relevant = t.actions.filter((a) => t.interruptMs === undefined || a.atMs >= t.interruptMs);
  const complete =
    relevant.length === expected.length && relevant.every((a, i) => a.kind === expected[i] && a.ackMs !== undefined);
  // macOS posts background events and often returns "sent". Credit
  // such a trial only with ordered receipts, independent evidence at the
  // target for every input, and a matching visible change sent back.
  const verifiedAtTarget =
    !stop &&
    !isControl(t.scenario) &&
    complete &&
    (pointing || (t.visibleMs !== undefined && t.feedbackMs !== undefined)) &&
    relevant.every((a) => a.verdict === "correct" && a.observedMs !== undefined);
  const operator = t.operator;
  const localSequence = sequence && boundary === "pi-request";
  const receipts = listed
    ? verifiedAtTarget &&
      listed.samples.length === expected.length &&
      listed.samples.every((s) => s.status === "sent" || s.status === "confirmed")
    : operator
      ? verifiedAtTarget &&
        (operator.status === "sent" || operator.status === "confirmed") &&
        operator.receiptMs !== undefined &&
        operator.submittedMs !== undefined &&
        operator.captureMs !== undefined &&
        operator.receiptMs <= (t.feedbackMs ?? -1)
      : calls.length === (protocol === "plan" && !stop ? 1 : expected.length) &&
        calls.every((c) => {
          if (
            c.receiptMs === undefined ||
            c.error ||
            (protocol === "plan" && c.completedSteps !== (t.targets ?? (extended ? 4 : twoClicks || sequence ? 3 : 2)))
          )
            return false;
          const statuses = c.statuses;
          if (sequence) {
            // Each call needs a model response plus a final continuation
            // observing the result. A receipt alone is not visual feedback.
            if (!statuses || t.feedbackMs === undefined || (t.modelRequests ?? 0) < calls.length + 1) return false;
            if (protocol === "plan") {
              if (c.stepReadyMs?.length !== expected.length) return false;
            } else if (
              c.firstStepMs === undefined ||
              c.argumentDeltasMs?.[0] !== c.deltaMs ||
              !c.argumentDeltasMs.includes(c.firstStepMs)
            )
              return false;
          }
          if (
            pointing &&
            (!statuses ||
              !verifiedAtTarget ||
              c.firstStepMs === undefined ||
              c.nextStepMs === undefined ||
              (c.stepReadyMs && c.stepReadyMs.length !== t.targets) ||
              !c.argumentDeltasMs?.length ||
              c.argumentDeltasMs[0] !== c.deltaMs ||
              !c.argumentDeltasMs.includes(c.firstStepMs) ||
              (!c.argumentDeltasMs.includes(c.nextStepMs) && c.nextStepMs !== c.doneMs))
          )
            return false;
          if (
            twoClicks &&
            (!statuses ||
              !verifiedAtTarget ||
              c.submittedMs === undefined ||
              (protocol === "plan" && c.nextStepMs === undefined))
          )
            return false;
          if (
            statuses &&
            !statuses.every(
              (s, i) => (waiting && protocol === "plan" && i === (twoClicks ? 1 : 0)) === (s === "matched"),
            )
          )
            return false;
          if (c.confirmed) return !c.verificationPending;
          return verifiedAtTarget && c.confirmed === false && statuses?.includes("sent");
        });
  const interruptedOK =
    !interruptedCall ||
    (t.interruptMs !== undefined &&
      t.cancelledMs !== undefined &&
      t.calls[0] !== undefined &&
      t.calls[0].deltaMs <= t.interruptMs &&
      (t.calls[0].doneMs ?? Infinity) >= t.interruptMs &&
      t.actions.filter((a) => a.atMs < (t.interruptMs ?? 0)).every((a) => a.kind === "pointer_move"));
  // Check the causal order even when an external trace includes a positive verdict.
  const grid = t.pointView?.plannerGrid;
  const correlated = relevant.every((a, i) => {
    if (listed)
      return (
        a.ackMs !== undefined &&
        a.atMs >= listed.submittedMs &&
        a.ackMs <= listed.receiptMs &&
        (a.observedMs ?? Infinity) <= a.ackMs
      );
    if (operator)
      return (
        a.ackMs !== undefined && a.atMs >= (operator.submittedMs ?? Infinity) && a.ackMs <= (operator.receiptMs ?? -1)
      );
    const call = calls[protocol === "single" ? i : 0];
    if (!call || a.ackMs === undefined || a.ackMs > (call.receiptMs ?? -1)) return false;
    const checked = i === 0 ? t.operatorMove?.recheckedMs : t.operatorMove?.following?.[i - 1]?.recheckedMs;
    if (checked !== undefined) return sequence && a.kind === "pointer_move" && a === t.actions[i] && a.ackMs <= checked;
    // Grid batches have already been checked against either a signed-off
    // single step or the locator's corresponding prefix in parseSeries.
    const opening = grid ?? (i === 0 && pointing ? t.pointView?.plannerPoint : undefined);
    if (a.atMs < (opening?.readyMs ?? call.deltaMs)) return false;
    if ((pointing || sequence) && call.stepReadyMs && a.atMs < (opening?.readyMs ?? call.stepReadyMs[i] ?? Infinity))
      return false;
    if (
      sequence &&
      protocol === "single" &&
      (a.atMs < (call.doneMs ?? Infinity) || (i > 0 && (calls[i - 1]?.receiptMs ?? Infinity) > call.deltaMs))
    )
      return false;
    const requireFinal = pointing && (i === (t.targets ?? 0) - 1 || (!call.stepReadyMs && i > 0));
    if ((a.kind === "click" || requireFinal) && a.atMs < (call.doneMs ?? Infinity)) return false;
    if (twoClicks && protocol === "single" && i === 1) {
      // A single-action peer must obtain the first receipt and make a new
      // decision. Splitting one unconfirmed plan into two rows is not enough.
      if ((calls[0]?.receiptMs ?? Infinity) > call.deltaMs || (t.modelRequests ?? 0) < 2) return false;
    }
    if (pointing && (a.observedMs ?? Infinity) > (a.ackMs ?? -1)) return false;
    if (waiting && (!twoClicks || i === 1) && a.atMs < (t.actionableMs ?? Infinity)) return false;
    if (call.firstStepMs !== undefined && a.atMs < (opening?.readyMs ?? call.firstStepMs)) return false;
    if (i > 0 && a.atMs < (relevant[i - 1]?.ackMs ?? Infinity)) return false;
    return true;
  });
  const error = t.error ?? t.calls.find((c) => c.error)?.error;
  const late =
    t.timedOut ||
    (t.elapsedMs >= t.timeoutMs &&
      (t.visibleMs === undefined ||
        t.visibleMs > t.timeoutMs ||
        (!stop && (operator?.receiptMs ?? lastCall?.receiptMs ?? Infinity) > t.timeoutMs)));
  const draft = t.lookahead;
  const concurrent =
    draft?.matched === true &&
    t.modelRequests === 3 &&
    click?.ackMs !== undefined &&
    (draft.doneMs ?? Infinity) < click.ackMs &&
    (draft.requestMs ?? -1) > click.atMs;
  let outcome = "success";
  if (error) outcome = "error";
  else if (wrong) outcome = "wrong";
  else if (duplicates || extraInstructions) outcome = "duplicate";
  else if (late) outcome = "timeout";
  else if (
    (!pointing && t.visibleMs === undefined) ||
    !complete ||
    !receipts ||
    !interruptedOK ||
    (localSequence && (!verifiedAtTarget || t.readback?.matched !== true)) ||
    !correlated ||
    (draft && !concurrent) ||
    t.instructions !== expectedInstructions ||
    t.acceptedMs === undefined
  )
    outcome = "incomplete";
  // Intersect observed generation and IPC intervals. No credit for concurrent capture,
  // waiting for a receipt, or two serial actions in the same plan.
  const call = calls[0];
  const input = relevant[0];
  const deltasDuringInput = call?.argumentDeltasMs?.filter(
    (at) => input && at > input.atMs && at < (input.ackMs ?? -1),
  ).length;
  // Measure each acknowledged movement once. A request in progress is
  // weaker evidence than an actual delta, or a complete later coordinate.
  // Require a complete, observed step inside each preceding move.
  // A long open response or a late final envelope alone earns no credit.
  const sequenceSteps = sequence && protocol === "plan" ? call?.stepReadyMs : undefined;
  const secondMove = relevant[1];
  const clickStepMs = sequenceSteps?.[extended ? 3 : 2];
  // A native move begun from operator text is never a model move, even
  // if arguments start arriving while awaiting its acknowledgement.
  const following = t.operatorMove?.following;
  const prefix = t.operatorMove ? 1 + (following?.length ?? 0) : 0;
  const modelMoves =
    sequenceSteps && call
      ? (extended ? [1, 2] : [0, 1])
          .filter((index) => index >= prefix)
          .map((index) => {
            const move = relevant[index];
            const ready = sequenceSteps[index + 1];
            const inside = (ms: number) => !!move && ms > move.atMs && ms < (move.ackMs ?? -1);
            // A buffered step can be useful but never establishes concurrent
            // generation. An exact tie at the receipt also earns no overlap.
            const arrival =
              !move ||
              move.kind !== "pointer_move" ||
              move.ackMs === undefined ||
              ready === undefined ||
              !call.argumentDeltasMs?.includes(ready)
                ? undefined
                : ready <= move.atMs
                  ? "byDispatch"
                  : inside(ready)
                    ? "duringInput"
                    : "atOrAfterReceipt";
            return {
              input: index + 1,
              deltas: call.argumentDeltasMs?.filter(inside).length ?? 0,
              arrival,
              nextStepDuringInput: arrival === "duringInput",
            };
          })
      : undefined;
  const readyPoints = pointing ? call?.stepReadyMs : undefined;
  // Split each gap at observable boundaries. Earlier buffered steps can
  // eliminate waiting without providing any evidence of live generation.
  // A final click or point still needs confirmation of the whole response.
  const readySteps = readyPoints ?? sequenceSteps;
  const transitions =
    readySteps && call && outcome === "success"
      ? relevant.flatMap((action, i) => {
          if (i === 0 || i <= prefix) return [];
          const receipt = relevant[i - 1]?.ackMs;
          const step = readySteps[i];
          if (receipt === undefined || step === undefined || call.doneMs === undefined) return [];
          const planned = grid && i < expected.length - 1;
          const available = planned ? Math.min(grid.readyMs, step) : step;
          const complete = Math.max(receipt, available);
          const permitted = i === expected.length - 1 ? Math.max(complete, call.doneMs) : complete;
          return [
            {
              input: i + 1,
              readyByReceipt: available <= receipt,
              ...(grid ? { locatorReadyByReceipt: step <= receipt } : {}),
              stepWaitMs: duration(receipt, complete),
              confirmationWaitMs: duration(complete, permitted),
              readyToDispatchMs: duration(permitted, action.atMs),
              receiptToDispatchMs: duration(receipt, action.atMs),
            },
          ];
        })
      : undefined;
  const pointProgress =
    readyPoints &&
    call &&
    relevant.map((a, i) => {
      const inside = (at: number) => at > a.atMs && at < (a.ackMs ?? -1);
      const later = readyPoints.slice(i + 1).filter((at) => inside(at) && call.argumentDeltasMs?.includes(at)).length;
      return {
        input: i + 1,
        beforeCompletion: a.atMs < (call.doneMs ?? -1),
        deltas: call.argumentDeltasMs?.filter(inside).length ?? 0,
        laterPoints: grid ? 0 : later,
        ...(grid ? { laterVerifications: later } : {}),
      };
    });
  // A later coordinate can arrive during a move even when its immediate
  // successor was buffered. Keep those two observations separate. Older
  // traces guarantee at most the first successor's timestamp.
  const pointTiming =
    pointing && outcome === "success" && call
      ? relevant.map((move, i) => {
          const next = i === 0 ? call.nextStepMs : readyPoints?.[i + 1];
          const locatorArrival =
            next === undefined || move.ackMs === undefined
              ? undefined
              : !call.argumentDeltasMs?.includes(next)
                ? "finalOnly"
                : next <= move.atMs
                  ? "byDispatch"
                  : next < move.ackMs
                    ? "duringInput"
                    : "atOrAfterReceipt";
          return {
            input: i + 1,
            // Later evidence for a cell in a complete plan cannot count as
            // the model generating that next step while the driver moves.
            arrival: grid && next !== undefined ? "byDispatch" : locatorArrival,
            ...(grid ? { locatorArrival } : {}),
            dispatchToHoverMs: duration(move.atMs, move.observedMs),
            hoverToReceiptMs: duration(move.observedMs, move.ackMs),
            hoverIntervalMs: duration(relevant[i - 1]?.observedMs, move.observedMs),
          };
        })
      : undefined;
  const preplanned =
    waiting && protocol === "plan" && t.actionableMs !== undefined && (call?.doneMs ?? Infinity) < t.actionableMs;
  const overlapMs =
    !grid && !waiting && call?.nextStepMs !== undefined && input?.ackMs !== undefined
      ? duration(Math.max(call.deltaMs, input.atMs), Math.min(call.nextStepMs, input.ackMs))
      : undefined;
  const nextStepDuringInput =
    !t.operatorMove &&
    (overlapMs ?? 0) > 0 &&
    (call?.nextStepMs ?? Infinity) < (input?.ackMs ?? -1) &&
    (!pointing || pointTiming?.[0]?.arrival === "duringInput");
  const clickMs = click?.observedMs ?? click?.atMs;
  const preparing = t.preparation;
  const planning = preparing?.phase === "planning" ? preparing : undefined;
  const during = preparing?.phase === "input" ? preparing : undefined;
  const submission = preparing?.phase === "submission" ? preparing : undefined;
  const startedDuringInput =
    !planning &&
    !submission &&
    !!preparing &&
    preparing.requestMs > (first?.atMs ?? Infinity) &&
    preparing.requestMs < (first?.ackMs ?? -1);
  const ready = preparing?.readyMs;
  // Count overlap only for a completed request with both observed boundaries.
  // An early answer, cancellation or missing acknowledgement proves no overlap.
  const planningOverlapMs =
    planning?.doneMs !== undefined && first?.ackMs !== undefined
      ? duration(first.atMs, Math.min(first.ackMs, planning.doneMs))
      : undefined;
  const submissionOverlapMs =
    submission?.doneMs !== undefined && first?.ackMs !== undefined
      ? duration(Math.max(first.atMs, submission.requestMs), Math.min(first.ackMs, submission.doneMs))
      : undefined;
  const progressDuringInput = preparing?.progressMs?.filter(
    (ms) => ms > (first?.atMs ?? Infinity) && ms < (first?.ackMs ?? -1),
  ).length;
  const times = {
    // The complete response may substantially trail its final argument
    // delta. Never infer a delivery from a step (or a step from a delta).
    ...((pointing || sequence) && protocol === "plan" && call && call.argumentDeltasMs?.[0] === call.deltaMs
      ? {
          requestToFirstDeltaMs: duration(t.requestMs, call.deltaMs),
          firstDeltaToFirstStepMs: duration(call.deltaMs, call.firstStepMs),
          firstToSecondStepMs: duration(call.firstStepMs, call.nextStepMs),
          argumentSpanMs: duration(call.deltaMs, call.argumentDeltasMs.at(-1)),
          lastDeltaToDoneMs: duration(call.argumentDeltasMs.at(-1), call.doneMs),
          requestToDoneMs: duration(t.requestMs, call.doneMs),
        }
      : {}),
    ...(t.operatorMove
      ? {
          operatorLookupMs: duration(t.operatorMove.instructionMs, t.operatorMove.locatedMs),
          operatorLocatedToDispatchMs: duration(t.operatorMove.locatedMs, first?.atMs),
          operatorPositionMs: first?.observedMs,
          operatorMoveToFirstDeltaMs: duration(first?.atMs, call?.deltaMs),
          operatorRecheckAfterStepMs: duration(call?.firstStepMs, t.operatorMove.recheckedMs),
          ...(following
            ? {
                firstReceiptToSecondMoveMs: duration(input?.ackMs, secondMove?.atMs),
                operatorNextCaptureMs: duration(following[0]?.captureMs, following[0]?.capturedMs),
                operatorNextLookupMs: duration(following[0]?.lookupMs, following[0]?.locatedMs),
                operatorLastPositionMs: relevant[prefix - 1]?.observedMs,
                operatorLastMoveToFirstDeltaMs: duration(relevant[prefix - 1]?.atMs, call?.deltaMs),
              }
            : {}),
        }
      : {}),
    ...(localSequence
      ? {
          submissionToTargetMs: click?.observedMs,
          submissionToEndMs: t.elapsedMs,
          targetToResultImageMs: duration(click?.observedMs, t.readback?.imageMs),
          // The verified image may reach the local receiver before the
          // driver returns. Preserve that lead without claiming remote timing.
          resultImageMinusReceiptMs:
            t.readback?.matched && click?.ackMs !== undefined
              ? Number((t.readback.imageMs - click.ackMs).toFixed(3))
              : undefined,
          resultImageToRequestMs: duration(t.readback?.imageMs, t.feedbackMs),
          requestToReadbackMs: duration(t.feedbackMs, t.readback?.answerMs),
          targetToReadbackMs: duration(click?.observedMs, t.readback?.answerMs),
        }
      : {}),
    ...(sequenceSteps && !extended
      ? {
          firstReceiptToSecondMoveMs: duration(input?.ackMs, secondMove?.atMs),
          secondMoveToClickStepMs: duration(secondMove?.atMs, clickStepMs),
          // Remaining dispatch latency after both prerequisites are present.
          // The click still requires the completed call, even if decoded early.
          ...(!t.operatorMove ? { firstStepToDispatchMs: duration(sequenceSteps[0], input?.atMs) } : {}),
          ...(!following && input?.ackMs !== undefined && sequenceSteps[1] !== undefined
            ? { secondMoveReadyToDispatchMs: duration(Math.max(input.ackMs, sequenceSteps[1]), secondMove?.atMs) }
            : {}),
          ...(secondMove?.ackMs !== undefined && call?.doneMs !== undefined
            ? { clickReadyToDispatchMs: duration(Math.max(secondMove.ackMs, call.doneMs), click?.atMs) }
            : {}),
        }
      : {}),
    ...(operator
      ? {
          submissionToTargetMs: click?.observedMs,
          submissionToEndMs: t.elapsedMs,
          driverReceiptToCaptureMs: duration(click?.ackMs, operator.captureMs),
          captureToRequestMs: duration(operator.captureMs, t.feedbackMs),
        }
      : {}),
    ...(pointing
      ? {
          ...(listed
            ? {
                submissionToFirstHoverMs: duration(listed.submittedMs, first?.observedMs),
                firstToLastHoverMs: duration(first?.observedMs, relevant.at(-1)?.observedMs),
                receiptToRequestMs: duration(listed.receiptMs, t.requestMs),
                submissionToEndMs: t.elapsedMs,
              }
            : {}),
          ...(call?.toolStartMs !== undefined
            ? {
                instructionToToolStartMs: call.toolStartMs,
                toolStartToFirstHoverMs: duration(call.toolStartMs, first?.observedMs),
                submissionToFirstHoverMs: duration(call.submittedMs, first?.observedMs),
              }
            : {}),
          ...(t.pointView
            ? {
                initialFrameMs: t.pointView.initialMs,
                frameToRecheckMs: duration(t.pointView.initialMs, t.pointView.recheck?.startMs),
                recheckMs: duration(t.pointView.recheck?.startMs, t.pointView.recheck?.endMs),
                openingViewToRequestMs: duration(
                  t.pointView.recheck?.endMs ?? t.pointView.initialMs,
                  t.pointView.firstRequestMs,
                ),
                openingViewToLastHoverMs: duration(
                  t.pointView.recheck?.endMs ?? t.pointView.initialMs,
                  relevant.at(-1)?.observedMs,
                ),
                firstToLastHoverMs: duration(first?.observedMs, relevant.at(-1)?.observedMs),
              }
            : {}),
          firstHoverMs: first?.observedMs,
          lastHoverMs: relevant.at(-1)?.observedMs,
          firstStepToDispatchMs:
            grid || t.pointView?.plannerPoint ? undefined : duration(call?.firstStepMs, first?.atMs),
          ...(grid
            ? {
                plannerGridReadyMs: grid.readyMs,
                plannerToSubmissionMs: duration(grid.readyMs, call?.submittedMs),
                dispatchLeadOverLocatorMs:
                  first && call?.firstStepMs !== undefined && first.atMs < call.firstStepMs
                    ? duration(first.atMs, call.firstStepMs)
                    : undefined,
              }
            : {}),
          ...(t.pointView?.plannerPoint
            ? {
                plannerReadyMs: t.pointView.plannerPoint.readyMs,
                plannerToSubmissionMs: duration(t.pointView.plannerPoint.readyMs, call?.submittedMs),
                dispatchLeadOverLocatorMs:
                  first && call?.firstStepMs !== undefined && first.atMs < call.firstStepMs
                    ? duration(first.atMs, call.firstStepMs)
                    : undefined,
              }
            : {}),
          prefixReceiptToTailMs: duration(first?.ackMs, relevant[1]?.atMs),
        }
      : {}),
    ...(twoClicks
      ? {
          instructionToRequestMs: t.requestMs,
          requestToFirstDeltaMs: duration(t.requestMs, call?.deltaMs),
          firstDeltaToSubmissionMs: duration(call?.deltaMs, call?.submittedMs),
          firstSubmissionToDispatchMs: duration(call?.submittedMs, first?.atMs),
          firstDispatchToTargetMs: duration(first?.atMs, first?.observedMs),
          firstTargetMs: first?.observedMs,
          firstTargetToEnabledMs: duration(first?.observedMs, t.actionableMs),
          enabledToDispatchMs: duration(t.actionableMs, click?.atMs),
          visibleToEndMs: duration(t.visibleMs, t.elapsedMs),
          instructionToEndMs: t.elapsedMs,
          // These are local Pi input events. They never satisfy a remote
          // model feedback target. Retain raw times for frames arriving early.
          ...(first?.piViewMs !== undefined || click?.piViewMs !== undefined
            ? {
                firstReceiptToPiViewMs: duration(first?.ackMs, first?.piViewMs),
                secondReceiptToPiViewMs: duration(click?.ackMs, click?.piViewMs),
              }
            : {}),
          ...(first?.clickCapture || click?.clickCapture
            ? {
                firstPoseToCaptureMs: duration(first?.clickCapture?.poseMs, first?.clickCapture?.startMs),
                secondPoseToCaptureMs: duration(click?.clickCapture?.poseMs, click?.clickCapture?.startMs),
                firstCaptureMs: duration(first?.clickCapture?.startMs, first?.clickCapture?.endMs),
                secondCaptureMs: duration(click?.clickCapture?.startMs, click?.clickCapture?.endMs),
                firstCaptureToPiViewMs: duration(first?.clickCapture?.endMs, first?.piViewMs),
                secondCaptureToPiViewMs: duration(click?.clickCapture?.endMs, click?.piViewMs),
                firstTargetToPiViewMs: duration(first?.observedMs, first?.piViewMs),
                secondTargetToPiViewMs: duration(click?.observedMs, click?.piViewMs),
              }
            : {}),
          ...(planning
            ? {
                planningOverlapMs,
                planningRequestMs: duration(planning.requestMs, planning.doneMs),
                planningFirstProgressMs: duration(planning.requestMs, planning.progressMs?.[0]),
                planningRecheckMs: duration(planning.doneMs, ready),
                planningToReadMs: duration(ready, planning.usedMs),
              }
            : {}),
          ...(submission
            ? {
                submissionOverlapMs,
                submissionRequestMs: duration(submission.requestMs, submission.doneMs),
                submissionToReadMs: duration(ready, submission.usedMs),
              }
            : {}),
          preparationMs: duration(preparing?.requestMs, ready),
          preparationLeadMs: duration(ready, t.actionableMs),
          driverOverlapMs:
            startedDuringInput && (preparing.doneMs !== undefined || preparing.cancelledMs !== undefined)
              ? duration(
                  preparing.requestMs,
                  Math.min(preparing.doneMs ?? preparing.cancelledMs ?? Infinity, first?.ackMs ?? Infinity),
                )
              : undefined,
        }
      : {}),
    frameMs: t.frameMs,
    acceptedMs: t.acceptedMs,
    firstActionMs: first?.atMs,
    clickMs,
    clickDispatchMs: click?.atMs,
    dispatchToTargetMs: duration(click?.atMs, click?.observedMs),
    revealToClickMs: operator || localSequence ? undefined : clickMs, // Original reveal is the trial clock origin.
    actionableToClickMs: operator || localSequence ? undefined : duration(waiting ? t.actionableMs : 0, clickMs),
    // A native driver can still be settling when the target repaints.
    // Keep the signed interval too, so zero wait cannot hide a slow receipt.
    driverReceiptToFeedbackMs: boundary === "pi-request" ? undefined : duration(click?.ackMs, t.feedbackMs),
    ...(boundary === "pi-request" ? { driverReceiptToRequestMs: duration(click?.ackMs, t.feedbackMs) } : {}),
    feedbackRelativeToReceiptMs:
      click?.ackMs !== undefined && t.feedbackMs !== undefined
        ? Number((t.feedbackMs - click.ackMs).toFixed(3))
        : undefined,
    targetToFeedbackMs: duration(click?.observedMs, t.feedbackMs),
    frameToClickMs: duration(t.frameMs, clickMs),
    frameToVisibleMs: stop ? undefined : duration(t.frameMs, t.visibleMs),
    receiptMs: stop ? undefined : (listed?.receiptMs ?? operator?.receiptMs ?? lastCall?.receiptMs),
    visibleMs: t.visibleMs,
    feedbackMs: t.feedbackMs,
    cancelLatencyMs: duration(t.interruptMs, t.cancelledMs),
    correctionToVisibleMs: correction ? duration(t.interruptMs, t.visibleMs) : undefined,
    leadMs: t.operatorMove ? undefined : duration(input?.atMs, call?.doneMs),
    ...(call?.waitStartMs !== undefined
      ? {
          firstStepToWaitMs: duration(call.firstStepMs, call.waitStartMs),
          waitLeadMs: duration(call.waitStartMs, call.nextStepMs),
          toolStartToSubmissionMs: duration(call.toolStartMs, call.submittedMs),
          submitToDispatchMs: duration(call.submittedMs, click?.atMs),
        }
      : {}),
    ...(draft
      ? { lookaheadMs: duration(draft.requestMs, draft.doneMs), lookaheadLeadMs: duration(draft.doneMs, click?.ackMs) }
      : {}),
    overlapMs,
  };
  const expectedOutcome = t.scenario === "wrong-click" ? "wrong" : t.scenario === "timeout" ? "timeout" : "success";
  const wrongClicks = t.actions.filter((a) => a.kind === "click" && a.verdict === "wrong").length;
  const passed =
    outcome === expectedOutcome &&
    (!isControl(t.scenario) ||
      (receipts &&
        complete &&
        correlated &&
        !duplicates &&
        !extraInstructions &&
        t.visibleMs === undefined &&
        (t.scenario !== "wrong-click" || wrongClicks === 1)));
  return {
    id: t.id,
    scenario: t.scenario,
    outcome,
    passed,
    wrong,
    wrongClicks,
    duplicates,
    extraInstructions,
    actions: t.actions.length,
    calls: t.calls.length,
    modelRequests: t.modelRequests,
    ...(call?.stream ? { stream: call.stream } : {}),
    nextStepDuringInput,
    ...(localSequence ? { readbackMatched: t.readback?.matched === true } : {}),
    ...(t.operatorMove ? { operatorMove: true } : {}),
    ...(following ? { operatorMoveCount: prefix } : {}),
    ...(modelMoves ? { modelMoves } : {}),
    ...(transitions ? { transitions } : {}),
    ...(sequenceSteps && !extended
      ? {
          secondMoveBeforeCompletion: !following && !!secondMove && secondMove.atMs < (call?.doneMs ?? -1),
          clickStepDuringSecondMove:
            !following &&
            !!secondMove &&
            clickStepMs !== undefined &&
            clickStepMs > secondMove.atMs &&
            clickStepMs < (secondMove.ackMs ?? -1),
        }
      : {}),
    ...(pointProgress ? { pointProgress } : {}),
    ...(pointTiming ? { pointTiming } : {}),
    ...(t.pointView?.moveFrames ? { moveFrames: t.pointView.moveFrames } : {}),
    ...(listed && outcome === "success"
      ? {
          operatorTiming: listed.samples.map((s, i) => ({
            lookupMs: duration(s.lookupMs, s.locatedMs),
            captureMs: duration(s.captureMs, s.capturedMs),
            dispatchToHoverMs: duration(relevant[i]?.atMs, relevant[i]?.observedMs),
            receiptToDispatchMs: duration(relevant[i - 1]?.ackMs, relevant[i]?.atMs),
            hoverIntervalMs: duration(relevant[i - 1]?.observedMs, relevant[i]?.observedMs),
          })),
        }
      : {}),
    ...(grid ? { plannerGridLeads: grid.batches.filter((batch) => batch.lead).length } : {}),
    ...(readyPoints && call?.toolStartMs !== undefined
      ? { pointsBeforeToolStart: readyPoints.filter((at) => at < (call.toolStartMs ?? -1)).length }
      : {}),
    ...(draft ? { concurrentSuggestion: concurrent } : {}),
    ...(twoClicks
      ? {
          startedDuringInput,
          ...(call?.approvedPairBytes !== undefined ? { approvedPairBytes: call.approvedPairBytes } : {}),
          ...(planning
            ? {
                planningRequest: true,
                planningReturnedBeforeInput: !!first && (planning.doneMs ?? Infinity) < first.atMs,
                planningReturnedBeforeReceipt: (planning.doneMs ?? Infinity) < (first?.ackMs ?? -1),
                planningOverlappedInput: (planningOverlapMs ?? 0) > 0,
                planningReadyBeforeReceipt: (ready ?? Infinity) < (first?.ackMs ?? -1),
                planningReadyBeforeEnabled: (ready ?? Infinity) < (t.actionableMs ?? -1),
                planningUsed: planning.usedMs !== undefined,
              }
            : {}),
          ...(during
            ? {
                inputRequest: true,
                inputOverlapped: startedDuringInput && during.doneMs !== undefined && during.doneMs > during.requestMs,
                inputReturnedBeforeReceipt: startedDuringInput && (during.doneMs ?? Infinity) < (first?.ackMs ?? -1),
                inputUsed: during.usedMs !== undefined,
              }
            : {}),
          ...(submission
            ? {
                submissionRequest: true,
                submissionBeforeDriver: submission.requestMs < (first?.atMs ?? -1),
                submissionOverlappedInput: (submissionOverlapMs ?? 0) > 0,
                submissionReturnedBeforeReceipt: (submission.doneMs ?? Infinity) < (first?.ackMs ?? -1),
                submissionReadyBeforeReceipt: (ready ?? Infinity) < (first?.ackMs ?? -1),
                submissionReadyBeforeEnabled: (ready ?? Infinity) < (t.actionableMs ?? -1),
                submissionUsed: submission.usedMs !== undefined,
              }
            : {}),
          ...(progressDuringInput === undefined ? {} : { progressDuringInput }),
          readyBeforeReceipt: startedDuringInput && (ready ?? Infinity) < (first?.ackMs ?? -1),
          readyBeforeEnabled: startedDuringInput && (ready ?? Infinity) < (t.actionableMs ?? -1),
        }
      : {}),
    ...(call?.waitStartMs !== undefined
      ? {
          waitBeforeNextStep: call.nextStepMs !== undefined && call.waitStartMs < call.nextStepMs,
          deltasWhileWaiting: call.argumentDeltasMs?.filter(
            (at) => at > (call.waitStartMs ?? Infinity) && at < (call.nextStepMs ?? -1),
          ).length,
        }
      : {}),
    ...(operator ? { firstRequestWithResult: t.requestMs !== undefined && t.feedbackMs === t.requestMs } : {}),
    verifiedAfterSend:
      outcome === "success" &&
      (operator?.status === "sent" ||
        !!listed?.samples.some((s) => s.status === "sent") ||
        calls.some((c) => c.statuses?.includes("sent"))),
    deltasDuringInput,
    preplanned,
    times,
  };
}

export function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { samples: sorted.length, p50: rank(0.5), p95: rank(0.95), p99: rank(0.99), max: rank(1) };
}

// A functional check can succeed without observing the return frame. Only
// score a latency target if every expected trial has a verified observation.
export function latencyTarget(
  observed: ReturnType<typeof stats> | undefined,
  trials: number,
  limitsMs: { p50: number; p95?: number } | { max: number },
) {
  const complete = trials > 0 && observed?.samples === trials;
  const within =
    complete &&
    ("max" in limitsMs
      ? observed.max !== null && observed.max <= limitsMs.max
      : observed.p50 !== null &&
        observed.p50 <= limitsMs.p50 &&
        (limitsMs.p95 === undefined || (observed.p95 !== null && observed.p95 <= limitsMs.p95)));
  return { limitsMs, status: !complete ? "incomplete" : within ? "met" : "missed" };
}

export function summarize(series: TraceSeries) {
  const results = series.trials.map((t) => assess(t, series.protocol, series.environment.boundary));
  const groups = importedScenarios.flatMap((scenario) => {
    const rows = results.filter((r) => r.scenario === scenario);
    const sample = rows[0];
    if (!sample) return [];
    const successes = rows.filter((r) => r.outcome === "success");
    const metrics = [...new Set(rows.flatMap((row) => Object.keys(row.times)))] as (keyof typeof sample.times)[];
    const latencyMs = Object.fromEntries(metrics.map((m) => [m, stats(successes.flatMap((r) => r.times[m] ?? []))]));
    const modelMoves = successes.flatMap((r) => r.modelMoves ?? []);
    const points = successes.flatMap((r) => r.pointTiming ?? []);
    // Separate the first move from inter-move captures. It can use the
    // initial observation and has no preceding motion receipt.
    const followFrames = successes.flatMap((r) => r.moveFrames?.slice(1) ?? []);
    const operatorPoints = successes.flatMap((r) => r.operatorTiming ?? []);
    const transitions = successes.flatMap((r) => r.transitions ?? []);
    const streams = successes.flatMap((r) => r.stream ?? []);
    const actions = rows.reduce((sum, r) => sum + r.actions, 0);
    const wrongActions = rows.reduce((sum, r) => sum + r.wrong, 0);
    return [
      {
        scenario,
        control: isControl(scenario),
        latencyTargets: {
          ...(scenario !== "point" && scenario !== "operator-point" && !isControl(scenario) && !stopping(scenario)
            ? {
                actionableToClickMs: latencyTarget(latencyMs.actionableToClickMs, rows.length, { p50: 500 }),
                driverReceiptToFeedbackMs: latencyTarget(latencyMs.driverReceiptToFeedbackMs, rows.length, {
                  p50: 50,
                  p95: 100,
                }),
              }
            : {}),
          ...(interrupted(scenario)
            ? {
                cancelLatencyMs: latencyTarget(latencyMs.cancelLatencyMs, rows.length, { max: 100 }),
              }
            : {}),
        },
        trials: rows.length,
        successes: successes.length,
        successRate: successes.length / rows.length,
        timeouts: rows.filter((r) => r.outcome === "timeout").length,
        errors: rows.filter((r) => r.outcome === "error").length,
        actions,
        calls: rows.reduce((sum, r) => sum + r.calls, 0),
        modelRequests: rows.every((r) => r.modelRequests !== undefined)
          ? rows.reduce((sum, r) => sum + (r.modelRequests ?? 0), 0)
          : null,
        wrongActions,
        wrongActionRate: actions ? wrongActions / actions : null,
        wrongClicks: rows.reduce((sum, r) => sum + r.wrongClicks, 0),
        duplicateActions: rows.reduce((sum, r) => sum + r.duplicates, 0),
        ...(streams.length
          ? {
              streams: [...new Set(streams.map((s) => s.encoding))].map((encoding) => ({
                encoding,
                bytes: stats(streams.filter((s) => s.encoding === encoding).map((s) => s.bytes)),
              })),
            }
          : {}),
        ...(transitions.length
          ? {
              transitions: {
                count: transitions.length,
                readyByReceipt: transitions.filter((t) => t.readyByReceipt).length,
                ...(transitions.some((t) => t.locatorReadyByReceipt !== undefined)
                  ? {
                      gridTransitions: transitions.filter((t) => t.locatorReadyByReceipt !== undefined).length,
                      gridLocatorReadyByReceipt: transitions.filter((t) => t.locatorReadyByReceipt).length,
                    }
                  : {}),
                stepWaitMs: stats(transitions.map((t) => t.stepWaitMs)),
                confirmationWaitMs: stats(transitions.map((t) => t.confirmationWaitMs)),
                readyToDispatchMs: stats(transitions.map((t) => t.readyToDispatchMs)),
                receiptToDispatchMs: stats(transitions.map((t) => t.receiptToDispatchMs)),
              },
            }
          : {}),
        extraInstructions: rows.reduce((sum, r) => sum + r.extraInstructions, 0),
        ...(scenario === "operator-click"
          ? { firstRequestWithResult: successes.filter((r) => r.firstRequestWithResult).length }
          : {}),
        verifiedAfterSend: successes.filter((r) => r.verifiedAfterSend).length,
        ...(rows.some((r) => r.concurrentSuggestion !== undefined)
          ? { concurrentSuggestions: successes.filter((r) => r.concurrentSuggestion).length }
          : {}),
        ...(scenario === "click-wait-click"
          ? {
              startedDuringInput: successes.filter((r) => r.startedDuringInput).length,
              ...(rows.some((r) => r.approvedPairBytes !== undefined)
                ? { approvedPairBytes: stats(rows.flatMap((r) => r.approvedPairBytes ?? [])) }
                : {}),
              ...(rows.some((r) => r.planningRequest)
                ? {
                    planningRequests: rows.filter((r) => r.planningRequest).length,
                    planningReturnedBeforeInput: successes.filter((r) => r.planningReturnedBeforeInput).length,
                    planningReturnedBeforeReceipt: successes.filter((r) => r.planningReturnedBeforeReceipt).length,
                    planningOverlappedInput: successes.filter((r) => r.planningOverlappedInput).length,
                    planningReadyBeforeReceipt: successes.filter((r) => r.planningReadyBeforeReceipt).length,
                    planningReadyBeforeEnabled: successes.filter((r) => r.planningReadyBeforeEnabled).length,
                    planningUsed: successes.filter((r) => r.planningUsed).length,
                  }
                : {}),
              ...(rows.some((r) => r.inputRequest)
                ? {
                    inputRequests: rows.filter((r) => r.inputRequest).length,
                    inputOverlapped: successes.filter((r) => r.inputOverlapped).length,
                    inputReturnedBeforeReceipt: successes.filter((r) => r.inputReturnedBeforeReceipt).length,
                    inputUsed: successes.filter((r) => r.inputUsed).length,
                  }
                : {}),
              ...(rows.some((r) => r.submissionRequest)
                ? {
                    submissionRequests: rows.filter((r) => r.submissionRequest).length,
                    submissionBeforeDriver: successes.filter((r) => r.submissionBeforeDriver).length,
                    submissionOverlappedInput: successes.filter((r) => r.submissionOverlappedInput).length,
                    submissionReturnedBeforeReceipt: successes.filter((r) => r.submissionReturnedBeforeReceipt).length,
                    submissionReadyBeforeReceipt: successes.filter((r) => r.submissionReadyBeforeReceipt).length,
                    submissionReadyBeforeEnabled: successes.filter((r) => r.submissionReadyBeforeEnabled).length,
                    submissionUsed: successes.filter((r) => r.submissionUsed).length,
                  }
                : {}),
              ...(rows.some((r) => r.submissionRequest || r.progressDuringInput !== undefined)
                ? {
                    withProgressTimestamps: successes.filter((r) => r.progressDuringInput !== undefined).length,
                    receivedProgressDuringInput: successes.filter((r) => (r.progressDuringInput ?? 0) > 0).length,
                  }
                : {}),
              readyBeforeReceipt: successes.filter((r) => r.readyBeforeReceipt).length,
              readyBeforeEnabled: successes.filter((r) => r.readyBeforeEnabled).length,
            }
          : {}),
        ...(operatorPoints.length
          ? {
              operatorTiming: {
                lookupMs: stats(operatorPoints.map((s) => s.lookupMs)),
                captureMs: stats(operatorPoints.map((s) => s.captureMs)),
                dispatchToHoverMs: stats(operatorPoints.flatMap((s) => s.dispatchToHoverMs ?? [])),
                receiptToDispatchMs: stats(operatorPoints.flatMap((s) => s.receiptToDispatchMs ?? [])),
                hoverIntervalMs: stats(operatorPoints.flatMap((s) => s.hoverIntervalMs ?? [])),
              },
            }
          : {}),
        ...(points.length
          ? {
              pointTiming: {
                ...(followFrames.length
                  ? {
                      followFrames: {
                        count: followFrames.length,
                        encodingReported: followFrames.filter((f) => f.reusedJpeg !== undefined).length,
                        jpegHits: followFrames.filter((f) => f.reusedJpeg).length,
                        captureMs: stats(followFrames.map((f) => f.endMs - f.startMs)),
                        acquireMs: stats(followFrames.map((f) => f.acquireUs / 1000)),
                        encodeMs: stats(followFrames.map((f) => f.encodeUs / 1000)),
                      },
                    }
                  : {}),
                dispatchToHoverMs: stats(points.flatMap((p) => p.dispatchToHoverMs ?? [])),
                hoverToReceiptMs: stats(points.flatMap((p) => p.hoverToReceiptMs ?? [])),
                hoverIntervalMs: stats(points.flatMap((p) => p.hoverIntervalMs ?? [])),
                byDispatch: points.filter((p) => p.arrival === "byDispatch").length,
                duringInput: points.filter((p) => p.arrival === "duringInput").length,
                atOrAfterReceipt: points.filter((p) => p.arrival === "atOrAfterReceipt").length,
                finalOnly: points.filter((p) => p.arrival === "finalOnly").length,
                consecutiveOverlaps: successes.filter((r) =>
                  r.pointTiming?.some(
                    (p, i, moves) => p.arrival === "duringInput" && moves[i + 1]?.arrival === "duringInput",
                  ),
                ).length,
              },
            }
          : {}),
        ...(rows.some((r) => r.pointProgress)
          ? {
              withToolStartTimestamps: successes.filter((r) => r.pointsBeforeToolStart !== undefined).length,
              dispatchedBeforeLocator: successes.filter((r) => r.times.dispatchLeadOverLocatorMs !== undefined).length,
              ...(rows.some((r) => r.plannerGridLeads !== undefined)
                ? {
                    plannedGrids: successes.filter((r) => r.plannerGridLeads !== undefined).length,
                    plannerGridLeads: successes.reduce((sum, r) => sum + (r.plannerGridLeads ?? 0), 0),
                    gridVerificationsDuringInput: points.filter((p) => p.locatorArrival === "duringInput").length,
                    movesWithLaterVerifications: successes
                      .flatMap((r) => r.pointProgress ?? [])
                      .filter((p) => (p.laterVerifications ?? 0) > 0).length,
                  }
                : {}),
              readyBeforeToolStart: successes.filter((r) => (r.pointsBeforeToolStart ?? 0) > 0).length,
              withStepTimestamps: successes.filter((r) => r.pointProgress).length,
              startedMultipleMovesBeforeCompletion: successes.filter((r) =>
                r.pointProgress?.some((p) => p.input > 1 && p.beforeCompletion),
              ).length,
              withLaterPointDuringMovement: successes.filter((r) => r.pointProgress?.some((p) => p.laterPoints > 0))
                .length,
              movesBeforeCompletion: successes.flatMap((r) => r.pointProgress ?? []).filter((p) => p.beforeCompletion)
                .length,
              movesWithDeltas: successes.flatMap((r) => r.pointProgress ?? []).filter((p) => p.deltas > 0).length,
              movesWithLaterPoints: successes.flatMap((r) => r.pointProgress ?? []).filter((p) => p.laterPoints > 0)
                .length,
            }
          : {}),
        ...((scenario === "move-move-move-click" || scenario === "move-move-click") && series.protocol === "plan"
          ? {
              stepArrivals: {
                byDispatch: modelMoves.filter((m) => m.arrival === "byDispatch").length,
                duringInput: modelMoves.filter((m) => m.arrival === "duringInput").length,
                atOrAfterReceipt: modelMoves.filter((m) => m.arrival === "atOrAfterReceipt").length,
              },
              bothMovesWithDeltas: successes.filter(
                (r) => r.modelMoves?.length === 2 && r.modelMoves.every((m) => m.deltas > 0),
              ).length,
            }
          : {}),
        ...(scenario === "move-move-move-click" && series.protocol === "plan"
          ? {
              consecutiveOverlaps: successes.filter(
                (r) => r.modelMoves?.length === 2 && r.modelMoves.every((m) => m.nextStepDuringInput),
              ).length,
            }
          : {}),
        ...((scenario === "move-move-click" || scenario === "move-move-move-click") &&
        series.environment.boundary === "pi-request"
          ? {
              verifiedReadbacks: successes.filter((r) => r.readbackMatched).length,
              resultImagesBeforeReceipt: successes.filter((r) => (r.times.resultImageMinusReceiptMs ?? 0) < 0).length,
            }
          : {}),
        ...(rows.some((r) => r.operatorMoveCount)
          ? { multipleOperatorMoves: successes.filter((r) => r.operatorMoveCount).length }
          : {}),
        ...(rows.some((r) => r.operatorMove) ? { operatorMoves: successes.filter((r) => r.operatorMove).length } : {}),
        ...(scenario === "move-move-click" && series.protocol === "plan"
          ? {
              secondMoveBeforeCompletion: successes.filter((r) => r.secondMoveBeforeCompletion).length,
              clickStepDuringSecondMove: successes.filter((r) => r.clickStepDuringSecondMove).length,
              consecutiveOverlaps: successes.filter((r) => r.nextStepDuringInput && r.clickStepDuringSecondMove).length,
            }
          : {}),
        overlapped: successes.filter((r) => r.nextStepDuringInput).length,
        withDeltaTimestamps: successes.filter((r) => r.deltasDuringInput !== undefined).length,
        receivedDeltasDuringInput: successes.filter((r) => (r.deltasDuringInput ?? 0) > 0).length,
        preplanned: successes.filter((r) => r.preplanned).length,
        ...(rows.some((r) => r.waitBeforeNextStep !== undefined)
          ? {
              waitBeforeNextStep: successes.filter((r) => r.waitBeforeNextStep).length,
              receivedDeltasWhileWaiting: successes.filter((r) => (r.deltasWhileWaiting ?? 0) > 0).length,
            }
          : {}),
        latencyMs,
      },
    ];
  });
  const missingScenarios = scenarios.filter((s) => !groups.some((g) => g.scenario === s));
  return { results, groups, missingScenarios };
}

// Compare only paired trials started together with the same loopback settings.
// A missing group on either side must not silently disappear.
export function compareSuccessRates(
  single: ReturnType<typeof summarize>["groups"],
  plan: ReturnType<typeof summarize>["groups"],
  scope: readonly Scenario[] = scenarios,
) {
  return scope
    .filter((scenario) => !isControl(scenario))
    .map((scenario) => {
      const baseline = single.find((g) => g.scenario === scenario);
      const candidate = plan.find((g) => g.scenario === scenario);
      let status = "incomplete";
      if (baseline && candidate && baseline.trials === candidate.trials)
        status = candidate.successRate >= baseline.successRate ? "met" : "missed";
      return { scenario, single: baseline?.successRate ?? null, plan: candidate?.successRate ?? null, status };
    });
}

type NativeRun = ReturnType<typeof summarize> & { trace: TraceSeries };

// Match only when explicitly requested. Keep failures in both denominators.
// Latency deltas use the intersection of independently successful pairs.
export function compareNativePairs(runs: NativeRun[]) {
  const single = runs.find((r) => r.trace.protocol === "single");
  const plan = runs.find((r) => r.trace.protocol === "plan");
  assert(runs.length === 2 && single && plan, "Pair one single series with one plan series");
  const { environment, pairing } = single.trace;
  assert(
    environment.provider === "real" &&
      environment.driver === "native" &&
      isDeepStrictEqual(environment, plan.trace.environment),
    "Native environments must match",
  );
  assert(pairing && isDeepStrictEqual(pairing, plan.trace.pairing), "Missing or mismatched native fixture");
  const scenario = single.trace.trials[0]?.scenario;
  assert(
    scenario === "move-click" ||
      scenario === "wait-click" ||
      scenario === "click-wait-click" ||
      scenario === "move-move-click" ||
      scenario === "move-move-move-click",
    "Expected a comparable native scenario",
  );
  const candidates = new Map(plan.trace.trials.map((trial, i) => [trial.id, { trial, row: plan.results[i] }]));
  assert(candidates.size === single.trace.trials.length, "Unpaired native trials");
  const paired = single.trace.trials.map((trial, i) => {
    const match = candidates.get(trial.id);
    assert(
      match &&
        trial.scenario === scenario &&
        match.trial.scenario === scenario &&
        trial.timeoutMs === match.trial.timeoutMs,
      "Mismatched native trials",
    );
    const baseline = single.results[i];
    assert(baseline?.id === trial.id && match.row?.id === trial.id, "Unmatched native results");
    return { single: baseline, plan: match.row, elapsedMs: match.trial.elapsedMs - trial.elapsedMs };
  });
  const completed = paired.filter((p) => p.single.passed && p.plan.passed);
  const differences = (get: (pair: (typeof paired)[number]) => number | undefined) =>
    stats(
      completed.flatMap((pair) => {
        const value = get(pair);
        return value === undefined ? [] : [Number(value.toFixed(3))];
      }),
    );
  const elapsed = (
    key:
      | "firstActionMs"
      | "actionableToClickMs"
      | "clickMs"
      | "driverReceiptToFeedbackMs"
      | "driverReceiptToRequestMs"
      | "resultImageMinusReceiptMs",
  ) =>
    differences((pair) => {
      const before = pair.single.times[key],
        after = pair.plan.times[key];
      return before === undefined || after === undefined ? undefined : after - before;
    });
  const baseline = paired.filter((p) => p.single.passed).length / paired.length;
  const candidate = paired.filter((p) => p.plan.passed).length / paired.length;
  return {
    scenario,
    start: pairing.start,
    trials: paired.length,
    bothPassed: completed.length,
    singleOnly: paired.filter((p) => p.single.passed && !p.plan.passed).length,
    planOnly: paired.filter((p) => !p.single.passed && p.plan.passed).length,
    bothFailed: paired.filter((p) => !p.single.passed && !p.plan.passed).length,
    successRate: {
      single: baseline,
      plan: candidate,
      status: baseline === 0 ? "incomplete" : candidate >= baseline ? "met" : "missed",
    },
    planMinusSingleMs: {
      firstAction: elapsed("firstActionMs"),
      click: elapsed("clickMs"),
      actionableToClick: elapsed("actionableToClickMs"),
      ...(environment.boundary === "pi-request"
        ? {
            driverReceiptToRequest: elapsed("driverReceiptToRequestMs"),
            ...(scenario === "move-move-click" || scenario === "move-move-move-click"
              ? { resultImageMinusReceipt: elapsed("resultImageMinusReceiptMs") }
              : {}),
          }
        : { driverReceiptToFeedback: elapsed("driverReceiptToFeedbackMs") }),
      task: differences((p) => p.elapsedMs),
    },
  };
}
