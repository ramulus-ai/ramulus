import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RealtimePeer } from "./bench-computer-live-model.ts";
import { Screen, target } from "./bench-computer-live-target.ts";
import {
  compareNativePairs,
  compareSuccessRates,
  latencyTarget,
  parseSeries,
  scenarios,
  stats,
  summarize,
  type TraceSeries,
  type Trial,
} from "./bench-computer-live-trace.ts";

function plan(): Trial {
  return {
    id: 1,
    scenario: "move-click",
    timeoutMs: 500,
    elapsedMs: 150,
    frameMs: 10,
    acceptedMs: 4,
    requestMs: 3,
    instructions: 1,
    visibleMs: 96,
    feedbackMs: 130,
    actions: [
      { kind: "pointer_move", verdict: "correct", atMs: 24, ackMs: 80 },
      { kind: "click", verdict: "correct", atMs: 88, ackMs: 100 },
    ],
    calls: [
      {
        deltaMs: 20,
        nextStepMs: 45,
        doneMs: 50,
        receiptMs: 102,
        confirmed: true,
        completedSteps: 2,
        verificationPending: false,
      },
    ],
  };
}

function series(...trials: Trial[]): TraceSeries {
  return {
    schemaVersion: 1,
    protocol: "plan",
    trials,
    environment: {
      provider: "loopback",
      driver: "simulated",
      platform: "test",
      model: "test",
      revision: "123456789",
      dirty: true,
    },
  };
}

test("a typed Host click can precede Pi's first request and cannot prove fresh UI or remote latency", () => {
  const trial: Trial = {
    id: 1,
    scenario: "operator-click",
    timeoutMs: 900,
    elapsedMs: 850,
    acceptedMs: 42,
    instructions: 1,
    visibleMs: 182,
    feedbackMs: 400,
    requestMs: 400,
    modelRequests: 1,
    actions: [{ kind: "click", atMs: 50, ackMs: 230, observedMs: 180, verdict: "correct" }],
    operator: { submittedMs: 40, receiptMs: 231, status: "sent", captureMs: 350 },
    calls: [],
  };
  const input = series(trial);
  input.protocol = "single";
  input.environment.boundary = "pi-request";
  const score = () => summarize(parseSeries(input));
  const sample = score();
  assert.equal(sample.groups[0]?.firstRequestWithResult, 1);
  assert.equal(sample.groups[0]?.verifiedAfterSend, 1);
  assert.equal(sample.groups[0]?.calls, 0);
  assert.equal(sample.groups[0]?.latencyTargets.actionableToClickMs?.status, "incomplete");
  assert.equal(sample.groups[0]?.latencyTargets.driverReceiptToFeedbackMs?.status, "incomplete");
  const times = sample.results[0]?.times;
  assert.equal(times?.submissionToTargetMs, 180);
  assert.equal(times?.driverReceiptToRequestMs, 170);
  assert.equal(times?.driverReceiptToCaptureMs, 120);
  assert.equal(times?.captureToRequestMs, 50);
  assert.equal(times?.actionableToClickMs, undefined);
  trial.requestMs = 32;
  assert.throws(score);
  trial.modelRequests = 2;
  assert.equal(score().groups[0]?.firstRequestWithResult, 0);
  assert.equal(score().groups[0]?.successes, 1);
  const { operator } = trial;
  assert(operator);
  operator.captureMs = 90;
  assert.throws(score);
  operator.captureMs = 350;
  operator.status = "unknown";
  assert.equal(score().results[0]?.outcome, "incomplete");
  operator.status = "sent";
  trial.actions.push({ kind: "click", atMs: 300, ackMs: 380, observedMs: 340, verdict: "duplicate" });
  assert.equal(score().results[0]?.outcome, "duplicate");
  trial.actions.pop();
  delete trial.actions[0]?.observedMs;
  assert.equal(score().results[0]?.outcome, "incomplete");
  trial.actions[0]!.observedMs = 180;
  delete trial.feedbackMs;
  assert.equal(score().results[0]?.outcome, "incomplete");
  trial.calls = plan().calls;
  assert.throws(score);
  trial.calls = [];
  delete trial.operator;
  assert.throws(score);
});

test("a sent plan needs both target events, ordered receipts and a matching returned frame", () => {
  const trial = plan();
  const [move, click] = trial.actions;
  const call = trial.calls[0];
  assert(call && move && click);
  Object.assign(call, { statuses: ["sent", "sent"], confirmed: false, verificationPending: true });
  const read = () => summarize(parseSeries(series(trial)));
  assert.equal(read().results[0]?.outcome, "incomplete");
  click.observedMs = 94;
  assert.equal(read().results[0]?.outcome, "incomplete");
  move.observedMs = 37;
  const ok = read();
  assert.equal(ok.groups[0]?.verifiedAfterSend, 1);
  assert.equal(ok.results[0]?.times.actionableToClickMs, 94);
  assert.equal(ok.results[0]?.times.clickDispatchMs, 88);
  assert.equal(ok.results[0]?.times.dispatchToTargetMs, 6);
  assert.equal(ok.results[0]?.times.targetToFeedbackMs, 36);
  assert.equal(ok.results[0]?.times.feedbackRelativeToReceiptMs, 30);
  assert.equal(ok.results[0]?.times.driverReceiptToFeedbackMs, 30);
  click.observedMs = 97;
  assert.throws(read);
  click.observedMs = 94;
  call.confirmed = true;
  assert.throws(read);
  call.confirmed = false;
  call.verificationPending = false;
  assert.throws(read);
  call.verificationPending = true;
  call.statuses = ["matched", "sent"];
  assert.equal(read().results[0]?.outcome, "incomplete");
  call.statuses = ["sent", "sent"];
  delete trial.feedbackMs;
  assert.equal(read().results[0]?.outcome, "incomplete");
});

test("lead and overlap use measured IPC boundaries", () => {
  const early = plan();
  const serial = plan();
  serial.id = 2;
  const move = serial.actions[0];
  assert(move);
  move.atMs = 51;
  const { results, groups } = summarize(parseSeries(series(early, serial)));
  assert.equal(results[0]?.times.leadMs, 26);
  assert.equal(results[0]?.times.overlapMs, 21);
  assert.equal(results[0]?.times.frameToClickMs, 78);
  assert.equal(results[0]?.times.revealToClickMs, 88);
  assert.equal(results[0]?.times.driverReceiptToFeedbackMs, 30);
  assert.equal(groups[0]?.latencyMs.revealToClickMs?.p95, 88);
  assert.equal(results[1]?.times.overlapMs, 0);
  assert.equal(groups[0]?.overlapped, 1);
  assert.equal(groups[0]?.latencyMs.visibleMs?.p95, 96);
  assert.equal(groups[0]?.latencyMs.receiptMs?.p50, 102);
  assert.equal(stats(Array.from({ length: 20 }, (_, i) => i + 1)).p95, 19);
  assert.equal(stats([]).p50, null);
});

test("paired success rates flag a regression and unequal or absent samples", () => {
  const good = summarize(series(plan())).groups;
  const bad = summarize(series({ ...plan(), error: "transport" })).groups;
  const pair = compareSuccessRates(good, bad);
  assert.equal(pair.find((g) => g.scenario === "move-click")?.status, "missed");
  assert.equal(pair.find((g) => g.scenario === "click")?.status, "incomplete");
  assert.equal(pair.length, scenarios.length - 2);
  const extra = summarize(series(plan(), { ...plan(), id: 2 })).groups;
  assert(compareSuccessRates(good, extra).every((g) => g.status === "incomplete"));
});

test("latency budgets include exact boundaries and reject missing or late observations", () => {
  const limits = { p50: 50, p95: 100 };
  assert.equal(latencyTarget(stats([50, 100]), 2, limits).status, "met");
  assert.equal(latencyTarget(stats([50, 101]), 2, limits).status, "missed");
  assert.equal(latencyTarget(stats([51, 100]), 2, limits).status, "missed");
  assert.equal(latencyTarget(stats([50]), 2, limits).status, "incomplete");
  assert.equal(latencyTarget(stats([]), 0, limits).status, "incomplete");
  assert.equal(latencyTarget(undefined, 1, limits).status, "incomplete");
  assert.equal(latencyTarget(stats([...Array(20).fill(20), 101]), 21, { max: 100 }).status, "missed");
  const slow = plan();
  slow.timeoutMs = 1000;
  slow.elapsedMs = 700;
  Object.assign(slow.actions[1]!, { atMs: 501, ackMs: 541 });
  slow.calls[0]!.receiptMs = 550;
  slow.visibleMs = 510;
  slow.feedbackMs = 566;
  const report = summarize(parseSeries(series(slow)));
  assert.equal(report.results[0]?.passed, true);
  assert.equal(report.groups[0]?.latencyTargets.actionableToClickMs?.status, "missed");
  assert.equal(report.groups[0]?.latencyTargets.driverReceiptToFeedbackMs?.status, "met");
});

test("partial generation while moving does not count as a completed second step", () => {
  const t = plan();
  const call = t.calls[0];
  assert(call);
  Object.assign(call, { firstStepMs: 22, argumentDeltasMs: [20, 22, 24, 27, 42, 80, 83], nextStepMs: 83, doneMs: 84 });
  const result = summarize(parseSeries(series(t)));
  assert.equal(result.results[0]?.deltasDuringInput, 2);
  assert.equal(result.groups[0]?.withDeltaTimestamps, 1);
  assert.equal(result.groups[0]?.receivedDeltasDuringInput, 1);
  assert.equal(result.groups[0]?.overlapped, 0);
  assert.equal(result.results[0]?.nextStepDuringInput, false);
  assert.equal(summarize(series(plan())).groups[0]?.withDeltaTimestamps, 0);
});

