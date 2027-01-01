import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { summarizeAudio } from "./bench-computer-standard-audio.ts";
import { assess, type Scenario, type StandardTrial, scenarios, summarize } from "./bench-computer-standard-trace.ts";

function audioTrace() {
  return {
    schemaVersion: 1,
    environment: {
      audio: "synthetic-pcm",
      recognizer: "test",
      adapter: "test",
      model: "test",
      driver: "native",
      platform: "test",
      revision: "1234567",
      dirty: true,
    },
    trials: [
      {
        id: 1,
        elapsedMs: 1800,
        lastVoicedMs: 1000,
        lastSampleMs: 1200,
        finalMs: 1300,
        completed: true,
        instructions: 2,
        initial: "down",
        partialMs: 220,
        correction: { detectedMs: 550, interruptedMs: 558, partialMs: 752 },
        inputs: [
          { dispatchMs: 280, receiptMs: 480, observedMs: 410, motion: "down", visibleByMs: 600 },
          { dispatchMs: 844, receiptMs: 1050, observedMs: 924, motion: "up", visibleByMs: 1260 },
        ],
      },
    ],
  };
}

test("measured speech distinguishes voiced audio, trailing silence, stop, correction and the final", () => {
  const data = audioTrace();
  const result = summarizeAudio(data);
  assert.equal(result.passed, true);
  assert.equal(result.interruptionTarget?.status, "met");
  assert.equal(result.latencyMs.interruptionMs.max, 8);
  assert.equal(result.results[0]?.correctionToTargetMs, 374);
  assert.equal(result.results[0]?.samples[1]?.voicedToTargetMs, -76);
  assert.equal(result.results[0]?.samples[1]?.sampleToTargetMs, -276);
  const late = structuredClone(data.trials[0]!);
  late.id = 2;
  late.lastVoicedMs = 880;
  data.trials.push(late);
  const both = summarizeAudio(data);
  assert.equal(both.verified, 2);
  assert.equal(both.early, 1);
  assert.equal(both.passed, false);
  assert.equal(both.latencyMs.voicedToTargetMs.p95, 44);
  Reflect.deleteProperty(late.correction, "interruptedMs");
  assert.equal(summarizeAudio(data).interruptionTarget?.status, "incomplete");
});

test("decode timings retain slow and failed calls, overlapping finals and unobserved trials", () => {
  const data = audioTrace();
  const t = data.trials[0]!;
  assert.equal(summarizeAudio(data).recognition, undefined);
  const calls = [
    { phase: "preview", startMs: 20, endMs: 210, pcmMs: 200, failed: false },
    { phase: "preview", startMs: 990, endMs: 1250, pcmMs: 980, failed: true },
    { phase: "final", startMs: 1120, endMs: 1240, pcmMs: 1100, failed: false },
  ];
  const missed = { ...t, id: 2, completed: false, inputs: [], instructions: 0 };
  Reflect.deleteProperty(missed, "partialMs");
  Reflect.deleteProperty(missed, "correction");
  Reflect.deleteProperty(missed, "finalMs");
  data.trials.push(missed, { ...missed, id: 3 }, { ...missed, id: 4 });
  Object.assign(t, { decodes: calls });
  Object.assign(missed, { decodes: [{ phase: "unknown", startMs: 30, endMs: 1670, failed: true }] });
  Object.assign(data.trials[2]!, { decodes: [] });
  const report = summarizeAudio(data);
  assert.equal(report.passed, false);
  const r = report.recognition!;
  assert.equal(r.instrumentedTrials, 3);
  assert.equal(r.withoutDecodes, 1);
  assert.equal(r.preview.failed, 1);
  assert.equal(r.preview.elapsedMs.p95, 260);
  assert.equal(r.preview.pcmMs.samples, 2);
  assert.equal(r.final.elapsedMs.p50, 120);
  assert.equal(r.unknown.elapsedMs.p50, 1640);
  assert.equal(r.unknown.pcmMs.samples, 0);
  assert.equal(r.onsetToPartialMs.samples, 1);
  assert.equal(r.markerToDirectionMs.p50, 202);
  assert.equal(r.lastSampleToFinalMs.p50, 100);
  for (const startMs of [19, 1251]) {
    calls[1]!.startMs = startMs;
    assert.throws(() => summarizeAudio(data), /Inconsistent audio timing/);
  }
  calls[1]!.startMs = 990;
  calls[1]!.endMs = 1801;
  assert.throws(() => summarizeAudio(data), /Inconsistent audio timing/);
});

