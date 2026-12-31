/**
 * One measured Standard utterance per trial, from PCM onset to observation
 * after the final. No recording, transcript, target name or image is needed.
 * Coordinates are milliseconds relative to the start of that utterance.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { latencyTarget, stats } from "./bench-computer-live-trace.ts";

const { z } = createRequire(new URL("../apps/host/package.json", import.meta.url))("zod");
const ms = z.number().finite().min(0).max(600_000);
const direction = z.enum(["down", "up"]);
const name = z.string().regex(/^[a-zA-Z0-9_./-]{1,100}$/);

const schema = z.strictObject({
  schemaVersion: z.literal(1),
  environment: z.strictObject({
    audio: z.enum(["synthetic-pcm", "microphone"]),
    recognizer: name,
    adapter: name,
    model: name,
    driver: z.enum(["native", "simulated"]),
    platform: name,
    revision: z.string().regex(/^[a-f0-9]{7,64}$/),
    dirty: z.boolean(),
  }),
  trials: z
    .array(
      z.strictObject({
        id: z.number().int().positive(),
        elapsedMs: ms.positive(),
        lastSampleMs: ms.positive(),
        lastVoicedMs: ms.positive().optional(),
        finalMs: ms.optional(),
        completed: z.boolean(),
        instructions: z.number().int().min(0).max(256),
        // Host calls, including discarded previews. A prepared final can
        // overlap an interim, so only the start times must be ordered.
        decodes: z
          .array(
            z.strictObject({
              phase: z.enum(["preview", "final", "unknown"]),
              startMs: ms,
              endMs: ms,
              pcmMs: ms.positive().optional(),
              failed: z.boolean(),
            }),
          )
          .max(1024)
          .optional(),
        // From a delayed interim until the first current interim or final.
        catchUpWindows: z
          .array(z.strictObject({ fromMs: ms, untilMs: ms.optional() }))
          .max(256)
          .optional(),
        readback: z
          .array(z.strictObject({ atMs: ms, matched: z.boolean() }))
          .max(256)
          .optional(),
        // One intent or a reversal. Use the first actionable partial for each.
        initial: direction,
        partialMs: ms.optional(),
        correction: z
          .strictObject({
            detectedMs: ms.optional(),
            interruptedMs: ms.optional(),
            partialMs: ms.optional(),
          })
          .optional(),
        inputs: z
          .array(
            z.strictObject({
              commandMs: ms.optional(),
              dispatchMs: ms,
              receiptMs: ms.optional(),
              observedMs: ms.optional(),
              motion: z.enum(["down", "up", "other"]).optional(),
              visibleByMs: ms.optional(),
            }),
          )
          .max(256),
      }),
    )
    .min(1)
    .max(1000),
});

interface AudioAnswer {
  atMs: number;
  matched: boolean;
}

interface AudioTrial {
  id: number;
  elapsedMs: number;
  lastSampleMs: number;
  lastVoicedMs?: number;
  finalMs?: number;
  completed: boolean;
  instructions: number;
  decodes?: {
    phase: "preview" | "final" | "unknown";
    startMs: number;
    endMs: number;
    pcmMs?: number;
    failed: boolean;
  }[];
  catchUpWindows?: { fromMs: number; untilMs?: number }[];
  /** All concrete answers for this utterance, including stale answers before a correction. */
  readback?: AudioAnswer[];
  initial: "down" | "up";
  partialMs?: number;
  correction?: { detectedMs?: number; interruptedMs?: number; partialMs?: number };
  inputs: {
    commandMs?: number;
    dispatchMs: number;
    receiptMs?: number;
    observedMs?: number;
    motion?: "down" | "up" | "other";
    visibleByMs?: number;
  }[];
}

function delta(start?: number, end?: number) {
  return start === undefined || end === undefined ? undefined : Number((end - start).toFixed(3));
}