test("native pointing requires actual ordered hover observations and measured deltas", () => {
  const t = plan();
  t.scenario = "point";
  t.targets = 2;
  delete t.visibleMs;
  delete t.feedbackMs;
  t.actions[0]!.observedMs = 60;
  t.actions[1] = { kind: "pointer_move", atMs: 88, observedMs: 90, ackMs: 100, verdict: "correct" };
  Object.assign(t.calls[0]!, {
    firstStepMs: 23,
    argumentDeltasMs: [20, 23, 37, 45],
    statuses: ["sent", "sent"],
    confirmed: false,
    verificationPending: true,
  });
  const input = series(t);
  input.environment.boundary = "pi-request";
  const read = () => summarize(parseSeries(input));
  const result = read().results[0]!;
  assert.equal(result.passed, true);
  assert.equal(result.nextStepDuringInput, true);
  assert.equal(result.times.argumentSpanMs, 25);
  assert.equal(result.times.lastDeltaToDoneMs, 5);
  const locator = t.calls[0]!;
  locator.stream = { encoding: "xy-lines", bytes: 15 };
  assert.deepEqual(read().groups[0]?.streams, [{ encoding: "xy-lines", bytes: stats([15]) }]);
  locator.stream = { encoding: "path", bytes: 15 };
  assert.throws(read);
  delete locator.stream;
  assert.equal(result.deltasDuringInput, 2);
  assert.equal(result.times.lastHoverMs, 90);
  assert.deepEqual(read().groups[0]?.latencyTargets, {});
  assert.deepEqual(read().groups[0]?.pointTiming, {
    dispatchToHoverMs: stats([36, 2]),
    hoverToReceiptMs: stats([20, 10]),
    hoverIntervalMs: stats([30]),
    byDispatch: 0,
    duringInput: 1,
    atOrAfterReceipt: 0,
    finalOnly: 0,
    consecutiveOverlaps: 0,
  });
  // A terminal response can supply the last point without a text
  // delivery. Its timestamp alone is not a streamed successor.
  t.calls[0]!.nextStepMs = t.calls[0]!.doneMs!;
  const finalOnly = read();
  assert.equal(finalOnly.results[0]?.passed, true);
  assert.equal(finalOnly.groups[0]?.pointTiming?.finalOnly, 1);
  assert.equal(finalOnly.groups[0]?.overlapped, 0);
  t.calls[0]!.nextStepMs = 45;
  t.actions[0]!.observedMs = 81;
  assert.equal(read().results[0]!.passed, false);
  assert.equal(read().groups[0]?.pointTiming, undefined);
  t.actions[0]!.observedMs = 60;
  t.targets = 3;
  assert.equal(read().results[0]!.passed, false);
  t.targets = 2;
  t.calls[0]!.argumentDeltasMs = [20, 23, 37];
  assert.equal(read().results[0]!.passed, false);
  t.calls[0]!.argumentDeltasMs = [20, 23, 37, 45];
  delete t.actions[1]!.observedMs;
  assert.equal(read().results[0]!.passed, false);
  t.visibleMs = 95;
  assert.throws(read);
});

test("pointing counts only new protected captures tied to each driver anchor", () => {
  const t = plan();
  t.scenario = "point";
  t.targets = 2;
  delete t.visibleMs;
  delete t.feedbackMs;
  t.actions[0]!.observedMs = 60;
  t.actions[1] = { kind: "pointer_move", atMs: 88, observedMs: 90, ackMs: 100, verdict: "correct" };
  Object.assign(t.calls[0]!, {
    firstStepMs: 23,
    argumentDeltasMs: [20, 23, 37, 45],
    statuses: ["sent", "sent"],
    confirmed: false,
    verificationPending: true,
  });
  const first = { frameSeq: 3, anchorSeq: 3, startMs: 0, endMs: 1, acquireUs: 300, encodeUs: 400 };
  const next = { frameSeq: 5, anchorSeq: 5, startMs: 81, endMs: 87, acquireUs: 4400, encodeUs: 500, reusedJpeg: true };
  t.pointView = { initialMs: 1, firstRequestMs: 3, moveFrames: [first, next] };
  const input = series(t);
  input.environment.boundary = "pi-request";
  const read = () => summarize(parseSeries(input)).groups[0]?.pointTiming?.followFrames;
  assert.throws(read);
  input.environment.driver = "native";
  assert.deepEqual(read(), {
    count: 1,
    encodingReported: 1,
    jpegHits: 1,
    captureMs: stats([6]),
    acquireMs: stats([4.4]),
    encodeMs: stats([0.5]),
  });
  const valid = { ...next };
  for (const change of [
    { anchorSeq: 4 },
    { anchorSeq: 3, frameSeq: 3 },
    { startMs: 79 },
    { endMs: 89 },
    { encodeUs: 2000 },
    { acquireUs: -1 },
    { reusedJpeg: "yes" },
  ]) {
    Object.assign(next, change);
    assert.throws(read);
    Object.assign(next, valid);
  }
  delete t.pointView.moveFrames![1]!.reusedJpeg;
  assert.equal(read()?.encodingReported, 0);
  t.pointView.moveFrames = [first];
  assert.throws(read);
  delete t.pointView.moveFrames;
  assert.equal(read(), undefined);
});

test("pointing measures only the protected view selected before the first model request", () => {
  const t = plan();
  const input = series(t);
  input.environment.boundary = "pi-request";
  const read = () => summarize(parseSeries(input)).results[0]!.times;
  t.pointView = { initialMs: 1, firstRequestMs: 3 };
  assert.throws(read);
  t.scenario = "point";
  t.targets = 2;
  delete t.visibleMs;
  delete t.feedbackMs;
  t.actions[0]!.observedMs = 60;
  t.actions[1] = { kind: "pointer_move", atMs: 88, observedMs: 90, ackMs: 100, verdict: "correct" };
  assert.equal(read().openingViewToRequestMs, 2);
  assert.equal(read().recheckMs, undefined);
  t.requestMs = 10;
  t.pointView = { initialMs: 1, recheck: { startMs: 5, endMs: 7 }, firstRequestMs: 8 };
  const times = read();
  assert.equal(times.initialFrameMs, 1);
  assert.equal(times.frameToRecheckMs, 4);
  assert.equal(times.recheckMs, 2);
  assert.equal(times.openingViewToRequestMs, 1);
  assert.equal(times.openingViewToLastHoverMs, 83);
  assert.equal(times.firstToLastHoverMs, 30);
  for (const [startMs, endMs] of [
    [0, 7],
    [6, 5],
    [5, 9],
    [1, 1],
  ] as const) {
    t.pointView.recheck = { startMs, endMs };
    assert.throws(read);
  }
  t.pointView.recheck = { startMs: 5, endMs: 7 };
  t.pointView.firstRequestMs = 11;
  assert.throws(read);
  delete t.requestMs;
  assert.throws(read);
});

test("operator lists require an independently observed hover and a post-receipt capture and lookup for every successor", () => {
  const t: Trial = {
    id: 1,
    scenario: "operator-point",
    targets: 2,
    timeoutMs: 600,
    elapsedMs: 300,
    acceptedMs: 18,
    requestMs: 220,
    modelRequests: 1,
    instructions: 1,
    calls: [],
    actions: [
      { kind: "pointer_move", atMs: 30, observedMs: 71, ackMs: 75, verdict: "correct" },
      { kind: "pointer_move", atMs: 119, observedMs: 180, ackMs: 183, verdict: "correct" },
    ],
    operatorPoints: {
      submittedMs: 16,
      receiptMs: 184,
      samples: [
        { captureMs: 1, capturedMs: 15, lookupMs: 17, locatedMs: 26, status: "confirmed" },
        { captureMs: 76, capturedMs: 110, lookupMs: 77, locatedMs: 91, status: "sent" },
      ],
    },
  };
  const input = series(t);
  Object.assign(input.environment, { boundary: "pi-request", provider: "real", driver: "native" });
  const score = () => summarize(parseSeries(input));
  const result = score();
  const group = result.groups[0]!;
  assert.equal(group.successes, 1);
  assert.equal(group.verifiedAfterSend, 1);
  assert.equal(group.overlapped, 0);
  assert.equal(group.operatorTiming?.hoverIntervalMs.p50, 109);
  assert.equal(group.operatorTiming?.receiptToDispatchMs.p50, 44);
  assert.equal(group.pointTiming, undefined);
  assert.equal(result.results[0]?.times.firstToLastHoverMs, 109);
  assert.equal(result.results[0]?.times.receiptToRequestMs, 36);
  assert.equal(result.results[0]?.pointProgress, undefined);
  for (const change of [{ captureMs: 75 }, { lookupMs: 70 }, { capturedMs: 120 }, { locatedMs: 121 }]) {
    const previous = t.operatorPoints!.samples[1]!;
    t.operatorPoints!.samples[1] = { ...previous, ...change };
    assert.throws(score);
    t.operatorPoints!.samples[1] = previous;
  }
  t.requestMs = 181;
  assert.throws(score);
  t.requestMs = 220;
  t.calls = plan().calls;
  assert.throws(score);
  t.calls = [];
  t.operatorPoints!.samples[1]!.status = "unknown";
  assert.equal(score().groups[0]?.successes, 0);
  t.operatorPoints!.samples[1]!.status = "sent";
  t.actions[1]!.observedMs = 184;
  assert.throws(score);
  delete t.actions[1]!.observedMs;
  assert.equal(score().groups[0]?.successes, 0);
  t.actions.pop();
  assert.throws(score);
  t.operatorPoints!.samples.pop();
  assert.equal(score().groups[0]?.successes, 0);
});

test("approved grid steps bridge delayed lines but rechecking a planned cell never earns streaming credit", () => {
  const t = plan();
  delete t.visibleMs;
  delete t.feedbackMs;
  t.scenario = "point";
  t.targets = 4;
  t.modelRequests = 3;
  const batches = [
    { submittedMs: 15, receiptMs: 22, steps: 1, lead: true },
    { submittedMs: 24, receiptMs: 43, steps: 1, lead: true },
    { submittedMs: 51, receiptMs: 78, steps: 2, lead: false },
  ];
  t.pointView = {
    initialMs: 1,
    firstRequestMs: 3,
    plannerGrid: { readyMs: 12, matched: true, authorized: true, batches },
  };
  t.actions = [16, 25, 52, 65].map((atMs, i) => ({
    kind: "pointer_move",
    verdict: "correct",
    atMs,
    observedMs: atMs + 1,
    ackMs: [21, 42, 64, 77][i]!,
  }));
  Object.assign(t.calls[0]!, {
    toolStartMs: 13,
    submittedMs: 15,
    firstStepMs: 23,
    nextStepMs: 31,
    stepReadyMs: [23, 31, 35, 50],
    argumentDeltasMs: [20, 23, 31, 35],
    stream: { encoding: "grid-label", bytes: 37 },
    completedSteps: 4,
    statuses: ["sent", "sent", "sent", "sent"],
    confirmed: false,
    verificationPending: true,
  });
  const input = series(t);
  Object.assign(input.environment, { boundary: "pi-request", provider: "real", driver: "native" });
  const read = () => summarize(parseSeries(input));
  const report = read();
  const group = report.groups[0]!;
  assert.equal(report.results[0]?.passed, true);
  assert.equal(group.plannerGridLeads, 2);
  assert.equal(group.transitions?.readyByReceipt, 3);
  assert.equal(group.transitions?.gridLocatorReadyByReceipt, 2);
  assert.equal(group.transitions?.stepWaitMs.max, 0);
  assert.equal(group.gridVerificationsDuringInput, 1);
  assert.equal(group.movesWithLaterVerifications, 1);
  assert.equal(report.results[0]?.pointProgress?.[1]?.laterVerifications, 1);
  assert.equal(report.results[0]?.pointProgress?.[1]?.laterPoints, 0);
  assert.equal(group.withLaterPointDuringMovement, 0);
  assert.equal(group.movesWithLaterPoints, 0);
  assert.equal(group.pointTiming?.consecutiveOverlaps, 0);
  assert.equal(group.overlapped, 0);
  assert.equal(group.dispatchedBeforeLocator, 1);
  assert.equal(report.results[0]?.times.dispatchLeadOverLocatorMs, 7);
  const view = t.pointView;
  const grid = view.plannerGrid!;
  for (const change of [{ matched: false }, { authorized: false }, { readyMs: 14 }, { readyMs: 8 }, { batches: [] }]) {
    Object.assign(view, { plannerGrid: { ...grid, ...change } });
    assert.throws(read);
  }
  view.plannerGrid = grid;
  for (const [index, change] of [
    [0, { submittedMs: 14 }],
    [0, { receiptMs: 19 }],
    [1, { submittedMs: 21 }],
    [1, { receiptMs: 41 }],
    [1, { lead: false }],
    [2, { submittedMs: 48 }],
    [2, { lead: true }],
    [2, { steps: 1 }],
  ] as const) {
    grid.batches = batches.map((b, i) => (i === index ? { ...b, ...change } : b));
    assert.throws(read);
  }
  grid.batches = batches;
  t.calls[0]!.stream!.encoding = "xy-lines";
  assert.throws(read);
  t.calls[0]!.stream!.encoding = "grid-label";
  view.plannerPoint = { readyMs: 12, matched: true, authorized: true, submittedSteps: 1 };
  assert.throws(read);
  delete view.plannerPoint;
  input.environment.driver = "simulated";
  assert.throws(read);
});

