/**
 * A Standard trial is one Live session. All events share its monotonic clock.
 * Each utterance has its own synthetic last sample, including repeated phrases.
 * Signed offsets use that sample, never the arrival of the final transcript.
 */
import type { LiveSpeechDecision } from "../packages/workbench-ui/src/computer/live-speech.ts";
import { latencyTarget, stats } from "./bench-computer-live-trace.ts";

export const scenarios = [
  "preview",
  "filler-final",
  "correction",
  "repeat",
  "interrupt",
  "final-scroll",
  "final-click",
  "wrong-direction",
  "wrong-click",
  "duplicate",
  "lost",
  "missing",
] as const;
export type Scenario = (typeof scenarios)[number];
export type Motion = "down" | "up" | "left-click" | "right-click" | "miss-click" | "move" | "invalid";

export interface Update extends LiveSpeechDecision {
  phase: "preview" | "final";
  transcript: string;
  atMs: number;
  interruptedMs?: number;
  sentMs?: number;
  acceptedMs?: number;
}

export interface Delivery {
  atMs: number;
  instruction: string;
  steer: boolean;
  provisional: boolean;
  hostScroll: boolean;
  frameSeq: number;
  plan?: { steps: number; atMs: number; receiptMs?: number; status?: string };
}

export interface StandardTrial {
  id: number;
  scenario: Scenario;
  timeoutMs: number;
  elapsedMs: number;
  utterances: { onsetMs: number; lastSampleMs: number; updates: Update[] }[];
  deliveries: Delivery[];
  instructions: number;
  ipcInputs: number;
  actions: {
    requested: Motion;
    motion: Motion;
    atMs: number;
    ackMs?: number;
    visibleMs?: number;
    /** Read from the painted image. One row per 100 wheel units. */
    pixels?: { row: number; left: boolean; right: boolean; cursor: number };
  }[];
  timedOut?: boolean;
  error?: string;
}

const controls: Partial<Record<Scenario, string>> = {
  "wrong-direction": "wrong",
  "wrong-click": "wrong",
  duplicate: "duplicate",
  lost: "lost",
  missing: "missing",
};

export function expected(scenario: Scenario): Motion[] {
  switch (scenario) {
    case "correction":
      return ["down", "up"];
    case "repeat":
      return ["down", "down"];
    case "interrupt":
      return ["move"];
    case "preview":
    case "filler-final":
    case "final-scroll":
    case "wrong-direction":
      return ["down"];
    default:
      return ["left-click"];
  }
}

function delta(start: number | undefined, end: number | undefined) {
  return start === undefined || end === undefined ? undefined : Number((end - start).toFixed(3));
}

