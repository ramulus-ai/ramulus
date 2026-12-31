import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { burstDelay, serializedAt } from "./relay-link-fixture.ts";

function report(kind, data, options = [], invalid = false) {
  const file = fileURLToPath(new URL("./report-relay-trials.ts", import.meta.url));
  const result = spawnSync(process.execPath, [file, kind, ...options], {
    encoding: "utf8",
    timeout: 5000,
    input: data.map((r) => JSON.stringify(r)).join("\n"),
  });
  assert.equal(result.error, undefined);
  assert.doesNotMatch(result.stdout + result.stderr, /private-token/);
  if (invalid) {
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("bounds overlapping regional allocations during disconnection and reconciles cumulative reports once", () => {
  const data = [
    { at: 0, region: 0, action: "issue", lease: 1, units: 60, until: 10 },
    { at: 0, region: 1, action: "issue", lease: 2, units: 40, until: 15 },
    { at: 1, region: 0, action: "offline" },
    { at: 2, region: 1, action: "spend", lease: 2, units: 35 },
    { at: 2, region: 0, action: "spend", lease: 1, units: 30 },
    { at: 4, region: 1, action: "report", lease: 2, units: 35 },
    { at: 5, region: 1, action: "report", lease: 2, units: 35 },
    { at: 6, region: 0, action: "spend", lease: 1, units: 10 },
    { at: 11, region: 0, action: "online" },
    { at: 12, region: 0, action: "report", lease: 1, units: 40 },
    { at: 12, region: 0, action: "report", lease: 1, units: 30 },
    { at: 12, region: 0, action: "close", lease: 1, units: 40 },
    { at: 12, region: 0, action: "close", lease: 1, units: 40 },
    { at: 13, region: 1, action: "issue", lease: 3, units: 20, until: 18 },
    { at: 14, region: 1, action: "spend", lease: 3, units: 20 },
    { at: 15, region: 1, action: "close", lease: 2, units: 35 },
    { at: 18, region: 1, action: "close", lease: 3, units: 20 },
  ];
  const flags = ["--quota-units=100"];
  assert.deepEqual(report("quota", data, flags), {
    limit: 100,
    peak: 100,
    spent: 95,
    reported: 95,
    available: 5,
    byRegion: [40, 55],
    disconnectedUse: 40,
    duplicates: 3,
    leases: 3,
  });
  const edit = (i, x) => data.map((v, k) => (k === i ? { ...v, ...x } : v));
  for (const invalid of [
    edit(1, { units: 41 }),
    edit(1, { lease: 1 }),
    edit(4, { region: 1 }),
    edit(4, { units: 61 }),
    edit(7, { at: 10 }),
    edit(7, { at: 2 }),
    edit(9, { units: 41 }),
    edit(11, { units: 39 }),
    edit(13, { units: 21 }),
    edit(0, { credential: "private-token" }),
    data.slice(0, -1),
    data.toSpliced(5, 0, { at: 4, region: 0, action: "report", lease: 1, units: 30 }),
    data.toSpliced(9, 0, { at: 11, region: 0, action: "issue", lease: 3, units: 1, until: 20 }),
    data.toSpliced(8, 0, { at: 9, region: 0, action: "issue", lease: 4, units: 1, until: 10 }),
  ])
    report("quota", invalid, flags, true);
  report("quota", data, [], true);
});
function week() {
  return Array.from({ length: 7 }, (_, i) =>
    ["trial", "control"].map((arm) => ({
      day: `2025-01-0${i + 1}`,
      arm,
      activeSeconds: 7200,
      eligibleSeconds: 3600,
      hotSeconds: arm === "trial" ? 3300 : 0,
      messages: 6,
      billableUnits: 3,
      totalMicros: arm === "trial" ? 109 : 100,
    })),
  ).flat();
}
test("pairs complete UTC days and applies cost, coverage and absolute spending gates independently", () => {
  const budget = ["--budget-micros=800"];
  const a = report("costs", week(), budget);
  assert.equal(a.trial.hours, 14);
  assert.equal(a.unitRatio, 1.09);
  assert.equal(a.stopExpansion, false);
  assert.equal(report("costs", week(), ["--budget-micros=762"]).overBudget, true);
  for (const change of [
    { totalMicros: 111 },
    { hotSeconds: 3100 },
    { activeSeconds: 0, eligibleSeconds: 0, hotSeconds: 0 },
  ]) {
    const data = week().map((r) => (r.arm === "trial" ? { ...r, ...change } : r));
    const result = report("costs", data, budget);
    assert.equal(result.stopExpansion, true);
    if (!result.trial.hours) assert.equal(result.unitRatio, null);
  }
});
test("rejects incomplete or malformed billing without echoing row content", () => {
  const sample = week();
  const invalid = [
    sample.slice(1),
    [...sample, sample[0]],
    sample.slice(2),
    sample.map((r) => (r.day === "2025-01-04" ? { ...r, day: "2025-01-11" } : r)),
    ...[
      { day: "2025-02-31" },
      { day: "9999-01-01" },
      { totalMicros: -1 },
      { hotSeconds: 3601 },
      { url: "private-token" },
    ].map((change) => [{ ...sample[0], ...change }, ...sample.slice(1)]),
  ];
  for (const rows of invalid) report("costs", rows, ["--budget-micros=800"], true);
  report("costs", sample, [], true);
});
test("recomputes paired goodput and rejects incorrect denominators or missing samples", () => {
  const row = {
    run: 1,
    mode: "off",
    files: 1,
    bytes: 1000,
    deviceConnections: 2,
    hostConnections: 1,
    layout: "same",
    samples: [40, 120, 55],
    p95: 120,
    times: [100],
    goodputMbps: 0.08,
    commonSeconds: 0,
    jain: null,
    slip: [-0.2, 1, 0],
  };
  const trial = { ...row, mode: "adaptive", times: [125], goodputMbps: 0.064 };
  const intact = { sessionEnds: { counts: { writer_bytes: 0, host_closed: 0 } } };
  const watched = { ...row, ...intact };
  assert.equal(report("shared", [watched, { ...trial, ...intact }])[1].downloadRatio, 0.8);
  report("shared", [watched, trial], [], true);
  for (const counts of [{ writer_bytes: 1 }, { host_closed: 1 }, {}, [0], { host_closed: "private-token" }]) {
    report("shared", [watched, { ...trial, sessionEnds: { counts } }], [], true);
  }
  report("shared", [row, { ...trial, failed: true }], [], true);
  const result = report("shared", [row, trial]);
  assert.equal(result[1].downloadRatio, 0.8);
  assert.deepEqual(result[1].pairsOutsideTarget, {
    hostCpuAbove110Pct: null,
    threadCpuAbove110Pct: null,
    uploadBelow90Pct: null,
    downloadBelow90Pct: 1,
  });
  const traffic = { fromDeviceMessages: 3, fromHostMessages: 2, fromHostBytes: 1010, fromDeviceBytes: 100 };
  const nodeUsage = { ms: 100, cpuMs: 7, rss: 3000 };
  const idleWindow = { traffic, usage: { ms: 100, cpuMs: 1 }, schedulerTimer: false, schedulerWakes: 0 };
  const measured = { ...row, traffic, nodeUsage, idleWindow, idleMs: 100 };
  const observe = { ...measured, mode: "observe", egress: { timer: false, timerFires: 0, grants: 0 } };
  const observed = report("shared", [measured, observe])[1].rounds[0].node;
  const hostUsage = { phase: "active", ms: 100, cpuMs: 10, rss: 16000, pulls: 2, bodyBytes: 1000, queries: 4 };
  const idleHost = { phase: "idle", ms: 100, cpuMs: 0, pulls: 0, bodyBytes: 0, queries: 0 };
  const split = { ...measured, hostUsage, idleWindow: { ...idleWindow, hostUsage: idleHost } };
  const instrumented = { ...observe, hostUsage: { ...hostUsage, cpuMs: 12 }, idleWindow: split.idleWindow };
  const cost = report("shared", [split, instrumented])[1];
  assert.equal(cost.hostCpuRatio, 1.2);
  assert.equal(cost.reviewCpu, true);
  const mixed = report(
    "shared",
    [1, 2, 3].flatMap((run) => [
      { ...split, run },
      { ...instrumented, run, hostUsage: { ...hostUsage, cpuMs: run === 1 ? 16 : 11 } },
    ]),
  )[1];
  assert.equal(mixed.reviewCpu, false);
  assert.equal(mixed.pairsOutsideTarget.hostCpuAbove110Pct, 1);
  assert.equal(mixed.pairsOutsideTarget.downloadBelow90Pct, 0);
  assert.equal(cost.rounds[0].host.idleCpuMs, 0);
  const withThread = (r, threadCpuMs) => ({
    ...r,
    hostUsage: { ...r.hostUsage, threadCpuMs },
    idleWindow: { ...r.idleWindow, hostUsage: { ...r.idleWindow.hostUsage, threadCpuMs: 0 } },
  });
  const threads = report("shared", [withThread(split, 8), withThread(instrumented, 8)])[1];
  assert.equal(threads.threadCpuRatio, 1);
  assert.equal(threads.reviewCpu, true);
  assert.equal(threads.rounds[0].host.idleThreadCpuMs, 0);
  report("shared", [split, withThread(instrumented, 9)], [], true);
  report("shared", [withThread(split, 8), withThread(instrumented, -1)], [], true);
  report("shared", [split, observe], [], true);
  report("shared", [split, { ...instrumented, hostUsage: { ...hostUsage, pulls: 3 } }], [], true);
  report("shared", [split, { ...instrumented, idleWindow }], [], true);
  assert.equal(observed.messages, 5);
  assert.equal(observed.idle.messages, 0);
  assert.equal(observed.idle.schedulerWakes, 0);
  report("shared", [measured, { ...observe, idleMs: 200 }], [], true);
  report("shared", [measured, { ...observe, idleWindow: { ...idleWindow, schedulerWakes: 1 } }], [], true);
  report("shared", [measured, { ...observe, egress: { ...observe.egress, timerFires: 2 } }], [], true);
  const nativeEgress = {
    sessions: 2,
    devices: 2,
    overflowedSessions: 0,
    activeStreams: 0,
    activeReaders: 0,
    reservedBulkBytes: 0,
    bulkInFlight: 0,
    queuedBytes: 0,
    queuedFrames: 0,
  };
  const rust = { ...trial, mode: "rust", nativeEgress };
  assert.equal(report("shared", [row, rust])[1].downloadRatio, 0.8);
  report("shared", [row, { ...rust, nativeEgress: { ...nativeEgress, activeReaders: 1 } }], [], true);
  report("shared", [row, { ...rust, sharedSessions: 2 }], [], true);
  const parallel = {
    ...row,
    files: 2,
    layout: "split",
    deviceConnections: 3,
    commonSeconds: 30,
    times: [31000, 31000],
    goodputMbps: 16 / 31000,
    buckets: [500, 500],
    jain: 1,
  };
  const equal = { ...parallel, mode: "fair" };
  const results = report("shared", [parallel, equal]);
  assert.equal(results[1].rounds[0].fair, true);
  assert.equal(results[1].withinFivePercent, 1);
  report("shared", [parallel, { ...equal, buckets: [800, 200] }], [], true);
  assert.equal(report("shared", [parallel, { ...equal, buckets: [1000, 0], jain: 0.5 }])[1].rounds[0].fair, false);
  const idle = { ...row, files: 0, times: [], completion: null, goodputMbps: null };
  const idleReport = report("shared", [idle, { ...idle, mode: "adaptive" }]);
  assert.equal(idleReport[1].downloadRatio, null);
  assert.equal(idleReport[1].targetMs, null);
  assert.equal(idleReport[1].rounds[0].slowestMs, null);
  report("shared", [idle, { ...idle, mode: "adaptive", goodputMbps: 0.08 }], [], true);
  assert.deepEqual(result[1].pooled, { count: 3, p50: 55, p95: 120, max: 120 });
  for (const change of [{ layout: "split" }, { p95: 10 }, { samples: [] }, { run: 2 }, { goodputMbps: 0.3 }])
    report("shared", [row, { ...trial, ...change }], [], true);
});
test("checks the common window and distinct keys independently of reported Jain scores", () => {
  // The first and last partial seconds carry different amounts of data.
  // Two files on A and one on B give each key 60 bytes in the overlap.
  const file = (value) => [10, ...Array(30).fill(value), 90 - 30 * value];
  const trace = {
    run: 1,
    mode: "adaptive",
    layout: "fanout",
    files: 3,
    bytes: 100,
    hostConnections: 1,
    deviceConnections: 3,
    sharedSessions: 0,
    upload: false,
    pauseMs: 0,
    times: [31500, 31500, 31500],
    completion: 31500,
    firstAt: [400, 500, 300],
    goodputMbps: 2.4 / 31500,
    commonSeconds: 30,
    jain: 1,
    buckets: [60, 60],
    sessionEnds: { counts: { writer_bytes: 0 } },
    samples: [120],
    p95: 120,
    slip: [0],
    fileSeconds: [file(1), file(1), file(2)],
    seconds: [30, ...Array(30).fill(4), 150],
    label: "private-token",
  };
  const multi = { ...trace, layout: "split", deviceConnections: 4, sharedSessions: 2 };
  const [streams, sessions] = report("fairness", [trace, multi]);
  assert.deepEqual(streams.trace, sessions.trace);
  assert.deepEqual(streams.trace.bytesByKey, [60, 60]);
  assert.equal(streams.trace.minFileBytes, 30);
  assert.equal(streams.trace.minMbps, 0.000016);
  assert.equal(sessions.fair, true);
  const paused = { ...trace, pauseMs: 1000 };
  assert.equal(report("fairness", [paused])[0].fair, null);
  const single = { ...multi, sharedSessions: 3, buckets: [120] };
  assert.equal(report("fairness", [single])[0].fair, null);
  const control = { ...trace, mode: "off" };
  assert.equal(report("shared", [control, trace])[1].rounds[0].fair, true);
  report("shared", [control, { ...trace, fileSeconds: undefined }], [], true);
  report("shared", [control, { ...trace, buckets: [50, 50] }], [], true);
  for (const override of [
    { commonSeconds: 31 },
    { firstAt: [1200, 500, 300] },
    { firstAt: [10, 200] },
    { times: [300, 31500, 31500] },
    { buckets: [50, 50] },
    { buckets: [30, 30, 60], jain: 8 / 9 },
    { sharedSessions: 2 },
    { fileSeconds: [file(2), file(1), file(1)] },
    { fileSeconds: undefined },
    { fileSeconds: [file(1), file(1), [9, ...file(2).slice(1)]] },
    { seconds: [31, ...trace.seconds.slice(1)] },
    { sessionEnds: { counts: { writer_bytes: 1 } } },
    { layout: "private-token" },
    { mode: "private-token" },
    { upload: true },
    { jain: 0.99 },
    { completion: 31501 },
    { files: 4 },
  ])
    report("fairness", [{ ...trace, ...override }], [], true);
});

test("measures completion on a separate key while every earlier body is paused", () => {
  const row = {
    run: 1,
    layout: "fanout",
    mode: "adaptive",
    deviceConnections: 3,
    hostConnections: 1,
    files: 3,
    bytes: 100,
    upload: false,
    sharedSessions: 0,
    sessionEnds: { counts: { writer_socket: 0 } },
    samples: [50],
    p95: 50,
    slip: [0],
    holdMs: 3000,
    lateMs: 1000,
    paused: { count: 2, allAt: 100, requestedAt: 1100, resumedAt: 3100 },
    times: [3300, 3300, 1400],
    firstAt: [3200, 3200, 1300],
    completion: 3300,
    goodputMbps: 2.4 / 3300,
    commonSeconds: 0,
    buckets: [0, 0],
    jain: null,
    seconds: [null, 100, null, 200],
    fileSeconds: [
      [0, 0, 0, 100],
      [0, 0, 0, 100],
      [0, 100],
    ],
  };
  const [before, after] = report("fairness", [row, { ...row, times: [3300, 3300, 3200] }]);
  assert.deepEqual(before.isolation, { heldFiles: 2, lateReadMs: 300, marginMs: 1700, completedBeforeResume: true });
  assert.equal(after.isolation.completedBeforeResume, false);
  assert.equal(before.fair, null);
  for (const change of [
    { count: 1 },
    { requestedAt: 3100 },
    { requestedAt: 1400 },
    { resumedAt: 3250 },
    { allAt: 300 },
  ])
    report("fairness", [{ ...row, paused: { ...row.paused, ...change } }], [], true);
  report("fairness", [{ ...row, holdMs: 500 }], [], true);
  report("fairness", [{ ...row, paused: undefined }], [], true);
});

test("integrates every rate transition and keys burst delay to time rather than record count", () => {
  // 8 Mbps = 1000 bytes/ms. Cross both boundaries in one write.
  assert.equal(serializedAt(990, 25000, 8, 1000, 10, 4), 1020);
  assert.equal(serializedAt(1005, 7500, 8, 1000, 10, 4), 1015);
  assert.equal(serializedAt(0, 8000, 8, Infinity, 1000, 1), 8);
  assert.equal(serializedAt(0, 8000, 8, 0, 1000, 0), 8);
  // Each 800ms sawtooth at 1..8 Mbps moves 450000 bytes.
  const whole = serializedAt(900, 1025000, 9, 1000, 800, 1, 2);
  assert.ok(Math.abs(whole - (2600 + 12500 / 1125)) < 0.001);
  let split = 900;
  for (let i = 0; i < 41; i++) split = serializedAt(split, 25000, 9, 1000, 800, 1, 2);
  assert.ok(Math.abs(whole - split) < 0.001);
  const delays = Array.from({ length: 50 }, (_, i) => burstDelay(i * 150, 17, 0, 75));
  assert(delays.some((x) => x > 0) && delays.some((x) => x === 0) && delays.every((x) => x <= 75));
  assert.deepEqual(
    delays,
    delays.map((_, i) => burstDelay(i * 150 + 149, 17, 0, 75)),
  );
  assert.notDeepEqual(
    delays,
    delays.map((_, i) => burstDelay(i * 150, 17, 1, 75)),
  );
  assert.equal(burstDelay(-Infinity, 17, 0, 75), 0);
});
test("reports first-second maximum separately from recovery on a duplex link", () => {
  const row = {
    duplex: true,
    egress: "off",
    parallel: 1,
    probes: [
      [300, 160, 170],
      [1000, 511, 510],
      [1800, 470, 460],
      [2250, 450, 410],
      [4500, 122, 120],
    ],
    echoes: 5,
    maxCadenceSlipMs: 2,
    dipAtMs: 1000,
    restoredAtMs: 4000,
    ended: [16000],
    downloaded: [15000],
    verifiedBytes: 12000,
    downloadBytes: 15000,
  };
  const result = report("duplex", [row, { ...row, egress: "adaptive" }]);
  const slow = { ...row, stallMs: 32, interruptions: [600, 1202, 1805, 2412], totalMs: 16000 };
  report("duplex", [slow, { ...slow, egress: "adaptive" }]);
  report("duplex", [slow, { ...row, egress: "adaptive" }], [], true);
  const early = { ...slow, interruptions: [600, 1200] };
  report("duplex", [early, { ...early, egress: "adaptive" }], [], true);
  assert.equal(result[1].firstSecondMedianMax, 511);
  assert.equal(result[1].rounds[0].recovered.count, 1);
  assert.equal(result[1].rounds[0].remainingMs, 11000);
  const both = {
    ...row,
    pathLeg: "both",
    hostMbps: 8,
    hostDownMbps: 30,
    hostDelay: 25,
    jitter: 30,
    jitterSeed: 47,
    dipSawCount: 3,
    dipDurationMs: 1000,
    dipLocation: "host",
    legPeaks: { host: { up: 130, down: 40 }, device: { up: 10, down: 5 } },
    wireBytesPerSecond: { up: [10], down: [10] },
    hostWireBytesPerSecond: { up: [null, 10], down: [10] },
  };
  const candidate = { ...both, egress: "adaptive" };
  const reportBoth = report("duplex", [both, candidate]);
  assert.equal(reportBoth[1].targetMs, null);
  assert.deepEqual(reportBoth[1].rounds[0].legPeaks, both.legPeaks);
  assert.deepEqual(
    reportBoth[1].rounds[0].ramps.map((x) => x?.count ?? 0),
    [2, 1, 0],
  );
  for (const change of [
    { pathLeg: "device" },
    { hostMbps: 13 },
    { jitterSeed: 45 },
    { dipDurationMs: 1500 },
    { hostWireBytesPerSecond: undefined },
    { legPeaks: {} },
    { dipLocation: "both" },
  ]) {
    report("duplex", [both, { ...candidate, ...change }], [], true);
  }
  for (const change of [{ dipSawCount: 2 }, { hostWireBytesPerSecond: { up: [0], down: [1] } }]) {
    report(
      "duplex",
      [
        { ...both, ...change },
        { ...candidate, ...change },
      ],
      [],
      true,
    );
  }
});
test("aligns shared download recovery with the actual switch and matches the same stable mode", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-shared-report-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "stable.jsonl");
  const stable = {
    run: 1,
    upload: false,
    files: 1,
    bytes: 12000,
    layout: "split",
    hostConnections: 1,
    deviceConnections: 2,
    down: 30,
    up: 30,
    dip: 0,
    dipLeg: "both",
    dipLocation: "host",
    from: 1000,
    until: 4000,
    times: [12000],
    completion: 12000,
    firstAt: [50],
    goodputMbps: 0.008,
    commonSeconds: 11,
    jain: 1,
    probeIntervalMs: 500,
    samples: [55, 22, 650, 203, 175, 140, 160, 300, 90],
    p95: 650,
    slip: [0, 250, 0, 250, 0, 0, 0, 250, 0],
    seconds: Array(12).fill(1000),
    payloadBins: { down: [0, ...Array(12).fill(1000)] },
  };
  const modes = (row) => ["off", "adaptive"].map((mode) => ({ ...row, mode }));
  const reference = modes(stable);
  reference[0] = {
    ...reference[0],
    times: [15000],
    completion: 15000,
    goodputMbps: 0.0064,
    commonSeconds: 14,
    seconds: Array(15).fill(800),
    payloadBins: { down: [0, ...Array(15).fill(800)] },
  };
  writeFileSync(path, reference.map((r) => JSON.stringify(r)).join("\n"));
  const trial = {
    ...stable,
    dip: 4,
    dipLeg: "down",
    from: 1250,
    until: 4250,
    times: [17000],
    completion: 17000,
    commonSeconds: 16,
    goodputMbps: 96 / 17000,
    seconds: [200, 200, 200, 200, 700, 900, 850, 900, 850, ...Array(7).fill(1000)],
    payloadBins: { down: [1000, 500, 900, 850, 900, 850, ...Array(7).fill(1000)] },
  };
  const options = [`--stable=${path}`];
  const result = (data) => report("shared", modes(data), options).map((r) => r.rounds[0]);
  const [off, adaptive] = result(trial);
  const shifted = modes({ ...trial, probeOffsetMs: 750 });
  const shiftedRound = report("shared", shifted)[0].rounds[0];
  assert.equal(shiftedRound.probeOffsetMs, 750);
  assert.equal(shiftedRound.before, null);
  assert.equal(shiftedRound.firstSecondMax, 55);
  assert.equal(shiftedRound.firstSecond.count, 2);
  assert.equal(shiftedRound.recovered.count, 3);
  report("shared", shifted, options, true);
  assert.equal(off.recovery.download.stableMbps, 0.0064);
  assert.equal(adaptive.recovery.download.stableMbps, 0.008);
  assert.equal(adaptive.recovery.download.recoveredBySecond, 3);
  assert.equal(adaptive.recovery.meetsWindowTarget, true);
  assert.equal(adaptive.firstSecondMax, 650);
  assert.equal(adaptive.firstSecond.count, 2);
  assert.equal(adaptive.recovered.count, 2);
  assert.equal(adaptive.recovery.upload, undefined);
  assert.equal(report("shared", modes(trial))[0].rounds[0].recovery, undefined);
  const early = {
    ...trial,
    payloadBins: { down: [1000, 500, 900, 850, 900, 850, 1000, 1000, 1000, 4000] },
    seconds: [200, 200, 200, 200, 700, 900, 850, 900, 850, 1000, 1000, 1000, 4000],
  };
  assert.equal(result(early)[1].recovery.meetsWindowTarget, false);
  for (const change of [
    { down: 25 },
    { dip: 0 },
    { dipLeg: "up" },
    { payloadBins: undefined },
    { payloadBins: { down: [1000, 500] } },
    { payloadBins: { down: [0, 12000] } },
    { upload: true },
    { until: 1250 },
    { until: 15000 },
    { samples: trial.samples.slice(1), slip: trial.slip.slice(1) },
  ])
    report("shared", modes({ ...trial, ...change }), options, true);
});