function measure(t: AudioTrial) {
  const ordered = (...times: (number | undefined)[]) => {
    let previous = 0;
    for (const time of times) {
      if (time === undefined) continue;
      assert(time >= previous && time <= t.elapsedMs, "Inconsistent audio timing");
      previous = time;
    }
  };
  const c = t.correction;
  ordered(t.lastVoicedMs, t.lastSampleMs);
  if (t.decodes) {
    ordered(...t.decodes.map((d) => d.startMs));
    for (const d of t.decodes) ordered(d.startMs, d.endMs);
  }
  ordered(t.partialMs, c?.detectedMs, c?.partialMs, t.finalMs);
  ordered(c?.detectedMs, c?.interruptedMs);
  assert(c?.interruptedMs === undefined || c.detectedMs !== undefined, "Missing correction onset");
  const windows = t.catchUpWindows ?? [];
  ordered(...windows.flatMap((w) => [w.fromMs, w.untilMs ?? t.elapsedMs]));
  for (const window of windows) {
    if (t.finalMs !== undefined) {
      assert(window.untilMs !== undefined, "Final must close a delayed interim");
      ordered(window.untilMs, t.finalMs);
    }
  }
  // A command already sent before a delayed interim can be in flight.
  // Compare request starts, never substitute the later driver dispatch.
  const commandsWhileCatchingUp = t.inputs.filter(
    ({ commandMs }) =>
      commandMs !== undefined &&
      windows.some((w) => commandMs >= w.fromMs && (w.untilMs === undefined || commandMs < w.untilMs)),
  ).length;
  const missingCommandTimes = windows.length ? t.inputs.filter((i) => i.commandMs === undefined).length : 0;
  ordered(...t.inputs.map((i) => i.commandMs));
  ordered(...t.inputs.map((i) => i.dispatchMs));
  ordered(...t.inputs.map((i) => i.observedMs));
  for (const i of t.inputs) {
    ordered(i.commandMs, i.dispatchMs, i.receiptMs);
    ordered(i.dispatchMs, i.observedMs, i.visibleByMs);
    assert((i.observedMs === undefined) === (i.motion === undefined));
    assert(i.visibleByMs === undefined || i.observedMs !== undefined);
  }
  const expected = c ? [t.initial, t.initial === "down" ? "up" : "down"] : [t.initial];
  const samples = expected.map((motion, index) => {
    // Do not attribute a lone correction to the initial direction or use
    // a replay as evidence of the opposite motion.
    const a = t.inputs.find((input) => input.motion === motion);
    const partial = index ? c?.partialMs : t.partialMs;
    return {
      motion,
      // Keep the command boundary optional for existing imports. A driver
      // acknowledgement may precede or follow the target's actual effect.
      ...(a?.commandMs !== undefined
        ? {
            partialToCommandMs: delta(partial, a.commandMs),
            commandToDispatchMs: delta(a.commandMs, a.dispatchMs),
            dispatchToTargetMs: delta(a.dispatchMs, a.observedMs),
            dispatchToReceiptMs: delta(a.dispatchMs, a.receiptMs),
          }
        : {}),
      partialToDispatchMs: delta(partial, a?.dispatchMs),
      partialToTargetMs: delta(partial, a?.observedMs),
      sampleToTargetMs: delta(t.lastSampleMs, a?.observedMs),
      voicedToTargetMs: delta(t.lastVoicedMs, a?.observedMs),
      targetToVisibleByMs: delta(a?.observedMs, a?.visibleByMs),
    };
  });
  const duplicates = t.inputs.length > expected.length || t.instructions > expected.length;
  const wrong = t.inputs.some((i, j) => i.motion !== undefined && i.motion !== expected[j]);
  const detected = c?.detectedMs;
  const stale = detected !== undefined && t.inputs.some((i) => i.motion === t.initial && i.dispatchMs >= detected);
  const verified =
    commandsWhileCatchingUp === 0 &&
    missingCommandTimes === 0 &&
    t.completed &&
    t.finalMs !== undefined &&
    t.inputs.length === expected.length &&
    t.instructions === expected.length &&
    !wrong &&
    !stale &&
    (!c || c.detectedMs !== undefined) &&
    t.inputs.every(
      (i, j) =>
        i.receiptMs !== undefined &&
        i.observedMs !== undefined &&
        i.visibleByMs !== undefined &&
        (samples[j]?.partialToDispatchMs ?? -1) >= 0 &&
        (i.commandMs === undefined || (samples[j]?.partialToCommandMs ?? -1) >= 0),
    );
  // Late but correct actions stay in the measured population.
  const cutoff = Math.min(t.lastVoicedMs ?? t.lastSampleMs, t.finalMs ?? 0);
  const early = verified && t.inputs.every((i) => i.observedMs !== undefined && i.observedMs < cutoff);
  const interruptionMs = delta(c?.detectedMs, c?.interruptedMs);
  const answers = t.readback;
  ordered(...(answers ?? []).map((a) => a.atMs));
  // A late recognition can skip the first action and still produce a
  // verifiable result. Keep its readback separate from the early action gate.
  const target = t.inputs.at(-1);
  const observed = target?.observedMs;
  const matched = (answer?: AudioAnswer) =>
    answer !== undefined &&
    t.completed &&
    target !== undefined &&
    target.motion === expected.at(-1) &&
    target.receiptMs !== undefined &&
    observed !== undefined &&
    answer.atMs > observed &&
    answer.matched;
  const firstMatchMs = answers?.find(matched)?.atMs;
  return {
    id: t.id,
    verified,
    early,
    duplicates,
    wrong,
    stale,
    interruptionMs,
    correctionToTargetMs: delta(
      c?.detectedMs,
      c ? t.inputs.find((i) => i.motion === expected[1])?.observedMs : undefined,
    ),
    ...(t.catchUpWindows ? { catchUp: { windows: windows.length, commandsWhileCatchingUp, missingCommandTimes } } : {}),
    ...(answers
      ? {
          readback: {
            answers: answers.length,
            firstMatched: matched(answers[0]),
            lastMatched: matched(answers.at(-1)),
            allMatched: answers.length > 0 && answers.every(matched),
            firstMatchMs,
            targetToFirstMatchMs: delta(observed, firstMatchMs),
          },
        }
      : {}),
    finalAfterSampleMs: delta(t.lastSampleMs, t.finalMs),
    samples,
  };
}