export function assess(trial: StandardTrial) {
  const { scenario, utterances, deliveries, actions } = trial;
  const wanted = expected(scenario);
  const updates = utterances.flatMap((u) => u.updates);
  const commands = updates.filter((u) => u.action === "submit");
  const interrupt = updates.find((u) => u.interrupt);
  const repeated = scenario === "repeat";
  const corrected = scenario === "correction";
  const stopped = scenario === "interrupt";
  const preview = ["preview", "filler-final", "correction", "repeat", "interrupt"].includes(scenario);
  const finals = updates.filter((u) => u.phase === "final");
  const suppressed = finals.filter((u) => u.action === "duplicate").length;
  const extraInstructions = Math.max(
    0,
    commands.length - wanted.length,
    deliveries.length - wanted.length,
    trial.instructions - wanted.length,
  );
  // The action belongs to its own utterance/revision. Two early repeats
  // cannot cover a lost action on a later instruction with identical text.
  const splitMs = repeated ? utterances[1]?.onsetMs : interrupt?.atMs;
  const bins = [
    actions.filter((a) => splitMs === undefined || a.atMs < splitMs),
    actions.filter((a) => splitMs !== undefined && a.atMs >= splitMs),
  ];
  let wrongActions = 0,
    wrongClicks = 0,
    duplicates = 0,
    missingActions = 0,
    lostEffects = 0;
  let row = 0;
  for (const [i, bin] of bins.entries()) {
    const want = wanted[i];
    if (want && !bin.length) missingActions++;
    if (want === "down") row++;
    if (want === "up") row--;
    const seen = new Set<Motion>();
    for (const a of bin) {
      if (seen.has(a.motion)) duplicates++;
      seen.add(a.motion);
      if (a.requested !== want || a.motion !== want || a.atMs < (commands[i]?.sentMs ?? Infinity)) {
        wrongActions++;
        if (a.motion.endsWith("click")) wrongClicks++;
      } else if (
        a === bin[0] &&
        (a.visibleMs === undefined ||
          a.pixels?.row !== row ||
          a.pixels.left !== (want === "left-click") ||
          a.pixels.right ||
          a.pixels.cursor !== (want === "move" ? 20 : 0))
      )
        lostEffects++;
    }
  }
  const interruptionOK =
    !corrected && !stopped
      ? !interrupt
      : interrupt?.interruptedMs !== undefined &&
        (corrected
          ? commands[1] === interrupt && interrupt.delayMs === 0
          : interrupt.action === "stop" &&
            interrupt.atMs < (actions[0]?.ackMs ?? -1) &&
            deliveries[0]?.plan?.status === "cancelled");
  const delivered = commands.every((c, i) => {
    const d = deliveries[i];
    return (
      c.sentMs !== undefined &&
      c.acceptedMs !== undefined &&
      c.phase === (preview ? "preview" : "final") &&
      d?.instruction === c.text &&
      d.steer === Boolean(i) &&
      d.provisional === preview &&
      d.hostScroll === (wanted[i] === "down" || wanted[i] === "up") &&
      (d.hostScroll || scenario === "missing"
        ? !d.plan
        : d.plan?.receiptMs !== undefined &&
          d.plan.steps === (stopped ? 2 : 1) &&
          d.plan.status === (stopped ? "cancelled" : "confirmed"))
    );
  });
  const completed =
    utterances.length === (repeated ? 2 : 1) &&
    finals.length === utterances.length &&
    finals.every((f) => f.action === (stopped ? "stop" : preview ? "duplicate" : "submit")) &&
    commands.length === wanted.length &&
    deliveries.length === wanted.length &&
    trial.instructions === wanted.length &&
    delivered &&
    interruptionOK &&
    actions.every((a) => a.ackMs !== undefined);
  // Negative controls count only when the surrounding pipeline completed.
  // An unrelated error, missing receipt or timeout must not pass a control.
  const fault = controls[scenario];
  let outcome = "success";
  if (trial.error) outcome = "error";
  else if (wrongActions) outcome = "wrong";
  else if (duplicates || extraInstructions) outcome = "duplicate";
  else if (missingActions) outcome = "missing";
  else if (lostEffects) outcome = "lost";
  else if (trial.timedOut) outcome = "timeout";
  else if (!completed) outcome = "incomplete";
  const samples = wanted.map((motion, i) => {
    const utterance = utterances[repeated ? i : 0];
    const command = commands[i];
    const sample = utterance?.lastSampleMs;
    const a = bins[i]?.[0];
    const start = command?.atMs;
    return {
      motion,
      sampleToSubmitMs: delta(sample, command?.sentMs),
      sampleToReceiptMs: delta(sample, command?.acceptedMs),
      sampleToAdapterMs: delta(sample, deliveries[i]?.atMs),
      sampleToActionMs: delta(sample, a?.atMs),
      sampleToVisibleMs: delta(sample, a?.visibleMs),
      sampleToDriverReceiptMs: delta(sample, a?.ackMs),
      transcriptToActionMs: delta(start, a?.atMs),
      transcriptToVisibleMs: delta(start, a?.visibleMs),
      commandReceiptMs: delta(command?.sentMs, command?.acceptedMs),
      correctionToActionMs: corrected && i === 1 ? delta(interrupt?.atMs, a?.atMs) : undefined,
      correctionToVisibleMs: corrected && i === 1 ? delta(interrupt?.atMs, a?.visibleMs) : undefined,
    };
  });
  const early = samples.filter((t) => (t.sampleToActionMs ?? Infinity) < 0).length;
  const earlyVisible = samples.filter((t) => (t.sampleToVisibleMs ?? Infinity) < 0).length;
  const lateActions = stopped ? (bins[1]?.length ?? 0) : 0;
  if (outcome === "success" && preview && early !== wanted.length) outcome = "late";
  const verified =
    completed &&
    (outcome === (fault ?? "success") || (!fault && outcome === "late")) &&
    !extraInstructions &&
    !!trial.timedOut === (fault === "lost" || fault === "missing") &&
    !lateActions &&
    trial.ipcInputs === wanted.length - (fault === "missing" ? 1 : 0) &&
    actions.length === trial.ipcInputs + (fault === "duplicate" ? 1 : 0) &&
    (scenario !== "duplicate" || (duplicates === 1 && !lostEffects)) &&
    (scenario !== "wrong-click" ||
      (wrongClicks === 1 && actions[0]?.motion === "right-click" && actions[0].pixels?.right === true)) &&
    (scenario !== "wrong-direction" ||
      (actions[0]?.requested === "down" && actions[0].motion === "up" && actions[0].pixels?.row === -1));
  return {
    id: trial.id,
    scenario,
    control: !!fault,
    passed: verified && outcome !== "late",
    verified,
    outcome,
    early,
    earlyVisible,
    suppressed,
    interrupted: !!interrupt,
    interruptLatencyMs: delta(interrupt?.atMs, interrupt?.interruptedMs),
    cancellationMs: stopped ? delta(interrupt?.atMs, deliveries[0]?.plan?.receiptMs) : undefined,
    actions: actions.length,
    wrongActions,
    wrongClicks,
    duplicates,
    extraInstructions,
    missingActions,
    lostEffects,
    lateActions,
    timedOut: !!trial.timedOut,
    samples,
  };
}