test("matches stable rates and counts two consecutive post-recovery payload windows in each direction", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-report-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "stable.jsonl");
  const stable = {
    duplex: true,
    parallel: 1,
    echoes: 2,
    probes: [
      [1000, 160, 175],
      [4500, 120, 110],
    ],
    maxCadenceSlipMs: 1,
    limitMbps: 30,
    verifiedBytes: 12000,
    downloadBytes: 12000,
    ended: [12000],
    downloaded: [12000],
    payloadBins: { up: [0, ...Array(12).fill(1000)], down: [0, ...Array(12).fill(1000)] },
  };
  const modes = (row) => ["off", "adaptive"].map((egress) => ({ ...row, egress }));
  writeFileSync(
    path,
    modes(stable)
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
  const trial = {
    ...stable,
    dipAtMs: 1000,
    dipMbps: 4,
    restoredAtMs: 4000,
    ended: [17000],
    downloaded: [17000],
    payloadBins: {
      up: [1000, 530, 950, 630, 850, 850, 1000, 1000, 1000, 1000, 1000, 1190, 1000],
      down: [1000, 500, 900, 850, 900, 850, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
    },
  };
  const options = [`--stable=${path}`];
  const outcome = (row) => report("duplex", modes(row), options)[1].rounds[0].recovery;
  const result = outcome(trial);
  assert.equal(result.upload.recoveredBySecond, 5);
  assert.equal(result.download.recoveredBySecond, 3);
  assert.equal(result.meetsWindowTarget, true);
  const gap = {
    ...trial,
    payloadBins: {
      ...trial.payloadBins,
      up: [1000, 530, 950, 630, 849, 851, 1000, 1000, 1000, 1000, 1000, 1190, 1000],
    },
  };
  assert.equal(outcome(gap).meetsWindowTarget, false);
  const early = {
    ...trial,
    payloadBins: { ...trial.payloadBins, up: [1000, 530, 950, 630, 850, 850, 1000, 1000, 1000, 1000, 3190] },
  };
  assert.equal(outcome(early).extended, false);
  for (const [direction, end] of [
    ["up", "ended"],
    ["down", "downloaded"],
  ]) {
    // Keep the byte sum, fast first five windows and tail identical.
    // A single silent second still disqualifies the sustained trial.
    const paused = structuredClone(trial);
    const seconds = paused.payloadBins[direction];
    seconds[8] += seconds[7];
    seconds[7] = 0;
    const measured = outcome(paused);
    assert.equal(measured.extended, false);
    assert.equal(measured.meetsWindowTarget, false);
    assert.equal(measured.upload.recoveredBySecond, 5);
    assert.equal(measured.download.recoveredBySecond, 3);

    // The final bin starts 15 seconds from the shaper clock. Allow
    // the measured arming offset, never the other leg's longer tail.
    const boundary = { ...trial, [end]: [14998], armMs: 2 };
    assert.equal(outcome(boundary).extended, true);
    report("duplex", modes({ ...boundary, armMs: 1 }), options, true);
  }
  for (const change of [
    { limitMbps: 25 },
    { payloadBins: undefined },
    { payloadBins: { ...trial.payloadBins, up: [0, 200] } },
  ])
    report("duplex", modes({ ...trial, ...change }), options, true);
});
test("counts only overlapping receive seconds and validates separate upload clients, grants and PTY probes", () => {
  const row = {
    upload: true,
    duplex: true,
    leg: "host",
    egress: "adaptive",
    parallel: 3,
    uploadDevices: 3,
    connections: 4,
    metered: false,
    delayMs: 40,
    limitMbps: 8,
    downMbps: 8,
    pauseUploadMs: 0,
    pausedStream: null,
    fairIngress: false,
    ingressMbps: 0,
    completedByStream: [750, 650, 700],
    ended: [650, 700, 750],
    totalMs: 750,
    verifiedBytes: 3000,
    reads: 3,
    echoes: 3,
    probes: [
      [250, 111, 120],
      [500, 123, 135],
      [750, 45, 50],
    ],
    maxCadenceSlipMs: 0,
    terminal: { p95: 123 },
    grants: { p95: 135 },
    commandMs: 62,
    eventMs: 65,
    uploadStats: Array(3).fill({ grants: 1, grantBytes: 1030, creditWaitMs: 8 }),
    receivedByStream: [[1000], [1000], [1000]],
  };
  const result = report("uploads", [row]);
  assert.equal(result.pooled.p95, 123);
  assert.equal(result.medianGoodputMbps, 0.032);
  const withdrawal = {
    ...row,
    sessionPreserved: true,
    fairIngress: true,
    ingressMbps: 2,
    ingress: [],
    ingressRollback: { atMs: 250, queuedBytes: 34000, elapsedMs: 2 },
  };
  assert.equal(report("uploads", [withdrawal]).rounds[0].withdrawBytes, 34000);
  report("uploads", [{ ...withdrawal, sessionPreserved: false }], [], true);
  assert.equal(result.rounds[0].senders[0].lastMs, 750);
  assert.equal(result.rounds[0].share.jain, null);
  const single = {
    ...row,
    uploadDevices: 1,
    connections: 2,
    uploadStats: [{ grants: 3, grantBytes: 3090, creditWaitMs: 24 }],
  };
  assert.equal(report("uploads", [single]).rounds[0].senders[0].payload, 3000);
  const times = Array.from({ length: 128 }, (_, i) => [(i + 1) * 250, 123, 135]);
  const common = {
    ...row,
    totalMs: 32000,
    completedByStream: [32000, 32000, 32000],
    ended: [32000, 32000, 32000],
    reads: times.length,
    echoes: times.length,
    probes: times,
    receivedByStream: Array(3).fill([50, ...Array(30).fill(30), 50]),
  };
  const fairness = (r) => report("uploads", [r]).rounds[0].share;
  assert.deepEqual(fairness(common), { seconds: 30, receivedBytes: [900, 900, 900], jain: 1, qualified: true });
  const stalled = {
    ...common,
    receivedByStream: [...common.receivedByStream.slice(0, 2), [500, ...Array(30).fill(0), 500]],
  };
  assert.equal(fairness(stalled).qualified, false);
  assert.equal(fairness({ ...common, pauseUploadMs: 500, pausedStream: 0 }).qualified, false);
  for (const change of [
    { leg: "device" },
    { connections: 3 },
    { verifiedBytes: 3003 },
    { reads: 0 },
    { ingressMbps: 7.6 },
    { terminal: { p95: "private-token" } },
    { ended: [650, 700, "private-token"] },
    { maxCadenceSlipMs: 5 },
    { receivedByStream: [] },
    { pausedStream: 3 },
    { uploadStats: [] },
    { uploadStats: Array(3).fill({ grants: 0, grantBytes: 1, creditWaitMs: 0 }) },
  ])
    report("uploads", [row, { ...row, ...change }], [], true);
});