test("measured speech reports a lone reversal under its actual direction without passing the sequence", () => {
  const data = audioTrace();
  const t = data.trials[0]!;
  t.inputs.shift();
  t.instructions = 1;
  Object.assign(t, {
    readback: [
      { atMs: 1350, matched: true },
      { atMs: 1420, matched: true },
    ],
  });
  const report = summarizeAudio(data);
  assert.equal(report.passed, false);
  assert.equal(report.verified, 0);
  assert.equal(report.readback?.multipleAnswers, 1);
  assert.equal(report.latencyMs.partialToTargetMs.samples, 0);
  assert.equal(report.results[0]?.samples[0]?.partialToTargetMs, undefined);
  assert.equal(report.results[0]?.samples[1]?.partialToTargetMs, 172);
  assert.equal(report.results[0]?.correctionToTargetMs, 374);
  assert.deepEqual(report.observedEffects, {
    trials: 1,
    reversals: 1,
    knownVoicedEnd: 1,
    initial: 0,
    initialBeforeVoicedEnd: 0,
    corrected: 1,
    correctedBeforeVoicedEnd: 1,
    bothInOrder: 0,
    correctionOnly: 1,
  });
});

test("measured speech rejects requests sent during catch-up but allows prior requests and current words", () => {
  const data = audioTrace();
  const t = data.trials[0]!;
  assert.equal(summarizeAudio(data).catchUp, undefined);
  const windows = [{ fromMs: 260, untilMs: 752 }];
  Object.assign(t, { catchUpWindows: windows });
  const missing = summarizeAudio(data);
  assert.equal(missing.passed, false);
  assert.equal(missing.catchUp?.missingCommandTimes, 2);
  // The first dispatch is during catch-up, but the request predates it.
  const first = Object.assign(t.inputs[0]!, { commandMs: 259 });
  Object.assign(t.inputs[1]!, { commandMs: 752 });
  const good = summarizeAudio(data);
  assert.equal(good.passed, true);
  assert.equal(good.catchUp?.windows, 1);
  assert.equal(good.catchUp?.commandsWhileCatchingUp, 0);
  first.commandMs = 260;
  const late = summarizeAudio(data);
  assert.equal(late.passed, false);
  assert.equal(late.catchUp?.commandsWhileCatchingUp, 1);
  assert.equal(late.observedEffects.bothInOrder, 1);
  windows.push({ fromMs: 700, untilMs: 760 });
  assert.throws(() => summarizeAudio(data), /Inconsistent audio timing/);
  windows.pop();
  Reflect.deleteProperty(windows[0]!, "untilMs");
  assert.throws(() => summarizeAudio(data), /Final must close/);
});

test("readback records stale first answers even if a later answer is correct", () => {
  const data = audioTrace();
  const t = data.trials[0]!;
  assert.equal(summarizeAudio(data).readback, undefined);
  const answers = [{ atMs: 1420, matched: true }];
  Object.assign(t, { readback: answers });
  assert.equal(summarizeAudio(data).passed, true);
  answers.unshift({ atMs: 1380, matched: false });
  const report = summarizeAudio(data);
  assert.equal(report.passed, false);
  assert.equal(report.early, 1);
  assert.equal(report.readback?.firstMatched, 0);
  assert.equal(report.readback?.lastMatched, 1);
  assert.equal(report.readback?.allMatched, 0);
  assert.equal(report.readback?.firstMatchMs.p50, 1420);
  assert.equal(report.readback?.targetToFirstMatchMs.p50, 496);
  answers[0]!.matched = true;
  answers[0]!.atMs = 924;
  assert.equal(summarizeAudio(data).passed, false);
  answers[0]!.atMs = 1500;
  assert.throws(() => summarizeAudio(data), /Inconsistent audio timing/);
  answers.shift();
  answers[0]!.atMs = t.elapsedMs + 1;
  assert.throws(() => summarizeAudio(data), /Inconsistent audio timing/);
});