test("only a verified planner point can precede the independent list without changing its timestamps", () => {
  const t = plan();
  delete t.visibleMs;
  delete t.feedbackMs;
  t.scenario = "point";
  t.targets = 3;
  t.modelRequests = 2;
  t.pointView = {
    initialMs: 1,
    firstRequestMs: 3,
    plannerPoint: { readyMs: 12, matched: true, authorized: true, submittedSteps: 1 },
  };
  t.actions = [
    { kind: "pointer_move", atMs: 16, observedMs: 19, ackMs: 28, verdict: "correct" },
    { kind: "pointer_move", atMs: 33, observedMs: 35, ackMs: 42, verdict: "correct" },
    { kind: "pointer_move", atMs: 51, observedMs: 54, ackMs: 58, verdict: "correct" },
  ];
  Object.assign(t.calls[0]!, {
    toolStartMs: 13,
    submittedMs: 15,
    firstStepMs: 23,
    nextStepMs: 31,
    stepReadyMs: [23, 31, 38],
    argumentDeltasMs: [20, 23, 31, 38],
    stream: { encoding: "grid-label", bytes: 37 },
    completedSteps: 3,
    statuses: ["sent", "sent", "sent"],
    confirmed: false,
    verificationPending: true,
  });
  const input = series(t);
  Object.assign(input.environment, { boundary: "pi-request", provider: "real", driver: "native" });
  const read = () => summarize(parseSeries(input));
  const result = read();
  assert.equal(result.results[0]?.passed, true);
  assert.equal(result.results[0]?.times.firstStepToDispatchMs, undefined);
  assert.equal(result.results[0]?.times.dispatchLeadOverLocatorMs, 7);
  assert.equal(result.results[0]?.times.plannerToSubmissionMs, 3);
  assert.equal(result.results[0]?.times.requestToFirstDeltaMs, 17);
  assert.equal(result.groups[0]?.dispatchedBeforeLocator, 1);
  assert.equal(result.results[0]?.pointProgress?.[0]?.laterPoints, 0);
  assert.equal(result.groups[0]?.pointTiming?.consecutiveOverlaps, 0);
  assert.equal(result.groups[0]?.overlapped, 0);
  // The Host may receive the approved first step before the locator line,
  // yet dispatch the driver at or after the line. Neither earns a lead.
  const firstAction = t.actions[0]!;
  const original = { ...firstAction };
  for (const atMs of [23, 24]) {
    Object.assign(firstAction, { atMs, observedMs: atMs + 1 });
    const caughtUp = read();
    assert.equal(caughtUp.results[0]?.passed, true);
    assert.equal(caughtUp.results[0]?.times.dispatchLeadOverLocatorMs, undefined);
    assert.equal(caughtUp.groups[0]?.dispatchedBeforeLocator, 0);
    assert.equal(caughtUp.results[0]?.times.plannerToSubmissionMs, 3);
  }
  t.calls[0]!.submittedMs = 23;
  assert.throws(read);
  t.calls[0]!.submittedMs = 15;
  Object.assign(firstAction, original);
  const view = t.pointView;
  const point = view.plannerPoint!;
  for (const change of [
    { readyMs: 2 },
    { readyMs: 14 },
    { authorized: false },
    { matched: false },
    { submittedSteps: 2 },
    { authorized: undefined },
  ]) {
    Object.assign(view, { plannerPoint: { ...point, ...change } });
    assert.throws(read);
  }
  delete view.plannerPoint;
  assert.throws(read);
  view.plannerPoint = point;
  const c = t.calls[0]!;
  for (const change of [
    { toolStartMs: undefined },
    { submittedMs: undefined },
    { submittedMs: 17 },
    { stepReadyMs: [23, 31] },
    { stream: { encoding: "json-lines", bytes: 23 } },
  ]) {
    t.calls[0] = { ...c };
    Object.assign(t.calls[0], change);
    assert.throws(read);
  }
  t.calls[0] = c;
  t.modelRequests = 1;
  assert.throws(read);
  t.modelRequests = 2;
  input.environment.driver = "simulated";
  assert.throws(read);
  input.environment.driver = "native";
  t.actions[1]!.atMs = 29;
  assert.equal(read().results[0]?.passed, false);
  t.actions[1]!.atMs = 33;
  t.actions[2]!.atMs = 47;
  assert.equal(read().results[0]?.passed, false);
  t.scenario = "move-click";
  assert.throws(read);
});

test("a streamed pointing prefix needs its own coordinates, ordered acknowledgements and a sealed last move", () => {
  const t = plan();
  t.scenario = "point";
  t.targets = 4;
  delete t.visibleMs;
  delete t.feedbackMs;
  t.actions = [
    [24, 29, 32],
    [34, 39, 44],
    [46, 49, 53],
    [56, 60, 64],
  ].map(([atMs, observedMs, ackMs]) => ({
    kind: "pointer_move",
    verdict: "correct",
    atMs: atMs!,
    observedMs: observedMs!,
    ackMs: ackMs!,
  }));
  const call = t.calls[0]!;
  Object.assign(call, {
    argumentDeltasMs: [20, 23, 25, 30, 37, 40, 43, 47, 48],
    firstStepMs: 23,
    nextStepMs: 30,
    stepReadyMs: [23, 30, 40, 48],
    doneMs: 55,
    completedSteps: 4,
    statuses: ["sent", "sent", "sent", "sent"],
    confirmed: false,
    verificationPending: true,
  });
  const input = series(t);
  input.environment.boundary = "pi-request";
  const read = () => summarize(parseSeries(input));
  const result = read();
  assert.equal(result.results[0]?.passed, true);
  assert.deepEqual(result.results[0]?.pointProgress, [
    { input: 1, beforeCompletion: true, deltas: 2, laterPoints: 1 },
    { input: 2, beforeCompletion: true, deltas: 3, laterPoints: 1 },
    { input: 3, beforeCompletion: true, deltas: 2, laterPoints: 1 },
    { input: 4, beforeCompletion: false, deltas: 0, laterPoints: 0 },
  ]);
  const group = result.groups[0]!;
  assert.equal(group.movesWithLaterPoints, 3);
  assert.equal(group.startedMultipleMovesBeforeCompletion, 1);
  assert.equal(group.withLaterPointDuringMovement, 1);
  assert.equal(group.movesWithDeltas, 3);
  assert.equal(group.movesBeforeCompletion, 3);
  assert.equal(group.pointTiming?.duringInput, 3);
  assert.equal(group.pointTiming?.consecutiveOverlaps, 1);
  assert.deepEqual(group.pointTiming?.hoverIntervalMs, stats([10, 10, 11]));
  // A buffered successor and an exact tie at the receipt do not
  // qualify, even when a later point is delivered during the move.
  const deltas = call.argumentDeltasMs!;
  call.argumentDeltasMs = [20, 23, 24, 30, 44, 48];
  call.nextStepMs = 24;
  call.stepReadyMs = [23, 24, 44, 48];
  const tied = read().groups[0]!;
  assert.equal(tied.pointTiming?.byDispatch, 1);
  assert.equal(tied.pointTiming?.atOrAfterReceipt, 1);
  assert.equal(tied.pointTiming?.duringInput, 1);
  assert.equal(tied.pointTiming?.consecutiveOverlaps, 0);
  assert.equal(tied.overlapped, 0);
  call.stepReadyMs = [23, 24, 30, 48];
  const buffered = read().groups[0]!;
  assert.equal(buffered.movesWithLaterPoints, 2);
  assert.equal(buffered.pointTiming?.duringInput, 1);
  assert.equal(buffered.pointTiming?.byDispatch, 2);
  call.argumentDeltasMs = deltas;
  call.nextStepMs = 30;
  call.stepReadyMs = [23, 30, 40, 48];
  assert.equal(group.transitions?.count, 3);
  assert.equal(group.transitions?.readyByReceipt, 3);
  assert.equal(group.transitions?.stepWaitMs.max, 0);
  assert.deepEqual(result.results[0]?.transitions?.at(-1), {
    input: 4,
    readyByReceipt: true,
    stepWaitMs: 0,
    confirmationWaitMs: 2,
    readyToDispatchMs: 1,
    receiptToDispatchMs: 3,
  });
  call.toolStartMs = 23.25;
  call.submittedMs = 23.5;
  assert.equal(read().results[0]?.pointsBeforeToolStart, 1);
  assert.equal(read().groups[0]?.readyBeforeToolStart, 1);
  assert.equal(read().results[0]?.times.submissionToFirstHoverMs, 5.5);
  call.submittedMs = 22;
  assert.throws(read);
  call.submittedMs = 25;
  assert.throws(read);
  delete call.submittedMs;
  assert.throws(read);
  delete call.toolStartMs;
  call.stepReadyMs = [23, 30, 40, 55];
  assert.equal(read().groups[0]?.movesWithLaterPoints, 2);
  t.actions[3]!.atMs = 54;
  assert.equal(read().results[0]?.passed, false);
  t.actions[3]!.atMs = 56;
  t.actions[1]!.atMs = 31;
  assert.equal(read().results[0]?.passed, false);
  t.actions[1]!.atMs = 34;
  call.stepReadyMs = [23, 30, 47, 48];
  assert.equal(read().results[0]?.passed, false);
  call.stepReadyMs = [23, 30, 40];
  assert.equal(read().results[0]?.passed, false);
  for (const ready of [
    [23, 30, 40, 47, 48],
    [23, 30, 41, 48],
    [23, 30, 40, 37],
    [23, 25, 40, 48],
    [23, 30, 55, 55],
  ]) {
    call.stepReadyMs = ready;
    assert.throws(read);
  }
  call.stepReadyMs = [23, 30, 30, 55];
  assert.equal(read().groups[0]?.movesWithLaterPoints, 1);
  delete call.stepReadyMs;
  assert.equal(read().results[0]?.passed, false);
  const other = plan();
  other.calls[0]!.stepReadyMs = [20, 45];
  assert.throws(() => parseSeries(series(other)));
});