test("explains the confirmation limit before starting a metered workspace trial", () => {
  const file = fileURLToPath(new URL("./bench-relay-shared.ts", import.meta.url));
  const run = spawnSync(
    process.execPath,
    [file, "--workspace-host", "--metered", "--layouts=split", "--mib=10", "--probes=1"],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(run.error, undefined);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /RangeError: --workspace-host --metered requires --mib <= 5\./);
  assert.match(run.stderr, /relay_large_media/);
  assert.doesNotMatch(run.stderr, /"stage":"transfer"/);
});

test("counts scheduled probes against the observed file overlap without discarding late requests", () => {
  const row = {
    run: 1,
    mode: "off",
    layout: "split",
    upload: false,
    hostConnections: 1,
    deviceConnections: 3,
    files: 2,
    bytes: 1000,
    firstAt: [50, 200],
    times: [300, 400],
    goodputMbps: 0.04,
    commonSeconds: 0,
    jain: null,
    probeIntervalMs: 100,
    samples: [50, 60, 70, 80, 900],
    p95: 900,
    slip: [1, 0, -0.5, 0, 20],
  };
  const compare = (change) => [row, { ...row, mode: "adaptive", ...change }];
  const [control, adaptive] = report("shared", compare({ slip: [1, 0, 0, -1, 20] }));
  assert.deepEqual(control.rounds[0].probeCoverage, { byPendingFiles: [2, 0, 3], duringCommonInterval: 2 });
  assert.deepEqual(adaptive.rounds[0].probeCoverage, { byPendingFiles: [1, 2, 2], duringCommonInterval: 1 });
  assert.equal(control.rounds[0].p95, 900);
  assert.equal(adaptive.pooled.count, 5);
  const shifted = { ...row, probeOffsetMs: 100 };
  const shiftedPair = [shifted, { ...shifted, mode: "adaptive" }];
  const round = report("shared", shiftedPair)[0].rounds[0];
  assert.equal(round.slipMs, 20);
  assert.equal(round.p95, 900);
  assert.deepEqual(round.probeCoverage, { byPendingFiles: [2, 2, 1], duringCommonInterval: 1 });
  report("shared", compare({ probeOffsetMs: 0 }));
  report("shared", compare({ probeOffsetMs: 1 }), [], true);
  for (const probeOffsetMs of [-1, 0.5, null, 300001]) {
    report(
      "shared",
      shiftedPair.map((r) => ({ ...r, probeOffsetMs })),
      [],
      true,
    );
  }
  report(
    "shared",
    shiftedPair.map((r) => ({ ...r, probeIntervalMs: undefined })),
    [],
    true,
  );
  for (const change of [
    { probeIntervalMs: undefined },
    { probeIntervalMs: 200 },
    { slip: [110, 0, 0, 0, 0] },
    { slip: [-110, 0, 0, 0, 0] },
    { firstAt: [10, 401] },
    { firstAt: [10] },
  ])
    report("shared", compare(change), [], true);
});