test("missing or unobserved answers cannot pass a series with readback enabled", () => {
  const data = audioTrace();
  const t = data.trials[0]!;
  data.trials.push({ ...structuredClone(t), id: 2 });
  const answers: { atMs: number; matched: boolean }[] = [];
  Object.assign(t, { readback: answers });
  assert.equal(summarizeAudio(data).readback?.missing, 2);
  answers.push({ atMs: 1560, matched: true });
  const report = summarizeAudio(data);
  assert.equal(report.passed, false);
  assert.equal(report.readback?.missing, 1);
  assert.equal(report.readback?.trials, 2);
  data.trials.pop();
  t.inputs.pop();
  assert.equal(summarizeAudio(data).readback?.lastMatched, 0);
  t.inputs[0]!.motion = "up";
  assert.equal(summarizeAudio(data).readback?.lastMatched, 1);
  assert.equal(summarizeAudio(data).verified, 0);
  Reflect.deleteProperty(t.inputs[0]!, "receiptMs");
  assert.equal(summarizeAudio(data).readback?.firstMatchMs.samples, 0);
  Object.assign(answers[0]!, { text: "private answer" });
  assert.throws(() => summarizeAudio(data));
});

test("speech command timings separate preparation, actual delivery and acknowledgement", () => {
  const data = audioTrace();
  const t = data.trials[0]!;
  assert.equal(summarizeAudio(data).inputPath, undefined);
  const first = Object.assign(t.inputs[0]!, { commandMs: 270 });
  const second = Object.assign(t.inputs[1]!, { commandMs: 755 });
  // The application can see a queued event after the driver returns.
  second.receiptMs = 908;
  const late = structuredClone(t);
  late.id = 2;
  late.lastVoicedMs = 880;
  Reflect.deleteProperty(late.inputs[1]!, "commandMs");
  data.trials.push(late);
  const report = summarizeAudio(data);
  assert.equal(report.passed, false);
  assert.equal(report.verified, 2);
  assert.equal(report.inputPath?.initial.partialToCommandMs.p50, 50);
  assert.equal(report.inputPath?.initial.commandToDispatchMs.p50, 10);
  assert.equal(report.inputPath?.initial.dispatchToTargetMs.p50, 130);
  const reversal = report.inputPath?.correction;
  assert.equal(reversal?.verifiedInputs, 2);
  assert.equal(reversal?.missingCommands, 1);
  assert.equal(reversal?.dispatchToTargetMs.samples, 1);
  assert.equal(reversal?.partialToCommandMs.p50, 3);
  assert.equal(reversal?.commandToDispatchMs.p50, 89);
  assert.equal(reversal?.dispatchToTargetMs.p50, 80);
  assert.equal(reversal?.dispatchToReceiptMs.p50, 64);
  assert.equal(reversal?.partialToTargetMs.p50, 172);
  assert.equal(report.latencyMs.partialToTargetMs.samples, 4);
  first.commandMs = t.partialMs - 1;
  const premature = summarizeAudio(data);
  assert.equal(premature.results[0]?.verified, false);
  assert.equal(premature.inputPath?.correction?.dispatchToTargetMs.samples, 0);
  first.commandMs = first.dispatchMs + 1;
  assert.throws(() => summarizeAudio(data), /Inconsistent audio timing/);
});

test("measured speech requires an independent effect per partial and rejects late old input and replays", () => {
  for (const key of ["motion", "observedMs", "receiptMs", "visibleByMs"]) {
    const data = audioTrace();
    const input = data.trials[0]!.inputs[0]!;
    Reflect.deleteProperty(input, key);
    if (key === "motion" || key === "observedMs") assert.throws(() => summarizeAudio(data));
    else assert.equal(summarizeAudio(data).passed, false);
  }
  const data = audioTrace();
  const t = data.trials[0]!;
  t.inputs.push({ dispatchMs: 1350, receiptMs: 1390, observedMs: 1370, motion: "down", visibleByMs: 1500 });
  const replay = summarizeAudio(data);
  assert.equal(replay.passed, false);
  assert.equal(replay.results[0]?.duplicates, true);
  assert.equal(replay.results[0]?.stale, true);
  t.inputs.pop();
  t.instructions++;
  assert.equal(summarizeAudio(data).passed, false);
  t.instructions--;
  assert.throws(() => summarizeAudio({ ...data, transcript: "private" }));
  assert.throws(() => summarizeAudio({ ...data, trials: [t, t] }));
  t.inputs[0]!.observedMs = 230;
  assert.throws(() => summarizeAudio(data));
});