function twoClickTrial() {
  const t = plan();
  t.scenario = "click-wait-click";
  t.actions[0] = { kind: "click", atMs: 52, ackMs: 65, observedMs: 54, verdict: "correct" };
  t.actions[1]!.observedMs = 93;
  t.actionableMs = 84;
  t.modelRequests = 3;
  t.preparation = { imageMs: 55, requestMs: 56, doneMs: 74, readyMs: 75 };
  Object.assign(t.calls[0]!, {
    submittedMs: 51,
    completedSteps: 3,
    statuses: ["sent", "matched", "sent"],
    confirmed: false,
    verificationPending: true,
  });
  const input = series(t);
  input.environment.boundary = "pi-request";
  return { t, input };
}

test("separates native startup, argument generation, dispatch, activation and completion", () => {
  const { t, input } = twoClickTrial();
  t.requestMs = 10;
  const timings = () => summarize(parseSeries(input)).results[0]!.times;
  const times = timings();
  assert.equal(times.instructionToRequestMs, 10);
  assert.equal(times.requestToFirstDeltaMs, 10);
  assert.equal(times.firstDeltaToSubmissionMs, 31);
  assert.equal(times.firstSubmissionToDispatchMs, 1);
  assert.equal(times.firstDispatchToTargetMs, 2);
  assert.equal(times.firstTargetMs, 54);
  assert.equal(times.firstTargetToEnabledMs, 30);
  assert.equal(times.enabledToDispatchMs, 4);
  assert.equal(times.actionableToClickMs, 9);
  assert.equal(times.visibleToEndMs, 54);
  assert.equal(times.instructionToEndMs, 150);
  assert.equal(times.planningFirstProgressMs, undefined);
  t.preparation = { phase: "planning", imageMs: 10, requestMs: 11, doneMs: 39, progressMs: [18, 30] };
  assert.equal(timings().planningFirstProgressMs, 7);
  delete t.calls[0]!.submittedMs;
  assert.equal(timings().firstDeltaToSubmissionMs, undefined);
  assert.equal(timings().firstSubmissionToDispatchMs, undefined);
  assert.equal(summarize(parseSeries(input)).results[0]?.passed, false);
});

test("a compact button plan expands only once after its last argument delta", () => {
  const { t, input } = twoClickTrial();
  const call = t.calls[0]!;
  const read = () => summarize(parseSeries(input));
  assert.equal(read().groups[0]?.approvedPairBytes, undefined);
  Object.assign(call, { toolStartMs: 50, argumentDeltasMs: [20, 33, 44], firstStepMs: 45, approvedPairBytes: 28 });
  assert.equal(read().results[0]?.passed, true);
  assert.deepEqual(read().groups[0]?.approvedPairBytes, stats([28]));
  assert.equal(read().results[0]?.nextStepDuringInput, false);
  for (const invalid of [
    { firstStepMs: 44 },
    { argumentDeltasMs: [20, 46] },
    { argumentDeltasMs: [] },
    { argumentDeltasMs: [33] },
    { toolStartMs: undefined },
    { approvedPairBytes: 20 },
  ]) {
    const copy = structuredClone(input);
    Object.assign(copy.trials[0]!.calls[0]!, invalid);
    assert.throws(() => parseSeries(copy));
  }
  const other = plan();
  other.calls[0] = call;
  assert.throws(() => parseSeries(series(other)));
});

test("Pi receives each changed click view independently of receipts and model requests", () => {
  const { t, input } = twoClickTrial();
  const [first, second] = t.actions;
  assert(first && second);
  first.piViewMs = 56;
  second.piViewMs = 114;
  const read = () => summarize(parseSeries(input));
  const run = read();
  assert.equal(run.results[0]?.times.firstReceiptToPiViewMs, 0);
  assert.equal(run.results[0]?.times.secondReceiptToPiViewMs, 14);
  assert.equal(run.results[0]?.times.driverReceiptToRequestMs, 30);
  assert.equal(run.groups[0]?.latencyTargets.driverReceiptToFeedbackMs?.status, "incomplete");
  delete second.piViewMs;
  assert.equal(read().groups[0]?.latencyMs.secondReceiptToPiViewMs?.samples, 0);
  second.piViewMs = 89;
  assert.throws(read);
  second.piViewMs = 114;
  delete first.observedMs;
  assert.throws(read);
  first.observedMs = 54;
  first.piViewMs = 120;
  assert.throws(read);
  first.piViewMs = 56;
  delete input.environment.boundary;
  assert.throws(read);
});

test("click sampling distinguishes driver hints, actual target events and delivery to Pi", () => {
  const { t, input } = twoClickTrial();
  const [first, second] = t.actions;
  assert(first && second);
  first.piViewMs = 56;
  first.clickCapture = { poseMs: 52, startMs: 53, endMs: 55 };
  second.piViewMs = 114;
  second.clickCapture = { startMs: 101, endMs: 110 };
  const read = () => summarize(parseSeries(input));
  const run = read();
  const times = run.results[0]!.times;
  assert.equal(times.firstPoseToCaptureMs, 1);
  assert.equal(times.firstCaptureMs, 2);
  assert.equal(times.firstCaptureToPiViewMs, 1);
  assert.equal(times.firstTargetToPiViewMs, 2);
  assert.equal(times.secondTargetToPiViewMs, 21);
  assert.equal(times.secondCaptureMs, 9);
  assert.equal(times.secondCaptureToPiViewMs, 4);
  assert.equal(run.groups[0]?.latencyMs.secondPoseToCaptureMs?.samples, 0);
  for (const candidate of [
    { poseMs: 51, startMs: 53, endMs: 55 },
    { poseMs: 54, startMs: 53, endMs: 55 },
    { startMs: 53, endMs: 53 },
    { startMs: 55, endMs: 54 },
    { startMs: 53, endMs: 57 },
  ]) {
    first.clickCapture = candidate;
    assert.throws(read);
  }
  delete first.clickCapture;
  second.clickCapture.poseMs = 101;
  assert.throws(read);
  delete second.clickCapture.poseMs;
  delete second.piViewMs;
  assert.throws(read);
});

function nativePair() {
  const { input: plan } = twoClickTrial();
  plan.environment.provider = "real";
  plan.environment.driver = "native";
  plan.pairing = { fixtureDigest: "a".repeat(64), start: "cold" };
  const single = structuredClone(plan);
  single.protocol = "single";
  const t = single.trials[0]!;
  delete t.preparation;
  t.calls = [
    { deltaMs: 20, doneMs: 50, submittedMs: 51, receiptMs: 66, confirmed: false, statuses: ["sent"] },
    { deltaMs: 79, doneMs: 86, submittedMs: 87, receiptMs: 102, confirmed: false, statuses: ["sent"] },
  ];
  t.actions[1]!.observedMs = 95;
  t.elapsedMs = 159;
  return { single, plan };
}

test("single calls require separate decisions, receipts and target observations", () => {
  const { single } = nativePair(),
    t = single.trials[0]!;
  const passes = () => summarize(parseSeries(single)).results[0]!.passed;
  assert(passes());
  t.calls[1]!.deltaMs = 65;
  assert(!passes());
  t.calls[1]!.deltaMs = 79;
  delete t.calls[1]!.submittedMs;
  assert(!passes());
  t.calls[1]!.submittedMs = 87;
  delete t.actions[0]!.observedMs;
  assert(!passes());
  t.preparation = { imageMs: 55, requestMs: 56 };
  assert.throws(passes);
});

test("matched native imports keep failures and compute signed differences by ID", () => {
  const { single, plan } = nativePair();
  function run(input: TraceSeries) {
    const trace = parseSeries(input);
    return { trace, ...summarize(trace) };
  }
  const compare = () => compareNativePairs([run(plan), run(single)]);
  const singleExtra = structuredClone(single.trials[0]!);
  singleExtra.id = 2;
  singleExtra.elapsedMs = 177;
  single.trials.push(singleExtra);
  assert.throws(compare, /Unpaired/);
  plan.trials.unshift({ ...structuredClone(plan.trials[0]!), id: 2, error: "stale_frame_nack" });
  const paired = compare();
  assert.equal(paired.bothPassed, 1);
  assert.equal(paired.singleOnly, 1);
  assert.equal(paired.successRate.status, "missed");
  assert.equal(paired.planMinusSingleMs.task.samples, 1);
  assert.equal(paired.planMinusSingleMs.task.p50, -9);
  assert.equal(paired.planMinusSingleMs.actionableToClick.p50, -2);
  assert.equal("driverReceiptToFeedback" in paired.planMinusSingleMs, false);
  plan.trials[0]!.id = 3;
  assert.throws(compare, /Mismatched native trials/);
  plan.trials[0]!.id = 2;
  plan.trials[1]!.timeoutMs++;
  assert.throws(compare, /Mismatched native trials/);
  plan.trials[1]!.timeoutMs--;
  plan.pairing!.start = "warm";
  assert.throws(compare, /fixture/);
  plan.pairing!.start = "cold";
  plan.pairing!.fixtureDigest = "b".repeat(64);
  assert.throws(compare, /fixture/);
  delete plan.pairing;
  assert.throws(compare, /fixture/);
  plan.environment.model = "another";
  assert.throws(compare, /environments/);
});