test("separates authorized workspace downloads from generated bodies and verifies every grant probe", () => {
  const traffic = { fromDeviceMessages: 3, fromHostMessages: 2, fromHostBytes: 1010, fromDeviceBytes: 100 };
  const active = {
    phase: "active",
    ms: 100,
    cpuMs: 10,
    rss: 16000,
    pulls: null,
    bodyBytes: 1000,
    queries: 4,
    fileResponses: 1,
    grantResponses: 3,
  };
  const idle = {
    phase: "idle",
    ms: 100,
    cpuMs: 0,
    pulls: null,
    bodyBytes: 0,
    queries: 0,
    fileResponses: 0,
    grantResponses: 0,
  };
  const row = {
    run: 1,
    mode: "off",
    workspaceHost: true,
    pairedDevices: 2,
    hostSockets: 2,
    deviceSockets: 2,
    discoverySockets: 1,
    negotiate: true,
    metered: false,
    upload: false,
    files: 1,
    bytes: 1000,
    hostConnections: 1,
    deviceConnections: 2,
    layout: "split",
    samples: [40, 120, 55],
    p95: 120,
    times: [100],
    goodputMbps: 0.08,
    commonSeconds: 0,
    jain: null,
    slip: [-0.2, 1, 0],
    nodeUsage: { ms: 100, cpuMs: 7, rss: 3000 },
    traffic,
    hostUsage: active,
    idleMs: 100,
    idleWindow: { traffic, usage: { ms: 100, cpuMs: 1 }, hostUsage: idle },
  };
  const other = { ...row, mode: "adaptive" };
  const result = report("shared", [row, other])[1];
  assert.equal(result.workspaceHost, true);
  assert.equal(result.rounds[0].host.pulls, null);
  assert.equal(result.rounds[0].host.pairedDevices, 2);
  assert.equal(result.rounds[0].host.grantResponses, 3);
  for (const change of [
    { hostUsage: undefined },
    { pairedDevices: 1 },
    { hostSockets: 3 },
    { discoverySockets: 0 },
    { discoverySockets: 2, hostSockets: 3 },
    { deviceSockets: 3 },
    { negotiate: false },
    { workspaceHost: "private-token" },
    { hostUsage: { ...active, pulls: 2 } },
    { hostUsage: { ...active, fileResponses: 0 } },
    { hostUsage: { ...active, grantResponses: 1 } },
    { hostUsage: { ...active, bodyBytes: 0 } },
    { hostUsage: { ...active, queries: 5 } },
    { idleWindow: { ...row.idleWindow, hostUsage: { ...idle, grantResponses: 1 } } },
  ])
    report("shared", [row, { ...other, ...change }], [], true);
  const synthetic = {
    ...row,
    workspaceHost: undefined,
    pairedDevices: undefined,
    hostSockets: undefined,
    deviceSockets: undefined,
    discoverySockets: undefined,
    hostUsage: { ...active, pulls: 2, fileResponses: undefined, grantResponses: undefined },
    idleWindow: {
      ...row.idleWindow,
      hostUsage: { ...idle, pulls: 0, fileResponses: undefined, grantResponses: undefined },
    },
  };
  report("shared", [synthetic, other], [], true);
  for (const change of [
    { pairedDevices: 1 },
    { negotiate: false },
    { workspaceHost: "private-token" },
    { workspaceHost: undefined, pairedDevices: undefined },
  ])
    report(
      "shared",
      [
        { ...row, ...change },
        { ...other, ...change },
      ],
      [],
      true,
    );
});