function preview(atMs: number): StandardTrial {
  return {
    id: 1,
    scenario: "filler-final",
    timeoutMs: 1000,
    elapsedMs: 450,
    utterances: [
      {
        onsetMs: 0,
        lastSampleMs: 300,
        updates: [
          {
            phase: "preview",
            transcript: "向下滚动",
            text: "向下滚动",
            action: "submit",
            interrupt: false,
            delayMs: 48,
            atMs: 20,
            sentMs: 68,
            acceptedMs: 95,
          },
          {
            phase: "final",
            transcript: "请向下滚动一下吧。",
            text: "请向下滚动一下吧。",
            action: "duplicate",
            interrupt: false,
            delayMs: 0,
            atMs: 330,
          },
        ],
      },
    ],
    deliveries: [
      { atMs: 100, instruction: "向下滚动", steer: false, provisional: true, hostScroll: true, frameSeq: 1 },
    ],
    instructions: 1,
    ipcInputs: 1,
    actions: [
      {
        atMs,
        requested: "down",
        motion: "down",
        visibleMs: atMs + 8,
        ackMs: atMs + 20,
        pixels: { row: 1, left: false, right: false, cursor: 0 },
      },
    ],
  };
}

test("signed last-sample offsets and nearest-rank percentiles exclude failures", () => {
  const lost = preview(90);
  const action = lost.actions[0];
  assert(action);
  delete action.visibleMs;
  lost.timedOut = true;
  lost.elapsedMs = lost.timeoutMs;
  const { groups, results } = summarize([preview(120), preview(180), preview(315), lost]);
  assert.deepEqual(
    results.map((r) => r.outcome),
    ["success", "success", "late", "lost"],
  );
  const group = groups[0];
  assert(group);
  assert.equal(group.successRate, 0.75);
  assert.equal(group.passed, 2);
  assert.equal(group.lateTrials, 1);
  assert.equal(group.timeouts, 1);
  assert.equal(group.lostEffects, 1);
  assert.deepEqual(group.latencyMs.sampleToActionMs, { samples: 3, p50: -120, p95: 15, p99: 15, max: 15 });
  assert.equal(group.latencyMs.sampleToVisibleMs?.p95, 23);
  assert.equal(group.latencyMs.sampleToReceiptMs?.p50, -205);
  assert.equal(group.latencyMs.transcriptToActionMs?.p50, 160);
});

test("a receipt alone cannot replace a target change, missing adapter or deduplicated instruction", () => {
  const t = preview(120);
  const pixels = t.actions[0]?.pixels;
  assert(pixels);
  pixels.row = 0;
  assert.equal(assess(t).lostEffects, 1);
  pixels.row = 1;
  t.instructions = 2;
  assert.equal(assess(t).extraInstructions, 1);
  t.instructions = 1;
  t.deliveries = [];
  assert.equal(assess(t).passed, false);
});