export function summarize(trials: StandardTrial[]) {
  const results = trials.map(assess);
  const groups = scenarios.flatMap((scenario) => {
    const rows = results.filter((r) => r.scenario === scenario);
    const first = rows[0]?.samples[0];
    if (!first) return [];
    // Keep correct but late effects in the distribution. Removing them would
    // hide cold starts and bias the reported latency toward negative values.
    const successes = rows.filter((r) => r.verified && !r.control);
    const samples = successes.flatMap((r) => r.samples);
    const metrics = Object.keys(first).filter((k) => k !== "motion") as Exclude<
      keyof (typeof samples)[number],
      "motion"
    >[];
    const latencyMs: Record<string, ReturnType<typeof stats>> = {
      ...Object.fromEntries(metrics.map((k) => [k, stats(samples.flatMap((t) => t[k] ?? []))])),
      cancellationMs: stats(successes.flatMap((r) => r.cancellationMs ?? [])),
      interruptLatencyMs: stats(successes.flatMap((r) => r.interruptLatencyMs ?? [])),
    };
    const sum = (
      key:
        | "actions"
        | "wrongActions"
        | "wrongClicks"
        | "duplicates"
        | "extraInstructions"
        | "missingActions"
        | "lostEffects"
        | "lateActions"
        | "early"
        | "earlyVisible"
        | "suppressed",
    ) => rows.reduce((s, r) => s + r[key], 0);
    return [
      {
        scenario,
        control: !!controls[scenario],
        latencyTargets: {
          ...(scenario === "correction" || scenario === "interrupt"
            ? {
                interruptLatencyMs: latencyTarget(latencyMs.interruptLatencyMs, rows.length, { max: 100 }),
              }
            : {}),
          ...(scenario === "interrupt"
            ? {
                cancellationMs: latencyTarget(latencyMs.cancellationMs, rows.length, { max: 100 }),
              }
            : {}),
        },
        trials: rows.length,
        passed: rows.filter((r) => r.passed).length,
        successes: successes.length,
        lateTrials: rows.filter((r) => r.outcome === "late").length,
        successRate: successes.length / rows.length,
        timeouts: rows.filter((r) => r.timedOut).length,
        errors: rows.filter((r) => r.outcome === "error").length,
        actions: sum("actions"),
        wrongActions: sum("wrongActions"),
        wrongClicks: sum("wrongClicks"),
        duplicateActions: sum("duplicates"),
        extraInstructions: sum("extraInstructions"),
        missingActions: sum("missingActions"),
        lostEffects: sum("lostEffects"),
        lateActions: sum("lateActions"),
        earlyActions: sum("early"),
        earlyVisible: sum("earlyVisible"),
        suppressedFinals: sum("suppressed"),
        interruptions: rows.filter((r) => r.interrupted).length,
        latencyMs,
      },
    ];
  });
  return { results, groups };
}
