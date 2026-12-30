/**
 * Run from the repository root on the pinned Node version after pnpm install.
 *   node scripts/bench-computer-live.ts --protocol both --trials 5 --output "$TMPDIR/report.json"
 *   node scripts/bench-computer-live.ts --import measured-series.json
 *   node --test scripts/bench-computer-live.test.ts
 *
 * Source: current checkout (including edits). Host composition follows
 * apps/host/src/computer/computer.test.ts. Only the realtime peer and the
 * Computer driver are synthetic. No desktop, speech recognition or live model.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { count, isolated, readTrace } from "./bench-computer-live-isolation.ts";
import {
  compareNativePairs,
  compareSuccessRates,
  type Protocol,
  parseSeries,
  scenarios,
  sequenceScenarios,
  summarize,
  type TraceSeries,
  type Trial,
} from "./bench-computer-live-trace.ts";

const { values: args } = parseArgs({
  options: {
    protocol: { type: "string" },
    trials: { type: "string" },
    lookahead: { type: "boolean" },
    "late-paint": { type: "boolean" },
    sequence: { type: "boolean" },
    compact: { type: "boolean" },
    "timeout-ms": { type: "string" },
    output: { type: "string" },
    import: { type: "string", multiple: true },
    paired: { type: "boolean" },
    help: { type: "boolean" },
  },
});

async function loopback() {
  assert(!args.sequence || !args.lookahead, "Run --sequence and --lookahead separately");
  assert(!args["late-paint"] || args.lookahead, "--late-paint requires --lookahead");
  const mode = args.protocol ?? "both";
  assert(!args.compact || (args.sequence && mode !== "single"), "--compact requires a planned --sequence");
  assert(mode === "single" || mode === "plan" || mode === "both", "Expected single, plan or both");
  const protocols = mode === "both" ? ["single", "plan"] : [mode];
  const repeat = count(args.trials ?? "3", 1, 100);
  const timeoutMs = count(args["timeout-ms"] ?? "2000", 500, 10000);
  const {
    result: { runs, settings },
    revision,
    dirty,
  } = await isolated<{ runs: { protocol: Protocol; trials: Trial[] }[]; settings: { modelName: string } }>(
    "live",
    {
      protocols,
      repeat,
      timeoutMs,
      lookahead: args.lookahead,
      latePaint: args["late-paint"],
      sequence: args.sequence,
      compact: args.compact,
    },
    repeat * protocols.length * (args.sequence || args.lookahead ? 1 : scenarios.length) * (timeoutMs + 1000),
  );
  const series = runs.map((row) =>
    parseSeries({
      schemaVersion: 1,
      ...row,
      environment: {
        provider: "loopback",
        driver: "simulated",
        model: settings.modelName,
        platform: `${process.platform}-${process.arch}`,
        revision,
        dirty,
      },
    }),
  );
  return { source: "loopback", settings, series };
}

function imported(files: string[]) {
  assert(
    !args.protocol &&
      !args.trials &&
      !args["timeout-ms"] &&
      !args.lookahead &&
      !args["late-paint"] &&
      !args.sequence &&
      !args.compact,
    "Import accepts only --output and --paired",
  );
  const series = files.map((file) => parseSeries(readTrace(file, args.output)));
  return { source: "external", series };
}

function report(series: TraceSeries) {
  const summary = summarize(series);
  const motion = summary.groups.filter((g) => g.scenario === "move-click" || g.scenario === "point");
  const passed =
    summary.results.every((r) => r.passed) &&
    (series.protocol === "single" ||
      (motion.every((g) => g.overlapped > 0) &&
        summary.groups.every(
          (g) =>
            (g.scenario !== "move-move-click" && g.scenario !== "move-move-move-click") ||
            (g.consecutiveOverlaps ?? 0) > 0,
        )));
  return { trace: series, ...summary, passed };
}

if (args.help) {
  console.log(`node scripts/bench-computer-live.ts [--protocol both|single|plan] [--trials 3] [--timeout-ms 2000] [--output file]
node scripts/bench-computer-live.ts --lookahead [--late-paint] [--protocol both|single|plan] [--trials 3] [--output file]
node scripts/bench-computer-live.ts --sequence [--compact] [--protocol both|single|plan] [--trials 3] [--output file]
node scripts/bench-computer-live.ts --import file [--import file ...] [--output file]
node scripts/bench-computer-live.ts --paired --import single.json --import plan.json [--output file]
Use --paired only for matching real native trials. Supply pairing.fixtureDigest and pairing.start
in both series. Match each trial by ID, scenario and timeout. Signed deltas are plan minus single.
Import one TraceSeries per file as defined in bench-computer-live-trace.ts. See runs[i].trace for an example.
Times are milliseconds from a screen change. Latency percentiles use successful trials only.
revealToClickMs equals clickMs. driverReceiptToFeedbackMs starts at the correct click IPC acknowledgement
and ends when the changed image reaches the model. Earlier feedback counts as zero wait.
feedbackRelativeToReceiptMs keeps the sign. targetToFeedbackMs starts at an independent target event.
Compare move-click with identical actions. A plan must complete the second step during a move.
receivedDeltasDuringInput counts trials with observed in-flight argument deltas separately.
The native move-move-move-click import requires operatorMove and two consecutive model moves.
--sequence compares right hover, left hover and left click. One plan must overlap both moves with
the next complete steps in the same trial. Click dispatch always follows the complete call.
--compact uses path strings for the planned sequence with the same scripted cadence.
For measured streams lastDeltaToDoneMs separates final confirmation from argument delivery.
For operator-click start at typed submission. Use operator for the local receipt and calls=[].
The button is already enabled. Neither actionable latency nor remote delivery is known.
Imported point trials use independent per-target hover events. A sent move or a cursor pose alone cannot pass.
Use operator-point with calls=[] for a complete typed list. Include each fresh capture, lookup and receipt in operatorPoints.
wait-click measures actionableToClickMs from target enablement and counts plans ready in advance.
waitStartMs marks the first control read. waitBeforeNextStep is separate from input overlap.
For environment.boundary "pi-request", driverReceiptToRequestMs stops at local request construction.
The provider feedback target remains incomplete on these traces.
toolStartToSubmissionMs includes permission checks and the CLI round trip up to Host admission.
--lookahead isolates a slow click and a separate tool-free inference on the changed frame.
Add --late-paint to redraw after 40 ms instead of 8 ms while keeping the 166 ms driver reply.
The suggestion must finish before the driver replies and match the frame in the tool result.
See group latencyTargets for timing limits and successRateComparison for paired loopback runs.
The wrong-click and timeout scenarios are negative controls. Exit 1 for failed checks, 2 for invalid input.`);
} else {
  try {
    assert(!args.paired || args.import, "--paired requires --import for both native protocols");
    const { series, ...metadata } = args.import !== undefined ? imported(args.import) : await loopback();
    const runs = series.map(report);
    const single = runs.find((run) => run.trace.protocol === "single");
    const plan = runs.find((run) => run.trace.protocol === "plan");
    const successRateComparison =
      metadata.source === "loopback" && !args.lookahead && single && plan
        ? compareSuccessRates(single.groups, plan.groups, args.sequence ? sequenceScenarios : scenarios)
        : undefined;
    const pairedComparison = args.paired ? compareNativePairs(runs) : undefined;
    const json = `${JSON.stringify({ schemaVersion: 1, ...metadata, node: process.version, successRateComparison, pairedComparison, runs }, null, 2)}\n`;
    if (args.output) writeFileSync(args.output, json, { mode: 0o600 });
    else process.stdout.write(json);
    if (runs.some((r) => !r.passed)) process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof SyntaxError ? "Invalid trace JSON" : error instanceof Error ? error.message : "Benchmark failed",
    );
    process.exitCode = 2;
  }
}