test("production Standard HTTP, protected adapter, plan cancellation, target and cleanup", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "standard-suite-"));
  try {
    const output = join(dir, "report.json");
    const ran = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "bench-computer-standard.ts"),
        "--trials",
        "1",
        "--timeout-ms",
        "5000",
        "--output",
        output,
      ],
      {
        cwd: join(import.meta.dirname, ".."),
        timeout: 180000,
        encoding: "utf8",
        env: {
          ...process.env,
          TMPDIR: dir,
          TMP: dir,
          TEMP: dir,
          RAMULUS_AGENT_TOKEN: "outer-marker-for-isolation-check",
        },
      },
    );
    assert.ifError(ran.error);
    assert.notEqual(ran.status, 2, ran.stderr);
    const json = readFileSync(output, "utf8");
    assert(!json.includes("outer-marker") && !json.includes(dir));
    const report = JSON.parse(json) as { trials: StandardTrial[]; passed: boolean; environment: { speech: string } };
    const { results, groups } = summarize(report.trials);
    const interruptGroup = groups.find((g) => g.scenario === "interrupt");
    assert.deepEqual(interruptGroup?.latencyTargets.cancellationMs?.limitsMs, { max: 100 });
    assert.deepEqual(interruptGroup?.latencyTargets.interruptLatencyMs?.limitsMs, { max: 100 });
    assert.deepEqual(groups.find((g) => g.scenario === "wrong-click")?.latencyTargets, {});
    const offsets = results
      .filter((r) => !r.control)
      .map((r) => ({
        scenario: r.scenario,
        sampleToActionMs: r.samples.map((s) => s.sampleToActionMs),
        sampleToVisibleMs: r.samples.map((s) => s.sampleToVisibleMs),
      }));
    context.diagnostic(JSON.stringify(offsets));
    // Timing thresholds are benchmark results. Keep cold misses visible even
    // on a loaded builder and require the CLI to signal them.
    const misses = results.filter((r) => !r.passed);
    assert.equal(
      misses.every((r) => r.verified && r.outcome === "late"),
      true,
      ran.stderr + JSON.stringify(misses),
    );
    assert.equal(report.passed, misses.length === 0);
    assert.equal(ran.status, report.passed ? 0 : 1);
    assert(results.some((r) => r.early > 0));
    assert.equal(report.environment.speech, "synthetic-transcripts");
    assert.deepEqual(
      report.trials.map((t) => t.scenario),
      scenarios,
    );
    assert.deepEqual(readdirSync(dir), ["report.json"]);
    function get(s: Scenario) {
      const t = report.trials.find((t) => t.scenario === s);
      assert(t);
      return t;
    }
    for (const name of ["preview", "filler-final"] as const) {
      const t = get(name);
      assert.equal(t.deliveries.length, 1);
      assert.equal(t.deliveries[0]?.hostScroll, true);
      assert.equal(assess(t).suppressed, 1);
      const sample = t.utterances[0]?.lastSampleMs;
      const action = t.actions[0]?.atMs;
      assert(sample !== undefined && action !== undefined);
      assert.equal(assess(t).early, Number(action < sample));
      assert.equal(t.ipcInputs, 1);
    }
    assert.deepEqual(
      get("filler-final").utterances[0]?.updates.map((u) => u.action),
      ["submit", "wait", "wait", "duplicate"],
    );
    const correction = get("correction");
    assert.deepEqual(
      correction.actions.map((a) => [a.motion, a.pixels?.row]),
      [
        ["down", 1],
        ["up", 0],
      ],
    );
    assert.equal(correction.deliveries[1]?.instruction, "向上滚动");
    assert.equal(correction.deliveries[1]?.steer, true);
    const repeat = get("repeat");
    assert.deepEqual(
      repeat.actions.map((a) => a.pixels?.row),
      [1, 2],
    );
    assert.equal(assess(repeat).suppressed, 2);
    assert.equal(assess(repeat).samples.length, 2);
    assert.equal(get("interrupt").deliveries[0]?.plan?.status, "cancelled");
    assert.equal(get("interrupt").actions.length, 1);
    for (const name of ["final-click", "final-scroll"] as const) {
      assert.equal(get(name).utterances[0]?.updates[0]?.action, "wait");
      assert.equal(get(name).deliveries[0]?.provisional, false);
      assert.equal(assess(get(name)).early, 0);
    }
    assert.equal(get("final-click").deliveries[0]?.plan?.status, "confirmed");
    for (const name of ["final-scroll", "wrong-direction"] as const) {
      const scroll = get(name);
      assert.equal(scroll.deliveries[0]?.hostScroll, true);
      assert.equal(scroll.deliveries[0]?.plan, undefined);
      assert.equal(scroll.actions[0]?.requested, "down");
      assert.equal(scroll.actions[0]?.motion, name === "final-scroll" ? "down" : "up");
      assert.equal(scroll.actions[0]?.pixels?.row, name === "final-scroll" ? 1 : -1);
    }
    assert.equal(assess(get("wrong-direction")).wrongActions, 1);
    assert.equal(assess(get("wrong-click")).wrongClicks, 1);
    assert.equal(assess(get("duplicate")).duplicates, 1);
    assert.equal(assess(get("missing")).missingActions, 1);
    assert.equal(assess(get("lost")).lostEffects, 1);
    assert.equal(get("lost").deliveries[0]?.plan?.status, "confirmed");
    assert(groups.filter((g) => g.control).every((g) => g.latencyMs.sampleToVisibleMs?.samples === 0));

    // Keep the observed timings for everything except the injected races.
    const first = correction.actions[0];
    const interrupt = correction.utterances[0]?.updates.find((u) => u.interrupt);
    assert(first && interrupt);
    first.atMs = interrupt.atMs + 2;
    const stale = assess(correction);
    assert.equal(stale.passed, false);
    assert.equal(stale.wrongActions, 1);
    assert.equal(stale.duplicates, 0);
    const second = repeat.actions[1];
    const onset = repeat.utterances[1]?.onsetMs;
    assert(second && onset);
    second.atMs = onset - 1;
    const collapsed = assess(repeat);
    assert.equal(collapsed.passed, false);
    assert.equal(collapsed.duplicates, 1);
    assert.equal(collapsed.missingActions, 1);
    const control = get("missing");
    control.error = "transport_error";
    assert.equal(assess(control).passed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