test("native comparisons require explicit opt-in and two matching imports", () => {
  const root = mkdtempSync(join(tmpdir(), "live-paired-"));
  try {
    const { single, plan } = nativePair();
    const files = [single, plan].flatMap((trace) => {
      const path = join(root, `${trace.protocol}.json`);
      writeFileSync(path, JSON.stringify(trace));
      return ["--import", path];
    });
    const ordinary = cli(root, ...files);
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.equal(JSON.parse(ordinary.stdout).pairedComparison, undefined);
    const paired = cli(root, ...files, "--paired");
    assert.equal(paired.status, 0, paired.stderr);
    assert.equal(JSON.parse(paired.stdout).pairedComparison.bothPassed, 1);
    assert.equal(cli(root, "--paired", ...files.slice(0, 2)).status, 2);
    assert.equal(cli(root, "--paired").status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native two-click preparation can finish in the wait without beating the first driver receipt", () => {
  const { t, input } = twoClickTrial();
  const read = () => summarize(parseSeries(input)).results[0]!;
  assert.equal(read().passed, true);
  assert.equal(read().startedDuringInput, true);
  assert.equal(read().readyBeforeEnabled, true);
  assert.equal(read().readyBeforeReceipt, false);
  assert.equal(read().times.driverOverlapMs, 9);
  assert.equal(read().times.firstTargetMs, 54);
  assert.equal(read().times.actionableToClickMs, 9);
  assert.equal(read().times.preparationLeadMs, 9);
  t.preparation!.readyMs = 70;
  assert.throws(read);
  t.preparation = { imageMs: 55, requestMs: 56, cancelledMs: 59 };
  assert.equal(read().times.driverOverlapMs, 3);
  assert.equal(read().readyBeforeEnabled, false);
  t.preparation = { imageMs: 55, requestMs: 56, doneMs: 62, readyMs: 63 };
  assert.equal(read().readyBeforeReceipt, true);
  t.calls[0]!.statuses = ["matched", "sent", "sent"];
  assert.equal(read().passed, false);
  t.calls[0]!.statuses = ["sent", "matched", "sent"];
  t.actionableMs = 90;
  assert.equal(read().passed, false);
  t.actionableMs = 80;
  delete t.actions[1]!.observedMs;
  assert.equal(read().passed, false);
});

test("preplanned model replies, concurrent work, fresh validation and a woken read have distinct clocks", () => {
  const { t, input } = twoClickTrial();
  t.requestMs = 10;
  const read = () => summarize(parseSeries(input));
  assert.equal("planningRequests" in read().groups[0]!, false);
  const initial = { phase: "planning" as const, imageMs: 10, requestMs: 11 };
  t.preparation = { ...initial, doneMs: 45, readyMs: 60, usedMs: 68 };
  const sample = read();
  assert.equal(sample.results[0]!.passed, true);
  const group = sample.groups[0]!;
  assert.equal(group.startedDuringInput, 0);
  assert.equal(group.readyBeforeReceipt, 0);
  assert.equal(group.planningRequests, 1);
  assert.equal(group.planningReturnedBeforeInput, 1);
  assert.equal(group.planningReturnedBeforeReceipt, 1);
  assert.equal(group.planningReadyBeforeReceipt, 1);
  assert.equal(group.planningReadyBeforeEnabled, 1);
  assert.equal(group.planningOverlappedInput, 0);
  assert.equal(group.planningUsed, 1);
  assert.equal(sample.results[0]!.times.planningRecheckMs, 15);
  t.preparation = { ...initial, doneMs: 62, readyMs: 74 };
  const concurrent = read().results[0]!;
  assert.equal(concurrent.times.planningOverlapMs, 10);
  assert.equal(concurrent.planningReturnedBeforeReceipt, true);
  assert.equal(concurrent.planningReadyBeforeReceipt, false);
  assert.equal(concurrent.planningOverlappedInput, true);
  assert.equal(concurrent.planningUsed, false);
  t.preparation = { ...initial, doneMs: 70, progressMs: [51, 52, 53, 57, 65, 67] };
  assert.equal(read().groups[0]!.receivedProgressDuringInput, 1);
  assert.equal(read().results[0]!.progressDuringInput, 2);
  t.preparation = { ...initial, doneMs: 70, progressMs: [52, 65] };
  assert.equal(read().groups[0]!.receivedProgressDuringInput, 0);
  t.preparation = { phase: "input", imageMs: 55, requestMs: 56, doneMs: 69, progressMs: [57, 65] };
  assert.equal(read().results[0]!.progressDuringInput, 1);
  t.preparation = { ...initial, doneMs: 70, progressMs: [53, 52] };
  assert.throws(read);
  t.preparation = { ...initial, doneMs: 40 };
  assert.equal(read().groups[0]!.planningUsed, 0);
  assert.equal(read().groups[0]!.planningReadyBeforeEnabled, 0);
  t.preparation = { ...initial, cancelledMs: 59 };
  assert.equal(read().groups[0]!.planningOverlappedInput, 0);
  for (const invalid of [
    { imageMs: 7 },
    { requestMs: 7 },
    { requestMs: 53 },
    { doneMs: 25, readyMs: 31 },
    { doneMs: 45, usedMs: 70 },
    { doneMs: 60, readyMs: 59 },
    { doneMs: 59, readyMs: 61, usedMs: 63 },
    { doneMs: 59, readyMs: 61, usedMs: 90 },
    { doneMs: 59, cancelledMs: 60 },
  ]) {
    t.preparation = { ...initial, ...invalid };
    assert.throws(read);
  }
  t.preparation = { ...initial, doneMs: 59, readyMs: 61, usedMs: 66 };
  delete t.actions[0]!.ackMs;
  assert.throws(read);
  delete t.preparation.usedMs;
  assert.equal(read().results[0]!.planningOverlappedInput, false);
  assert.equal(read().results[0]!.planningReadyBeforeReceipt, false);
  assert.equal(read().groups[0]!.planningReadyBeforeEnabled, 0);
});

test("active input separates an overlapping answer from aborted work or an unused hint", () => {
  const { t, input } = twoClickTrial();
  const read = () => summarize(parseSeries(input)).groups[0]!;
  const draft = { phase: "input" as const, imageMs: 54, requestMs: 56 };
  t.preparation = { ...draft, doneMs: 69, readyMs: 70, usedMs: 76 };
  const g = read();
  assert.equal(g.inputRequests, 1);
  assert.equal(g.inputOverlapped, 1);
  assert.equal(g.inputReturnedBeforeReceipt, 0);
  assert.equal(g.inputUsed, 1);
  assert.equal(g.readyBeforeEnabled, 1);
  assert.equal(g.planningRequests, undefined);
  t.preparation = { ...draft, doneMs: 61 };
  assert.equal(read().inputReturnedBeforeReceipt, 1);
  assert.equal(read().inputUsed, 0);
  t.preparation = { ...draft, cancelledMs: 60 };
  assert.equal(read().inputOverlapped, 0);
  assert.equal(read().inputUsed, 0);
  t.preparation = { ...draft, requestMs: 66, doneMs: 72 };
  assert.equal(read().inputOverlapped, 0);
  t.preparation = { ...draft, doneMs: 58, readyMs: 59, usedMs: 61 };
  assert.throws(read);
});

test("approved plan submission measures completed overlap, streamed progress and uptake independently", () => {
  const { t, input } = twoClickTrial();
  const read = () => summarize(parseSeries(input));
  t.requestMs = 10;
  const call = t.calls[0]!;
  call.toolStartMs = 50.1;
  const initial = { phase: "submission" as const, imageMs: 10, requestMs: 50.5 };
  t.preparation = { ...initial, doneMs: 73, readyMs: 75, usedMs: 80, progressMs: [51, 52, 53, 57, 65, 71] };
  const score = read(),
    g = score.groups[0]!,
    row = score.results[0]!;
  assert.equal(g.submissionRequests, 1);
  assert.equal(g.startedDuringInput, 0);
  assert.equal(g.submissionBeforeDriver, 1);
  assert.equal(g.submissionOverlappedInput, 1);
  assert.equal(g.submissionReturnedBeforeReceipt, 0);
  assert.equal(g.submissionReadyBeforeReceipt, 0);
  assert.equal(g.submissionReadyBeforeEnabled, 1);
  assert.equal(g.submissionUsed, 1);
  assert.equal(g.receivedProgressDuringInput, 1);
  assert.equal(row.times.submissionOverlapMs, 13);
  assert.equal(row.progressDuringInput, 2);
  assert.equal(row.times.submissionToReadMs, 5);
  t.preparation = { ...initial, doneMs: 59, readyMs: 60, progressMs: [] };
  assert.equal(read().groups[0]!.submissionReturnedBeforeReceipt, 1);
  assert.equal(read().groups[0]!.submissionReadyBeforeReceipt, 1);
  assert.equal(read().groups[0]!.submissionUsed, 0);
  assert.equal(read().groups[0]!.receivedProgressDuringInput, 0);
  t.preparation = { ...initial, requestMs: 53, doneMs: 70 };
  assert.equal(read().results[0]!.times.submissionOverlapMs, 12);
  assert.equal(read().groups[0]!.withProgressTimestamps, 0);
  t.preparation = { ...initial, doneMs: 51 };
  assert.equal(read().groups[0]!.submissionOverlappedInput, 0);
  t.preparation = { ...initial, cancelledMs: 63, progressMs: [55] };
  assert.equal(read().groups[0]!.submissionOverlappedInput, 0);
  assert.equal(read().groups[0]!.receivedProgressDuringInput, 1);
  for (const invalid of [
    { imageMs: 11 },
    { requestMs: 49 },
    { progressMs: [50] },
    { progressMs: [58, 57] },
    { progressMs: [60], doneMs: 59 },
    { progressMs: [61], cancelledMs: 57 },
    { doneMs: 51, readyMs: 52 },
    { doneMs: 60, readyMs: 62, usedMs: 63 },
  ]) {
    t.preparation = { ...initial, ...invalid };
    assert.throws(read);
  }
  t.preparation = { ...initial };
  delete call.submittedMs;
  assert.throws(read);
  call.submittedMs = 51;
  delete call.toolStartMs;
  assert.throws(read);
});

test("a local Pi request cannot satisfy the provider feedback latency target", () => {
  const input = series(plan());
  input.environment.boundary = "pi-request";
  const report = summarize(parseSeries(input));
  assert.equal(report.results[0]?.times.driverReceiptToRequestMs, 30);
  assert.equal(report.results[0]?.times.driverReceiptToFeedbackMs, undefined);
  assert.equal(report.groups[0]?.latencyTargets.driverReceiptToFeedbackMs?.status, "incomplete");
  assert.throws(() => parseSeries({ ...input, environment: { ...input.environment, boundary: "unrecognized" } }));
});

test("separates early observation from input and validates native submission order", () => {
  const t = plan();
  t.scenario = "wait-click";
  t.actions.shift();
  t.actionableMs = 83;
  const c = t.calls[0]!;
  Object.assign(c, {
    firstStepMs: 23,
    waitStartMs: 24,
    argumentDeltasMs: [20, 23, 24, 26, 27, 45],
    toolStartMs: 54,
    submittedMs: 62,
  });
  const report = summarize(parseSeries(series(t)));
  assert.equal(report.results[0]?.times.waitLeadMs, 21);
  assert.equal(report.results[0]?.times.toolStartToSubmissionMs, 8);
  assert.equal(report.results[0]?.deltasWhileWaiting, 2);
  assert.equal(report.groups[0]?.waitBeforeNextStep, 1);
  assert.equal(report.groups[0]?.receivedDeltasWhileWaiting, 1);
  assert.equal(report.groups[0]?.overlapped, 0);
  assert.equal(report.groups[0]?.receivedDeltasDuringInput, 0);
  c.waitStartMs = 22;
  assert.throws(() => parseSeries(series(t)));
  c.waitStartMs = 62;
  assert.equal(summarize(parseSeries(series(t))).groups[0]?.waitBeforeNextStep, 0);
  c.submittedMs = 89;
  assert.throws(() => parseSeries(series(t)));
  c.submittedMs = 53;
  assert.throws(() => parseSeries(series(t)));
});

test("a planned wait checks the enabled time and never counts as driver overlap", () => {
  const t = plan();
  t.scenario = "wait-click";
  t.actions.shift();
  t.actionableMs = 83;
  const result = summarize(parseSeries(series(t)));
  assert.equal(result.results[0]?.passed, true);
  assert.equal(result.results[0]?.times.actionableToClickMs, 5);
  assert.equal(result.groups[0]?.preplanned, 1);
  assert.equal(result.groups[0]?.overlapped, 0);
  t.actionableMs = 90;
  assert.equal(summarize(parseSeries(series(t))).results[0]?.passed, false);
  delete t.actionableMs;
  assert.equal(summarize(parseSeries(series(t))).results[0]?.passed, false);
});

test("feedback before click acknowledgement counts as zero, missing feedback is absent", () => {
  const before = { ...plan(), feedbackMs: 98 };
  const missing = { ...plan(), id: 2 };
  delete missing.feedbackMs;
  const { results, groups } = summarize(parseSeries(series(before, missing)));
  assert.equal(results[0]?.times.driverReceiptToFeedbackMs, 0);
  assert.equal(results[0]?.times.feedbackRelativeToReceiptMs, -2);
  assert.equal(results[0]?.times.targetToFeedbackMs, undefined);
  assert.equal(results[1]?.times.feedbackRelativeToReceiptMs, undefined);
  assert.equal(results[1]?.times.driverReceiptToFeedbackMs, undefined);
  assert.equal(groups[0]?.latencyMs.driverReceiptToFeedbackMs?.samples, 1);
  assert.equal(groups[0]?.latencyMs.driverReceiptToFeedbackMs?.p95, 0);
  assert.equal(groups[0]?.latencyTargets.driverReceiptToFeedbackMs?.status, "incomplete");
});

test("lost paint, duplicate input, wrong click and error count against success and never improve p95", () => {
  const lost = plan();
  delete lost.visibleMs;
  delete lost.feedbackMs;
  lost.id = 2;
  lost.elapsedMs = lost.timeoutMs;
  const repeated = plan();
  repeated.id = 3;
  repeated.actions.push({ kind: "click", atMs: 110, ackMs: 120, verdict: "duplicate" });
  const wrong = structuredClone(lost);
  wrong.id = 4;
  wrong.actions[1] = { kind: "click", atMs: 88, ackMs: 100, verdict: "wrong" };
  const rejected = plan();
  rejected.id = 5;
  rejected.error = "lost_transport";
  const run = summarize(parseSeries(series(plan(), lost, repeated, wrong, rejected)));
  assert.deepEqual(
    run.results.map((r) => r.outcome),
    ["success", "timeout", "duplicate", "wrong", "error"],
  );
  assert.equal(run.groups[0]?.successRate, 0.2);
  assert.equal(run.groups[0]?.duplicateActions, 1);
  assert.equal(run.groups[0]?.wrongClicks, 1);
  assert.equal(run.groups[0]?.latencyMs.visibleMs?.samples, 1);
});

test("target counts repeated actual input even if the pixel remains selected", async () => {
  const trial = plan();
  trial.actions = [];
  delete trial.visibleMs;
  const screen = new Screen(trial);
  screen.sessionId = "test";
  screen.reveal();
  const input = {
    action: "click",
    nx: 0.3,
    ny: 0.4,
    actorKind: "agent",
    targetId: target.id,
    sessionId: screen.sessionId,
    geometryEpoch: 1,
  };
  await screen.input(input);
  const first = trial.visibleMs;
  await screen.input(input);
  assert(first !== undefined);
  assert.equal(trial.visibleMs, first);
  assert.deepEqual(
    trial.actions.map((a) => a.verdict),
    ["correct", "duplicate"],
  );
});

test("reject contradictory, unscoped or mixed traces", () => {
  const t = plan();
  for (const bad of [
    series(),
    series(t, t),
    { ...series(t), environment: undefined },
    { ...series(t), protocol: "single" },
    { ...series(t), trials: [{ ...t, driver: "native" }] },
    { ...series(t), text: "private" },
    series({ ...t, elapsedMs: 40 }),
    series({ ...t, requestMs: -1 }),
    series({ ...t, acceptedMs: Infinity }),
    series({ ...t, visibleMs: 80 }),
    series({ ...t, cancelledMs: 42 }),
    series({ ...t, actionableMs: 10 }),
    series({ ...t, calls: [{ deltaMs: 20, firstStepMs: 51, nextStepMs: 50 }] }),
    series({ ...t, calls: [{ deltaMs: 20, argumentDeltasMs: [30, 25] }] }),
    series({ ...t, calls: [{ deltaMs: 20, argumentDeltasMs: [35], doneMs: 34 }] }),
    series({ ...t, calls: [{ deltaMs: 20, doneMs: 30, receiptMs: 25 }] }),
    series({ ...t, calls: [{ deltaMs: 20, confirmed: true }] }),
  ])
    assert.throws(() => parseSeries(bad));
});

test("plan wire emits a reversible first step by item_id and accepts only the matching call_id receipt", async () => {
  const t = plan();
  t.calls = [];
  let at = 20;
  const peer = new RealtimePeer(t, "plan", () => at);
  const sent: string[] = [];
  let receive: (data: Buffer) => void = () => assert.fail("missing listener");
  peer.attach({
    on: (_, handle) => {
      receive = handle;
    },
    send: (message) => sent.push(message),
    terminate: () => {},
  });
  peer.pixels = Buffer.alloc(10100, 255);
  peer.pixels[40 * 101 + 31] = 64;
  peer.text.push("Click left");
  const turn = await peer.begin("click");
  const item = JSON.parse(sent[1] ?? "").item;
  const first = JSON.parse(sent[2] ?? "");
  assert.equal(item.name, "computer_plan");
  assert.notEqual(item.id, item.call_id);
  assert.equal(first.type, "response.function_call_arguments.delta");
  assert.equal(first.item_id, item.id);
  assert.equal(first.call_id, undefined);
  assert.deepEqual(JSON.parse(`${first.delta.slice(0, -1)}]}`).steps, [{ kind: "pointer_move", nx: 0.3, ny: 0.4 }]);
  at = 45;
  turn.finish();
  const done = JSON.parse(sent[4] ?? "");
  assert.equal(done.call_id, item.call_id);
  assert.equal(done.arguments, first.delta + JSON.parse(sent[3] ?? "").delta);
  assert.equal(JSON.parse(done.arguments).steps[1].kind, "click");
  at = 110;
  const reply = (id: string, body: unknown) =>
    receive(
      Buffer.from(
        JSON.stringify({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: id, output: JSON.stringify(body) },
        }),
      ),
    );
  const results = ["pointer_move", "click"].map((kind) => ({ kind, status: "confirmed" }));
  reply(item.call_id, { completedSteps: 2, results, verificationPending: true });
  assert.equal(turn.call.confirmed, false);
  assert.deepEqual(turn.call.statuses, ["confirmed", "confirmed"]);
  assert.equal(turn.call.verificationPending, true);
  at = 200;
  const stopped = await peer.begin("click");
  stopped.finish();
  reply("call_1", {
    error: { completedSteps: 1, results: results.slice(0, 1), verificationPending: false, stopped: "stale_frame_nack" },
  });
  assert.equal(stopped.call.confirmed, false);
  assert.equal(stopped.call.error, "stale_frame_nack");
  reply(item.id, {});
  assert.equal(t.error, "unknown_call_id");
});

test("the compact scripted plan derives each point from pixels and counts the actual arguments", async () => {
  const t = plan();
  t.scenario = "move-move-click";
  t.calls = [];
  const peer = new RealtimePeer(t, "plan", () => 10, true);
  const sent: string[] = [];
  peer.attach({ on: () => {}, send: (s) => sent.push(s), terminate: () => {} });
  peer.pixels = Buffer.alloc(10100, 255);
  peer.pixels[40 * 101 + 31] = 64;
  peer.pixels[60 * 101 + 78] = 64;
  const turn = await peer.begin("pointer_move");
  turn.finish();
  const deltas = sent.map((s) => JSON.parse(s)).filter((m) => m.type === "response.function_call_arguments.delta");
  assert.equal(deltas.length, 3);
  const raw = deltas.map((d) => d.delta).join("");
  assert.deepEqual(JSON.parse(raw), { path: ["M770,600", "M300,400", "C300,400"] });
  assert.deepEqual(turn.call.stream, { encoding: "path", bytes: Buffer.byteLength(raw) });
});

function cli(tmp: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, "bench-computer-live.ts"), ...args], {
    cwd: join(import.meta.dirname, ".."),
    timeout: 150000,
    encoding: "utf8",
    env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
  });
}