export function summarizeAudio(data: unknown) {
  const trace = schema.parse(data) as {
    schemaVersion: 1;
    environment: Record<string, string | boolean>;
    trials: AudioTrial[];
  };
  assert(new Set(trace.trials.map((t) => t.id)).size === trace.trials.length, "Duplicate audio trial");
  const results = trace.trials.map(measure);
  const verified = results.filter((r) => r.verified);
  const readbacks = results.flatMap((r) => r.readback ?? []);
  const samples = verified.flatMap((r) => r.samples);
  const inputPath = (index: number) => {
    const expected = verified.flatMap((r) => r.samples[index] ?? []);
    const recorded = expected.filter((s) => s.commandToDispatchMs !== undefined);
    return {
      verifiedInputs: expected.length,
      missingCommands: expected.length - recorded.length,
      partialToCommandMs: stats(recorded.flatMap((s) => s.partialToCommandMs ?? [])),
      commandToDispatchMs: stats(recorded.flatMap((s) => s.commandToDispatchMs ?? [])),
      dispatchToTargetMs: stats(recorded.flatMap((s) => s.dispatchToTargetMs ?? [])),
      dispatchToReceiptMs: stats(recorded.flatMap((s) => s.dispatchToReceiptMs ?? [])),
      partialToTargetMs: stats(recorded.flatMap((s) => s.partialToTargetMs ?? [])),
    };
  };
  // Count actual effects across every trial, even when evidence for
  // the full sequence is incomplete. These counts never award a pass.
  const observed = trace.trials.map((t) => {
    const effects = t.inputs.filter((i) => i.observedMs !== undefined);
    const first = effects.find((i) => i.motion === t.initial);
    const correction = t.correction
      ? effects.find((i) => i.motion === (t.initial === "up" ? "down" : "up"))
      : undefined;
    const beforeEnd = (at?: number) => at !== undefined && t.lastVoicedMs !== undefined && at < t.lastVoicedMs;
    return {
      first,
      correction,
      earlyFirst: beforeEnd(first?.observedMs),
      earlyCorrection: beforeEnd(correction?.observedMs),
      correctionOnly: !!correction && effects.length === 1,
      both: !!first && !!correction && effects.indexOf(first) < effects.indexOf(correction),
    };
  });
  const catchUp = results.flatMap((r) => r.catchUp ?? []);
  // Keep slow, failed and late utterances in the recognition timings,
  // including trials where no command was ever issued.
  const instrumented = trace.trials.filter((t) => t.decodes !== undefined);
  const calls = instrumented.flatMap((t) => t.decodes ?? []);
  const recognition = (phase: "preview" | "final" | "unknown") => {
    const selected = calls.filter((d) => d.phase === phase);
    return {
      failed: selected.filter((d) => d.failed).length,
      elapsedMs: stats(selected.flatMap((d) => delta(d.startMs, d.endMs) ?? [])),
      pcmMs: stats(selected.flatMap((d) => d.pcmMs ?? [])),
    };
  };
  const reversals = trace.trials.filter((t) => t.correction).length;
  const interruptionMs = stats(verified.flatMap((r) => r.interruptionMs ?? []));
  const interruptionTarget = reversals ? latencyTarget(interruptionMs, reversals, { max: 100 }) : undefined;
  return {
    schemaVersion: 1,
    source: "external-audio",
    trace,
    results,
    verified: verified.length,
    ...(instrumented.length
      ? {
          recognition: {
            instrumentedTrials: instrumented.length,
            withoutDecodes: instrumented.filter((t) => !t.decodes?.length).length,
            preview: recognition("preview"),
            final: recognition("final"),
            unknown: recognition("unknown"),
            onsetToPartialMs: stats(instrumented.flatMap((t) => t.partialMs ?? [])),
            markerToDirectionMs: stats(
              instrumented.flatMap((t) => delta(t.correction?.detectedMs, t.correction?.partialMs) ?? []),
            ),
            lastSampleToFinalMs: stats(instrumented.flatMap((t) => delta(t.lastSampleMs, t.finalMs) ?? [])),
          },
        }
      : {}),
    observedEffects: {
      trials: results.length,
      reversals,
      knownVoicedEnd: trace.trials.filter((t) => t.lastVoicedMs !== undefined).length,
      initial: observed.filter((row) => row.first).length,
      initialBeforeVoicedEnd: observed.filter((row) => row.earlyFirst).length,
      corrected: observed.filter((row) => row.correction).length,
      correctedBeforeVoicedEnd: observed.filter((row) => row.earlyCorrection).length,
      bothInOrder: observed.filter((row) => row.both).length,
      correctionOnly: observed.filter((row) => row.correctionOnly).length,
    },
    ...(catchUp.length
      ? {
          catchUp: {
            instrumentedTrials: catchUp.length,
            delayedTrials: catchUp.filter((c) => c.windows > 0).length,
            windows: catchUp.reduce((n, c) => n + c.windows, 0),
            commandsWhileCatchingUp: catchUp.reduce((n, c) => n + c.commandsWhileCatchingUp, 0),
            missingCommandTimes: catchUp.reduce((n, c) => n + c.missingCommandTimes, 0),
          },
        }
      : {}),
    early: results.filter((r) => r.early).length,
    passed: results.every((r) => r.early && (!readbacks.length || r.readback?.allMatched)),
    ...(readbacks.length
      ? {
          readback: {
            trials: results.length,
            missing: results.length - readbacks.filter((r) => r.answers > 0).length,
            multipleAnswers: readbacks.filter((r) => r.answers > 1).length,
            firstMatched: readbacks.filter((r) => r.firstMatched).length,
            lastMatched: readbacks.filter((r) => r.lastMatched).length,
            allMatched: readbacks.filter((r) => r.allMatched).length,
            firstMatchMs: stats(readbacks.flatMap((r) => r.firstMatchMs ?? [])),
            targetToFirstMatchMs: stats(readbacks.flatMap((r) => r.targetToFirstMatchMs ?? [])),
          },
        }
      : {}),
    interruptionTarget,
    ...(trace.trials.some((t) => t.inputs.some((i) => i.commandMs !== undefined))
      ? { inputPath: { initial: inputPath(0), ...(reversals ? { correction: inputPath(1) } : {}) } }
      : {}),
    latencyMs: {
      interruptionMs,
      partialToTargetMs: stats(samples.flatMap((s) => s.partialToTargetMs ?? [])),
      voicedToTargetMs: stats(samples.flatMap((s) => s.voicedToTargetMs ?? [])),
      sampleToTargetMs: stats(samples.flatMap((s) => s.sampleToTargetMs ?? [])),
      targetToVisibleByMs: stats(samples.flatMap((s) => s.targetToVisibleByMs ?? [])),
    },
  };
}
