/**
 * Run on the repository's pinned Node version after pnpm install.
 *   node scripts/bench-computer-standard.ts --trials 3 --output "$TMPDIR/standard.json"
 *   node scripts/bench-computer-standard.ts --scenario correction --trials 1
 *   node --test scripts/bench-computer-standard.test.ts
 *
 * Source: current checkout including edits, Workbench decideLiveSpeech and
 * Standard commands from use-live-task.tsx, the HTTP Host, Client SDK and
 * the Computer IPC transport. In loopback mode, Mandarin transcripts at a fixed
 * cadence replace audio and ASR. No H5, desktop or actual model is involved.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { count, isolated, readTrace } from "./bench-computer-live-isolation.ts";
import { summarizeAudio } from "./bench-computer-standard-audio.ts";
import { type StandardTrial, scenarios, summarize } from "./bench-computer-standard-trace.ts";

const { values: args } = parseArgs({
  options: {
    scenario: { type: "string", multiple: true },
    trials: { type: "string" },
    "timeout-ms": { type: "string" },
    output: { type: "string" },
    import: { type: "string" },
    help: { type: "boolean" },
  },
});

async function run() {
  if (args.import !== undefined) {
    assert(!args.trials && !args["timeout-ms"] && !args.scenario, "Import accepts only --output");
    return summarizeAudio(readTrace(args.import, args.output));
  }
  const repeat = count(args.trials ?? "3", 1, 100);
  const timeoutMs = count(args["timeout-ms"] ?? "2000", 1000, 10000);
  const selected = scenarios.filter((s) => !args.scenario || args.scenario.includes(s));
  assert(!args.scenario || selected.length === args.scenario.length, "Expected distinct known scenarios");
  const {
    result: { trials, settings },
    revision,
    dirty,
  } = await isolated<{ trials: StandardTrial[]; settings: object }>(
    "standard",
    { repeat, timeoutMs, scenarios: selected },
    repeat * selected.length * (timeoutMs + 1000),
  );
  const { groups, results } = summarize(trials);
  const passed = trials.length === selected.length * repeat && results.every((r) => r.passed);
  return {
    schemaVersion: 1,
    environment: {
      provider: "standard_agent",
      adapter: "controlled",
      driver: "simulated",
      speech: "synthetic-transcripts",
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
      revision,
      dirty,
    },
    settings,
    passed,
    groups,
    results,
    trials,
  };
}

if (args.help) {
  console.log(`node scripts/bench-computer-standard.ts [--scenario NAME ...] [--trials 3] [--timeout-ms 2000] [--output file]
node scripts/bench-computer-standard.ts --import speech.json [--output file]
Import measured utterances as defined in bench-computer-standard-audio.ts, with no audio or transcript.
For visual readback, supply every concrete answer in trial.readback as { atMs, matched }.
Once supplied, all trials require an answer and all answers must match the observed result.
Each loopback utterance uses a fixed synthetic clock. Negative sampleTo* means before its last audio sample.
Scenarios: ${scenarios.join(", ")}
Percentiles include verified late actions. The final five scenarios inject faults and are excluded.
A late preview misses the early action goal even if the expected effect is verified.
Interruption limits are reported separately from functional checks.
Exit 1 for missed checks, 2 for setup or input errors.`);
} else {
  try {
    const report = await run();
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (args.output) writeFileSync(args.output, json, { mode: 0o600 });
    else process.stdout.write(json);
    if (!report.passed) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Benchmark failed");
    process.exitCode = 2;
  }
}