test("scores consecutive streamed steps only when both land in the correct driver intervals", () => {
  const t = plan();
  t.scenario = "move-move-click";
  t.modelRequests = 2;
  t.actions[0]!.ackMs = 48;
  t.actions.splice(1, 0, { kind: "pointer_move", atMs: 50, ackMs: 82, verdict: "correct" });
  const call = t.calls[0]!;
  Object.assign(call, {
    firstStepMs: 20,
    nextStepMs: 45,
    argumentDeltasMs: [20, 45, 65],
    stepReadyMs: [20, 45, 65],
    doneMs: 72,
    statuses: ["confirmed", "confirmed", "confirmed"],
    completedSteps: 3,
  });
  const read = () => summarize(parseSeries(series(t)));
  assert.equal(read().results[0]?.passed, true);
  assert.equal(read().groups[0]?.consecutiveOverlaps, 1);
  const summary = read();
  assert.equal(summary.results[0]?.times.firstReceiptToSecondMoveMs, 2);
  const times = summary.results[0]!.times;
  assert.equal(times.requestToFirstDeltaMs, 17);
  assert.equal(times.firstDeltaToFirstStepMs, 0);
  assert.equal(times.firstToSecondStepMs, 25);
  assert.equal(times.argumentSpanMs, 45);
  assert.equal(times.lastDeltaToDoneMs, 7);
  assert.equal(times.requestToDoneMs, 69);
  assert.equal(summary.groups[0]?.streams, undefined);
  call.stream = { encoding: "path", bytes: 43 };
  assert.deepEqual(read().groups[0]?.streams, [{ encoding: "path", bytes: stats([43]) }]);
  call.stream = { encoding: "json-lines", bytes: 43 };
  assert.throws(read);
  call.stream = { encoding: "steps", bytes: 0 };
  assert.throws(read);
  call.stream = { encoding: "steps", bytes: 142 };
  call.argumentDeltasMs = [20, 45, 65, 69];
  assert.equal(read().results[0]?.times.lastDeltaToDoneMs, 3);
  assert.equal(read().results[0]?.times.argumentSpanMs, 49);
  delete call.stream;
  call.argumentDeltasMs = [20, 45, 65];
  assert.equal(summary.results[0]?.times.firstStepToDispatchMs, 4);
  assert.equal(summary.results[0]?.times.secondMoveReadyToDispatchMs, 2);
  assert.equal(summary.results[0]?.times.clickReadyToDispatchMs, 6);
  assert.deepEqual(summary.groups[0]?.stepArrivals, { byDispatch: 0, duringInput: 2, atOrAfterReceipt: 0 });
  assert.equal(summary.groups[0]?.bothMovesWithDeltas, 1);
  for (const at of [45, 65, 72]) {
    t.actions[1]!.atMs = at;
    const row = read();
    assert.equal(row.groups[0]?.consecutiveOverlaps, 0);
    assert.equal(row.results[0]?.passed, at >= 48);
  }
  t.actions[1]!.atMs = 50;
  call.argumentDeltasMs = [20, 45];
  assert.throws(read);
  call.argumentDeltasMs = [20, 45, 65];
  t.actions[2]!.atMs = 70;
  assert.equal(read().results[0]?.passed, false);
  t.actions[2]!.atMs = 88;
  t.modelRequests = 1;
  assert.equal(read().results[0]?.passed, false);
  t.modelRequests = 2;
  delete t.feedbackMs;
  assert.equal(read().results[0]?.passed, false);
  t.feedbackMs = 130;
  assert.equal(read().results[0]?.passed, true);
  delete call.stepReadyMs;
  assert.equal(read().results[0]?.passed, false);
});

test("distinguishes batched steps, receipt ties and late steps from actual overlap", () => {
  const t = plan();
  t.scenario = "move-move-click";
  t.modelRequests = 2;
  t.actions[0]!.ackMs = 48;
  t.actions.splice(1, 0, { kind: "pointer_move", atMs: 55, ackMs: 72, verdict: "correct" });
  for (const [next, last] of [
    [20, 72],
    [24, 75],
    [48, 55],
    [50, 50],
  ] as const) {
    Object.assign(t.calls[0]!, {
      firstStepMs: 20,
      nextStepMs: next,
      argumentDeltasMs: [...new Set([20, next, last])],
      stepReadyMs: [20, next, last],
      doneMs: 79,
      statuses: ["confirmed", "confirmed", "confirmed"],
      completedSteps: 3,
    });
    const report = summarize(parseSeries(series(t)));
    assert.equal(report.results[0]?.passed, true);
    assert.equal(report.groups[0]?.consecutiveOverlaps, 0);
    assert.deepEqual(report.groups[0]?.stepArrivals, { byDispatch: 1, duringInput: 0, atOrAfterReceipt: 1 });
    const transitions = report.groups[0]?.transitions;
    assert.equal(transitions?.count, 2);
    assert.equal(transitions?.readyByReceipt, Number(next <= 48) + Number(last <= 72));
    assert.equal(transitions?.stepWaitMs.max, Math.max(0, next - 48, last - 72));
    assert.equal(transitions?.confirmationWaitMs.max, 79 - Math.max(last, 72));
    assert.equal(transitions?.receiptToDispatchMs.max, 16);
    assert.equal(report.results[0]?.transitions?.[1]?.readyToDispatchMs, 9);
    assert.equal(report.results[0]?.times.secondMoveReadyToDispatchMs, 55 - Math.max(next, 48));
    assert.equal(report.results[0]?.times.clickReadyToDispatchMs, 9);
  }
  t.actions[1]!.verdict = "wrong";
  const failed = summarize(parseSeries(series(t)));
  assert.equal(failed.results[0]?.passed, false);
  assert.deepEqual(failed.groups[0]?.stepArrivals, { byDispatch: 0, duringInput: 0, atOrAfterReceipt: 0 });
  assert.equal(failed.groups[0]?.transitions, undefined);
});

test("native sequences require the observed moves and an independently matched result image", () => {
  const t = plan();
  t.scenario = "move-move-click";
  t.modelRequests = 2;
  t.actions[0]!.ackMs = 48;
  t.actions[0]!.observedMs = 39;
  t.actions[1]!.observedMs = 93;
  t.actions.splice(1, 0, { kind: "pointer_move", atMs: 50, observedMs: 64, ackMs: 82, verdict: "correct" });
  Object.assign(t.calls[0]!, {
    firstStepMs: 20,
    nextStepMs: 45,
    argumentDeltasMs: [20, 45, 65],
    stepReadyMs: [20, 45, 65],
    doneMs: 72,
    statuses: ["confirmed", "confirmed", "confirmed"],
    completedSteps: 3,
  });
  const trace = series(t);
  trace.environment = { ...trace.environment, provider: "real", driver: "native", boundary: "pi-request" };
  trace.pairing = { start: "cold", fixtureDigest: "f".repeat(64) };
  const read = () => summarize(parseSeries(trace));
  assert(!read().results[0]?.passed);
  t.readback = { imageMs: 100, answerMs: 144, matched: false };
  assert(!read().results[0]?.passed);
  assert.equal(read().results[0]?.times.resultImageMinusReceiptMs, undefined);
  assert.equal(read().groups[0]?.resultImagesBeforeReceipt, 0);
  t.readback.matched = true;
  const row = read();
  assert(row.results[0]?.passed);
  assert.equal(row.groups[0]?.verifiedReadbacks, 1);
  assert.equal(row.groups[0]?.resultImagesBeforeReceipt, 0);
  assert.equal(row.results[0]?.times.resultImageMinusReceiptMs, 0);
  assert.equal(row.groups[0]?.latencyTargets.driverReceiptToFeedbackMs?.status, "incomplete");
  assert.equal(row.groups[0]?.latencyTargets.actionableToClickMs?.status, "incomplete");
  assert.equal(row.results[0]?.times.targetToReadbackMs, 51);
  assert.equal(row.results[0]?.times.targetToResultImageMs, 7);
  assert.equal(row.results[0]?.times.resultImageToRequestMs, 30);
  assert.equal(row.results[0]?.times.requestToReadbackMs, 14);
  const single = structuredClone(trace);
  single.protocol = "single";
  const trial = single.trials[0]!;
  trial.modelRequests = 4;
  trial.calls = [20, 49, 86].map((at, i) => ({
    deltaMs: at,
    firstStepMs: at,
    argumentDeltasMs: [at],
    doneMs: at,
    receiptMs: trial.actions[i]!.ackMs!,
    confirmed: true,
    statuses: ["confirmed"],
  }));
  const run = (s: TraceSeries) => ({ trace: s, ...summarize(parseSeries(s)) });
  const compare = () => compareNativePairs([run(trace), run(single)]);
  assert.equal(compare().bothPassed, 1);
  t.readback.imageMs = 97;
  trial.readback!.imageMs = 107;
  const early = read();
  assert.equal(early.results[0]?.times.resultImageMinusReceiptMs, -3);
  assert.equal(early.groups[0]?.latencyMs.resultImageMinusReceiptMs?.p50, -3);
  assert.equal(early.groups[0]?.resultImagesBeforeReceipt, 1);
  assert.equal(early.groups[0]?.latencyTargets.driverReceiptToFeedbackMs?.status, "incomplete");
  assert.equal(run(single).results[0]?.times.resultImageMinusReceiptMs, 7);
  const pairedTimes = compare().planMinusSingleMs;
  assert("resultImageMinusReceipt" in pairedTimes);
  assert.equal(pairedTimes.resultImageMinusReceipt?.p50, -10);
  delete trial.actions[1]!.observedMs;
  assert.equal(compare().planOnly, 1);
  t.readback.imageMs = 94;
  assert.throws(read);
  t.readback.imageMs = 110;
  delete t.readback.answerMs;
  assert.throws(read);
  t.readback.answerMs = 129;
  assert.throws(read);
  t.readback.answerMs = 135;
  delete trace.environment.boundary;
  assert.throws(read);
});

test("an observed operator move needs its own lookup and recheck and cannot authorize a second early input", () => {
  const t = plan();
  t.scenario = "move-move-click";
  t.modelRequests = 2;
  t.actions[0] = { kind: "pointer_move", atMs: 9, observedMs: 14, ackMs: 17, verdict: "correct" };
  t.actions[1]!.observedMs = 93;
  t.actions.splice(1, 0, { kind: "pointer_move", atMs: 50, observedMs: 64, ackMs: 82, verdict: "correct" });
  Object.assign(t.calls[0]!, {
    firstStepMs: 20,
    nextStepMs: 45,
    argumentDeltasMs: [20, 45, 65],
    stepReadyMs: [20, 45, 65],
    doneMs: 72,
    statuses: ["sent", "sent", "sent"],
    completedSteps: 3,
    verificationPending: true,
    confirmed: false,
  });
  t.readback = { imageMs: 100, answerMs: 144, matched: true };
  const trace = series(t);
  trace.environment = { ...trace.environment, provider: "real", driver: "native", boundary: "pi-request" };
  trace.pairing = { start: "cold", fixtureDigest: "f".repeat(64) };
  const read = () => summarize(parseSeries(trace));
  assert.throws(read);
  t.operatorMove = { instructionMs: 1, locatedMs: 6, recheckedMs: 23 };
  const row = read();
  assert.equal(row.groups[0]?.operatorMoves, 1);
  assert.equal(row.groups[0]?.overlapped, 0);
  assert.equal(row.groups[0]?.clickStepDuringSecondMove, 1);
  assert.deepEqual(row.groups[0]?.stepArrivals, { byDispatch: 0, duringInput: 1, atOrAfterReceipt: 0 });
  assert.equal(row.groups[0]?.transitions?.count, 1);
  assert.equal(row.results[0]?.times.firstStepToDispatchMs, undefined);
  assert.equal(row.groups[0]?.consecutiveOverlaps, 0);
  assert.equal(row.results[0]?.times.operatorMoveToFirstDeltaMs, 11);
  assert.equal(row.results[0]?.times.leadMs, undefined);
  t.actions[1]!.atMs = 42;
  assert(!read().results[0]?.passed);
  t.actions[1]!.atMs = 50;
  t.operatorMove.recheckedMs = 19;
  assert.throws(read);
  t.operatorMove.recheckedMs = 23;
  t.operatorMove.locatedMs = 11;
  assert.throws(read);
  t.operatorMove.locatedMs = 6;
  t.actions[0]!.kind = "click";
  assert.throws(read);
  t.actions[0]!.kind = "pointer_move";
  delete t.actions[0]!.observedMs;
  assert.throws(read);
  t.actions[0]!.observedMs = 14;
  trace.environment.driver = "simulated";
  assert.throws(read);
});

test("additional listed moves need independent images, lookups and receipts and never count as generated moves", () => {
  const t = plan();
  t.scenario = "move-move-click";
  t.modelRequests = 2;
  t.actions = [
    { kind: "pointer_move", atMs: 7, observedMs: 9, ackMs: 10, verdict: "correct" },
    { kind: "pointer_move", atMs: 16, observedMs: 17, ackMs: 19, verdict: "correct" },
    { kind: "click", atMs: 88, observedMs: 93, ackMs: 100, verdict: "correct" },
  ];
  t.readback = { imageMs: 100, answerMs: 144, matched: true };
  const sample = { captureMs: 11, capturedMs: 12, lookupMs: 13, locatedMs: 14, recheckMs: 46, recheckedMs: 47 };
  t.operatorMove = { instructionMs: 1, locatedMs: 6, recheckedMs: 23, following: [sample] };
  const call = t.calls[0]!;
  Object.assign(call, {
    firstStepMs: 20,
    nextStepMs: 45,
    argumentDeltasMs: [20, 45, 65],
    stepReadyMs: [20, 45, 65],
    doneMs: 72,
    statuses: ["confirmed", "confirmed", "confirmed"],
    completedSteps: 3,
  });
  const trace = series(t);
  trace.environment = { ...trace.environment, provider: "real", driver: "native", boundary: "pi-request" };
  trace.pairing = { start: "cold", fixtureDigest: "f".repeat(64) };
  const read = () => summarize(parseSeries(trace));
  const report = read();
  assert.equal(report.groups[0]?.multipleOperatorMoves, 1);
  assert.deepEqual(report.groups[0]?.stepArrivals, { byDispatch: 0, duringInput: 0, atOrAfterReceipt: 0 });
  assert.equal(report.results[0]?.times.secondMoveReadyToDispatchMs, undefined);
  assert.equal(report.groups[0]?.secondMoveBeforeCompletion, 0);
  assert.equal(report.groups[0]?.consecutiveOverlaps, 0);
  assert.equal(report.results[0]?.times.firstReceiptToSecondMoveMs, 6);
  for (const [key, ms] of Object.entries({
    captureMs: 9,
    capturedMs: 14,
    lookupMs: 11,
    locatedMs: 17,
    recheckMs: 44,
    recheckedMs: 90,
  })) {
    Object.assign(sample, { [key]: ms });
    assert.throws(read);
    Object.assign(sample, {
      captureMs: 11,
      capturedMs: 12,
      lookupMs: 13,
      locatedMs: 14,
      recheckMs: 46,
      recheckedMs: 47,
    });
  }
  delete t.operatorMove.following;
  assert.throws(read);
  t.operatorMove.following = [sample, sample];
  assert.throws(read);
  t.operatorMove.following = [sample];
  trace.protocol = "single";
  t.modelRequests = 4;
  t.calls = [20, 40, 60].map((at, i) => ({
    deltaMs: at,
    firstStepMs: at,
    doneMs: at + 2,
    receiptMs: i === 2 ? 102 : at + 9,
    confirmed: true,
    statuses: ["confirmed"],
  }));
  assert.equal(read().groups[0]?.successes, 0);
  for (const call of t.calls) call.argumentDeltasMs = [call.deltaMs];
  assert.equal(read().groups[0]?.successes, 1);
  t.calls[0]!.receiptMs = 41;
  assert.throws(read);
  t.calls[0]!.receiptMs = 29;
  delete t.calls[1]!.statuses;
  assert.throws(read);
  t.calls.length = 1;
  t.actions.length = 2;
  t.modelRequests = 2;
  delete t.readback;
  delete t.feedbackMs;
  delete t.visibleMs;
  t.error = "pi_missing-call";
  t.operatorMove.following = [{ ...sample, unreconciled: "sent" }];
  assert.throws(read);
  t.operatorMove.following = [{ captureMs: 11, capturedMs: 12, lookupMs: 13, locatedMs: 14, unreconciled: "sent" }];
  const failed = read();
  assert.equal(failed.groups[0]?.successes, 0);
  assert.equal(failed.results[0]?.outcome, "error");
  assert.equal(failed.results[0]?.actions, 2);
  delete t.error;
  assert.throws(read);
});

test("the initial operator move cannot substitute for either subsequent generation interval", () => {
  const t = plan();
  t.scenario = "move-move-move-click";
  t.modelRequests = 2;
  t.actions = [
    { kind: "pointer_move", atMs: 9, observedMs: 14, ackMs: 17, verdict: "correct" },
    { kind: "pointer_move", atMs: 34, observedMs: 39, ackMs: 49, verdict: "correct" },
    { kind: "pointer_move", atMs: 52, observedMs: 64, ackMs: 82, verdict: "correct" },
    { kind: "click", atMs: 88, observedMs: 93, ackMs: 100, verdict: "correct" },
  ];
  const call = t.calls[0]!;
  Object.assign(call, {
    firstStepMs: 20,
    nextStepMs: 30,
    argumentDeltasMs: [20, 30, 45, 65],
    stepReadyMs: [20, 30, 45, 65],
    doneMs: 72,
    statuses: ["sent", "sent", "sent", "sent"],
    completedSteps: 4,
    verificationPending: true,
    confirmed: false,
  });
  t.readback = { imageMs: 100, answerMs: 144, matched: true };
  const trace = series(t);
  trace.environment = { ...trace.environment, provider: "real", driver: "native", boundary: "pi-request" };
  trace.pairing = { start: "cold", fixtureDigest: "f".repeat(64) };
  const read = () => summarize(parseSeries(trace));
  assert.throws(read);
  t.operatorMove = { instructionMs: 1, locatedMs: 6, recheckedMs: 23 };
  const row = read();
  assert.equal(row.groups[0]?.consecutiveOverlaps, 1);
  assert.equal(row.groups[0]?.bothMovesWithDeltas, 1);
  assert.equal(row.groups[0]?.overlapped, 0);
  assert.deepEqual(
    row.results[0]?.modelMoves?.map((m) => m.input),
    [2, 3],
  );
  call.argumentDeltasMs = [20, 30, 41, 49, 65];
  call.stepReadyMs = [20, 30, 49, 65];
  assert.equal(read().groups[0]?.consecutiveOverlaps, 0);
  assert.equal(read().groups[0]?.bothMovesWithDeltas, 1);
  call.stepReadyMs = [20, 30, 41, 65];
  t.actions[3]!.atMs = 71;
  assert(!read().results[0]?.passed);
});

test("the production Realtime path streams both moves before clicking and compares identical single calls", () => {
  const root = mkdtempSync(join(tmpdir(), "live-sequence-"));
  try {
    const ran = cli(root, "--sequence", "--protocol", "both", "--trials", "2");
    assert.equal(ran.status, 0, ran.stderr || ran.stdout);
    const report = JSON.parse(ran.stdout);
    assert.deepEqual(report.successRateComparison, [
      { scenario: "move-move-click", single: 1, plan: 1, status: "met" },
    ]);
    assert.equal(report.runs.length, 2);
    for (const r of report.runs) {
      const trace = parseSeries(r.trace);
      const group = summarize(trace).groups[0]!;
      assert.equal(group.successes, 2);
      if (trace.protocol === "plan") assert((group.consecutiveOverlaps ?? 0) > 0);
      else {
        const missing = structuredClone(trace);
        const first = missing.trials[0]!;
        const passed = () => summarize(parseSeries(missing)).results[0]?.passed;
        first.modelRequests = 3;
        assert.equal(passed(), false);
        first.modelRequests = 4;
        assert.equal(passed(), true);
        delete first.calls[1]!.argumentDeltasMs;
        assert.equal(passed(), false);
      }
      for (const t of trace.trials) {
        assert.equal(t.calls.length, trace.protocol === "plan" ? 1 : 3);
        assert.equal(t.modelRequests, t.calls.length + 1);
        assert.deepEqual(
          t.actions.map((a) => a.kind),
          ["pointer_move", "pointer_move", "click"],
        );
        assert(t.actions[2]!.atMs >= t.calls.at(-1)!.doneMs!);
        assert(t.feedbackMs! >= t.visibleMs!);
      }
    }
    assert.equal(cli(root, "--sequence", "--lookahead").status, 2);
    assert.equal(cli(root, "--late-paint").status, 2);
    const invalid = cli(root, "--import", "unread", "--late-paint");
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /Import accepts only/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const late of [false, true]) {
  test(`independent next target must match the changed frame before the driver reply (late paint: ${late})`, () => {
    const root = mkdtempSync(join(tmpdir(), "live-suggestion-"));
    try {
      const ran = cli(root, "--lookahead", ...(late ? ["--late-paint"] : []), "--protocol", "both", "--trials", "1");
      assert.equal(ran.status, 0, ran.stderr || ran.stdout);
      const report = JSON.parse(ran.stdout);
      assert.equal(report.successRateComparison, undefined);
      assert.equal(report.runs.length, 2);
      assert.equal(report.settings.driverTiming.paintMs, late ? 40 : 8);
      assert.equal(report.settings.driverTiming.clickMs, 166);
      for (const run of report.runs) {
        const trace = parseSeries(run.trace);
        const trial = trace.trials[0]!;
        const draft = trial.lookahead!;
        const click = trial.actions.at(-1)!;
        assert.equal(trace.trials.length, 1);
        assert.equal(trial.modelRequests, 3);
        assert.equal(trial.actions.filter((a) => a.kind === "click").length, 1);
        assert(click.atMs < trial.visibleMs! && trial.visibleMs! <= trial.feedbackMs!);
        assert(draft.matched && trial.feedbackMs! <= draft.requestMs! && draft.doneMs! < click.ackMs!);
        assert.equal(run.groups[0].concurrentSuggestions, 1);
        assert.equal(summarize(trace).results[0]?.passed, true);
        const score = () => summarize(parseSeries(trace)).results[0]?.passed;
        draft.matched = false;
        assert.equal(score(), false);
        draft.matched = true;
        draft.doneMs = click.ackMs!;
        assert.equal(score(), false);
        trial.lookahead = {};
        assert.equal(score(), false);
        trial.lookahead = { requestMs: trial.feedbackMs! - 1 };
        assert.throws(score);
        trial.lookahead = { matched: true };
        assert.throws(score);
      }
      assert.deepEqual(readdirSync(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("isolated production single-action and plan chains, late cancellation, controls, import and cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "live-suite-"));
  try {
    const out = join(root, "raw.json");
    const ran = cli(root, "--protocol", "both", "--trials", "1", "--output", out);
    assert.equal(ran.status, 0, ran.stderr);
    const report = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(
      report.successRateComparison,
      scenarios
        .filter((s) => s !== "wrong-click" && s !== "timeout")
        .map((scenario) => ({ scenario, single: 1, plan: 1, status: "met" })),
    );
    const trace = parseSeries(report.runs[0].trace);
    assert.equal(trace.environment.driver, "simulated");
    assert.equal(trace.environment.provider, "loopback");
    assert.deepEqual(
      trace.trials.map((t) => t.scenario),
      scenarios,
    );
    const get = (name: string) => {
      const row = trace.trials.find((t) => t.scenario === name);
      assert(row);
      return row;
    };
    assert(get("click").feedbackMs && get("click").calls[0]?.confirmed);
    assert.equal(get("replay").instructions, 1);
    assert.equal(get("replay").actions.length, 1);
    assert.equal(get("move-click").calls.length, 2);
    assert(get("wait-click").actionableMs);
    assert.equal(get("wait-click").actions.length, 1);
    assert.equal(get("correction").instructions, 2);
    assert(get("correction").cancelledMs);
    assert.deepEqual(get("takeover").actions, []);
    assert.deepEqual(get("cancel").actions, []);
    assert(get("wrong-click").calls[0]?.confirmed && !get("wrong-click").visibleMs);
    assert(get("timeout").calls[0]?.confirmed && get("timeout").timedOut);
    assert.equal(get("timeout").failedAt, "visible");
    assert.deepEqual(
      readdirSync(root).filter((f) => f.startsWith("live-")),
      [],
    );
    const input = join(root, "trace.json");
    writeFileSync(input, JSON.stringify(trace));
    const second = join(root, "independent.json");
    const fixture = series(plan());
    fixture.environment.driver = "native";
    writeFileSync(second, JSON.stringify(fixture));
    const imported = cli(root, "--import", input, "--import", second);
    assert.equal(imported.status, 0, imported.stderr);
    const replay = JSON.parse(imported.stdout);
    assert.equal(replay.source, "external");
    assert.equal(replay.successRateComparison, undefined);
    assert.deepEqual(replay.runs[0], report.runs[0]);
    assert.equal(replay.runs.length, 2);
    assert.deepEqual(replay.runs[1].trace, fixture);
    assert.equal(replay.runs[1].groups[0].latencyMs.overlapMs.p50, 21);
    writeFileSync(input, JSON.stringify({ ...trace, rawText: "should not be echoed" }));
    const invalid = cli(root, "--import", input);
    assert.equal(invalid.status, 2);
    assert(!invalid.stderr.includes("should not be echoed"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
