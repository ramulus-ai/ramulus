import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { cadence } from "./device-video-cadence.mjs";

function traceQuery(db, file) {
  const sql = readFileSync(new URL(file, import.meta.url), "utf8").trim();
  const query = sql.lastIndexOf(";", sql.length - 2) + 1;
  db.exec(sql.slice(0, query));
  return db.prepare(sql.slice(query)).all();
}

function traceRows(record) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE slice(id INTEGER PRIMARY KEY, name TEXT, ts INTEGER, dur INTEGER, arg_set_id INTEGER, parent_id INTEGER);
      CREATE TABLE args(arg_set_id INTEGER, flat_key TEXT, int_value INTEGER);
    `);
    const args = new Map();
    db.function("extract_arg", (id, key) => args.get(id)?.[key] ?? null);
    const insert = db.prepare("INSERT INTO slice VALUES (?, ?, ?, ?, ?, ?)");
    function span(name, start, duration, values = {}, parent = null) {
      const id = args.size + 1;
      args.set(id, values);
      insert.run(id, name, start, duration, id, parent);
      return id;
    }
    const mark = (at, capture, parent) => span(`preview-${capture}`, at, 0, {}, parent);
    function frame(i, end, reported, draw, reporters = [null]) {
      const t = 20 * i;
      const surface = 9_007_199_254_740_992n + BigInt(i);
      const display = -surface;
      const step = (name, start, duration, parent) =>
        span(
          "Graphics.Pipeline",
          t + start,
          duration,
          {
            "chrome_graphics_pipeline.step": `STEP_${name}`,
            "chrome_graphics_pipeline.surface_frame_trace_id": surface,
            "chrome_graphics_pipeline.display_trace_id": display,
          },
          parent,
        );
      step("RECEIVE_BEGIN_FRAME", 0, 1);
      step("GENERATE_COMPOSITOR_FRAME", 2, 3, draw);
      step("SUBMIT_COMPOSITOR_FRAME", 3, 1);
      step("RECEIVE_COMPOSITOR_FRAME", 4, 1);
      step("DRAW_AND_SWAP", 5, 3);
      const aggregate = step("SURFACE_AGGREGATION", 6, 1);
      db.prepare("INSERT INTO args VALUES (?, 'chrome_graphics_pipeline.aggregated_surface_frame_trace_ids', ?)").run(
        aggregate,
        surface,
      );
      for (const reporter of reporters) {
        span("SubmitCompositorFrameToPresentationCompositorFrame", t + 3, end - t - 3, {}, reporter);
      }
      const swap = span("Graphics.Pipeline.DrawAndSwap", t + 7, end - t - 7);
      span("WaitForPresentation", t + 8, 0, {}, swap);
      if (i === 1) span("WaitForPresentation", t + 9, 0, {}, swap);
      if (reported) span("Display::FrameDisplayed", end, 0);
    }

    record({ span, frame, mark });
    return traceQuery(db, "./device-video-presentation.sql");
  } finally {
    db.close();
  }
}

test("only counts unambiguous compositor reports and keeps shared times visible", () => {
  const rows = traceRows(({ frame, mark }) => {
    for (let i = 0; i < 4; i++) mark(20 * i + 1, 100 + i);
    frame(0, 36, true);
    frame(1, 36, true);
    frame(2, 55, false);
    frame(3, 77, true);
    mark(61, 200);
  });
  assert.deepEqual(
    rows.map(({ report_ns }) => report_ns),
    [36, 36, null, null, null],
  );
  assert.equal(rows[1].report_gap_ms, 0);
  assert.equal(rows[2].matches, 0);
  assert.deepEqual(
    rows.map(({ submit_ns, draw_swap_ns, wait_ns }) => [submit_ns, draw_swap_ns, wait_ns]),
    [
      [3, 7, 8],
      [23, 27, null],
      [null, null, null],
      [null, null, null],
      [null, null, null],
    ],
  );
});

function deferredDraw({
  mutate = {},
  missingParent = false,
  duplicate = false,
  extraDraw = false,
  reported = true,
} = {}) {
  return traceRows(({ span, frame, mark }) => {
    const id = 9_007_199_254_740_993n;
    const main = { "main_frame_pipeline.main_frame_id": id };
    span("SendBeginMainFrame", 0, 0, {
      ...main,
      "main_frame_pipeline.begin_frame_id.source_id": 42,
      "main_frame_pipeline.begin_frame_id.sequence_number": 10,
    });
    const begin = span("ProxyMain::BeginMainFrame", 0, 6, main);
    mark(1, 100, missingParent ? null : begin);
    // A different commit generates a surface inside this mark's refresh.
    frame(0, 16, true, span("MainFrame.Draw", 2, 4, { "main_frame_pipeline.main_frame_id": id - 1n }));
    const reporter = (changes) =>
      span("PipelineReporter", 0, 36, {
        "frame_reporter.frame_source": 42,
        "frame_reporter.frame_sequence": 10,
        "frame_reporter.display_trace_id": -id,
        "frame_reporter.state": "STATE_PRESENTED_ALL",
        ...changes,
      });
    const reports = [reporter(mutate), reporter({ "frame_reporter.state": "STATE_PRESENTED_PARTIAL" })];
    if (duplicate) reports.push(reporter({}));
    frame(1, 36, reported, span("MainFrame.Draw", 22, 4, main), reports);
    if (extraDraw) frame(2, 56, false, span("MainFrame.Draw", 42, 4, main));
  })[0];
}

test("follows a later main-frame commit and ignores the simultaneous partial report", () => {
  const row = deferredDraw();
  assert.equal(row.matches, 1);
  assert.equal(row.submit_ns, 23);
  assert.equal(row.report_ns, 36);
});

test("requires unique main-frame and display evidence even with a plausible earlier time match", () => {
  for (const options of [
    { missingParent: true },
    { reported: false },
    { duplicate: true },
    { extraDraw: true },
    { mutate: { "frame_reporter.frame_source": 43 } },
    { mutate: { "frame_reporter.frame_sequence": 11 } },
    { mutate: { "frame_reporter.state": "STATE_PRESENTED_PARTIAL" } },
    { mutate: { "frame_reporter.display_trace_id": -9_007_199_254_740_992n } },
  ]) {
    assert.equal(deferredDraw(options).report_ns, null);
  }
});

test("an unfinished main frame cannot enable legacy time matching", () => {
  const [row] = traceRows(({ span, frame, mark }) => {
    const begin = span("ProxyMain::BeginMainFrame", 0, -1, { "main_frame_pipeline.main_frame_id": 123 });
    mark(1, 100, begin);
    frame(0, 16, true);
  });
  assert.equal(row.matches, 0);
  assert.equal(row.report_ns, null);
});

const header = '"capture_us","draw_ns","matches","report_ns","draw_to_report_ms","report_gap_ms"';
const stages = `${header},submit_ns,draw_swap_ns,wait_ns`;

test("separates a shared refresh by draw order and uses each frame's own pipeline clock", () => {
  const base = 10n ** 17n;
  const row = (capture, draw, submit, swap, wait, report) =>
    [
      capture,
      base + draw,
      1,
      base + report,
      0,
      0,
      base + submit,
      base + swap,
      wait === null ? "[NULL]" : base + wait,
    ].join(",");
  const result = cadence(
    [
      [1, 10],
      [2, 20],
      [3, 30],
      [3, 31],
      [4, 40],
    ],
    [
      stages,
      row(10, 0n, 1000001n, 1500001n, 3000000n, 40000000n),
      row(20, 14000000n, 15000000n, 16000000n, null, 40001000n),
      row(30, 30000000n, 31000000n, 32000000n, 33000000n, 39999000n),
      row(31, 50000000n, 50000000n, 50000000n, 50000000n, 56000000n),
      "40,57000000,0,[NULL],[NULL],[NULL],[NULL],[NULL],[NULL]",
    ].join("\n"),
  );
  const { superseded, replacements, confirmed } = result.presentationMs;
  assert.equal(superseded.count, 2);
  assert.equal(superseded.waitCount, 1);
  assert.equal(superseded.drawToSubmit.max, 1.000001);
  assert.equal(superseded.submitToDrawSwap.p50, 0.5);
  assert.equal(superseded.drawSwapToWait.p50, 1.499999);
  assert.equal(superseded.waitToReport.p50, 37);
  assert.equal(superseded.submitToReport.max, 38.999999);
  assert.equal(replacements.count, 1);
  assert.equal(replacements.waitToReport.p50, 6.999);
  assert.deepEqual(confirmed, replacements);
  assert.equal(result.drawToReportP50Ms, 9.999);
  assert.equal(result.unmatched, 1);
});

test("keeps legacy traces usable and rejects invalid stage clocks on uniquely matched reports", () => {
  const sample = [
    [1, 10],
    [2, 20],
  ];
  const row = "10,100,1,200,0,0";
  assert.equal(cadence(sample, [header, row].join("\n")).presentationMs, null);
  assert.throws(() => cadence(sample, `${header},wait_ns\n${row},150`), /Expected submission/);
  const check = (suffix) => cadence(sample, [stages, `${row},${suffix}`].join("\n"));
  assert.throws(() => check("110,[NULL],150"), /Missing presentation stage/);
  assert.throws(() => check("120,110,150"), /Invalid presentation order/);
  assert.throws(() => check("120,150,149"), /Invalid presentation wait/);
  assert.throws(() => check("120,150,201"), /Invalid presentation wait/);
  const result = check("120,150,[NULL]");
  assert.equal(result.presentationMs.confirmed.waitCount, 0);
  assert.equal(result.presentationMs.confirmed.waitToReport.p95, null);
  assert.equal(result.presentationMs.superseded.count, 0);
  assert.equal(result.reported, 1);
});

test("counts 120 seconds of consecutive reports above the safe integer range of the trace clock", () => {
  const source = Array.from({ length: 7201 }, (_, i) => [4094 + i, Math.round((i * 1e6) / 60)]);
  const rows = source.map(([, capture]) => {
    const time = 10n ** 17n + BigInt(capture) * 1000n;
    return `"${capture}",${time - 1000n},1,${time},0.001,0`;
  });
  const result = cadence(source, [header, ...rows].join("\n"));
  assert.equal(result.longest60HzIntervals, 7200);
  assert.equal(result.continuous60Hz, true);
  const extended = rows.map((row) => {
    const report = BigInt(row.split(",")[3]);
    return `${row},${report - 900n},${report - 700n},${report - 300n}`;
  });
  const { presentationMs, ...metrics } = cadence(source, [stages, ...extended].join("\n"));
  assert.deepEqual({ ...metrics, presentationMs: null }, result);
  assert.equal(presentationMs.confirmed.waitCount, 7201);
  assert.equal(presentationMs.confirmed.submitToReport.p95, 0.0009);
  assert.equal(presentationMs.confirmed.waitToReport.p50, 0.0003);
  assert.equal(presentationMs.replacements.count, 0);
  assert.ok(result.sourcePhaseRangeMs < 0.001);
  assert.equal(result.breaks60Hz, 0);
  assert.equal(result.firstBreak, null);
  assert.equal(result.reportedFps, 60);
  assert.equal(result.observedFps, 60);
  assert.equal(result.sourceP95GapMs, 16.667);
  assert.equal(result.p95GapMs, 16.667);
  assert.equal(result.drawToReportP95Ms, 0.001);
  assert.equal(result.missing, 0);
});

test("rejects one late refresh even with every ID, a 60 fps average and a clean two-minute prefix", () => {
  const source = Array.from({ length: 7204 }, (_, i) => [i, Math.round((i * 1e6) / 60)]);
  const rows = source.map(([id, capture]) => {
    const time = 10n ** 17n + BigInt(capture + (id > 7200 ? 16667 : 0)) * 1000n;
    return `${capture},${time - 1000n},1,${time},0.001,0`;
  });
  const result = cadence(source, [header, ...rows].join("\n"));
  assert.equal(result.reportedFps, 60);
  assert.equal(result.missing, 0);
  assert.equal(result.longest60HzIntervals, 7200);
  assert.equal(result.continuous60Hz, false);
  assert.equal(result.breaks60Hz, 1);
  assert.deepEqual(result.firstBreak, {
    previousId: 7200,
    id: 7201,
    interveningReport: false,
    captureGapMs: 16.667,
    drawGapMs: 33.334,
    reportGapMs: 33.334,
  });
});

test("requires full coverage including the first and last ID and rejects extra reports at the edges", () => {
  const source = Array.from({ length: 7202 }, (_, i) => [i, Math.round((i * 1e6) / 60)]);
  const rows = source.map(([, capture]) => `${capture},0,1,${capture * 1000},0,0`);
  const check = (data, reports) => cadence(data, [header, ...reports].join("\n")).continuous60Hz;
  assert.equal(check(source, rows), true);
  assert.equal(check(source.slice(0, 7200), rows), false);
  assert.equal(check(source, rows.slice(1)), false);
  assert.equal(check(source, rows.slice(0, -1)), false);
  assert.equal(check(source, [rows[0], ...rows]), false);
  assert.equal(check(source, [...rows, `${source.at(-1)[1]},0,1,120033333000,0,0`]), false);
});

test("separates a full interval of source drift from perfectly spaced display reports", () => {
  const times = Array.from({ length: 7201 }, (_, i) => Math.round((i * 1e6) / 60));
  const source = times.map((t, i) => [i, t]);
  source[301][1] += 16_666;
  source[302][1] += 8_333;
  const rows = source.map(([id, capture]) => `${capture},0,1,${times[id] * 1000},0,0`);
  const result = cadence(source, [header, ...rows].join("\n"));
  assert.equal(result.reportedFps, 60);
  assert.equal(result.breaks60Hz, 0);
  assert.equal(result.sourcePhaseRangeMs, 1000 / 60);
  assert.equal(result.continuous60Hz, false);
});

test("times only the first visible copy of a picture using its own draw and report", () => {
  const source = [
    [1, 10],
    [2, 20],
    [2, 21],
    [3, 30],
    [4, 40],
  ];
  const rows = [
    "10,0,1,50000000,50,0",
    "20,40001000,1,50001000,10,0",
    "21,41000000,1,66667000,25.667,0",
    '30,70000000,0,"[NULL]",0,0',
    "40,80000000,1,100000000,20,0",
  ];
  const result = cadence(source, [header, ...rows].join("\n"));
  assert.equal(result.reported, 2);
  assert.equal(result.drawToReportP50Ms, 10);
  assert.equal(result.drawToReportP95Ms, 20);
  assert.equal(result.drawToReportMaxMs, 20);
});

test("surfaces a stalled source even when catch-up bursts average 60 fps", () => {
  const source = Array.from({ length: 61 }, (_, i) => [i, Math.round((i * 1e6) / 60)]);
  source[30][1] = 516_666;
  source.splice(30, 0, [29, 500_000]);
  const rows = source.map(([, capture]) => `${capture},0,1,${capture * 1000},0,0`);
  const result = cadence(source, [header, ...rows].join("\n"));
  assert.equal(result.sourceFps, 60);
  assert.equal(result.observedFps, 60);
  // The two catch-up draws are only a microsecond apart.
  assert.equal(result.merged, 1);
  assert.equal(result.reportedFps, 59);
  assert.equal(result.sourceP95GapMs, 16.667);
  assert.equal(result.sourceMaxGapMs, 33.333);
  assert.equal(result.sourceGapsOver25Ms, 1);
  assert.equal(result.reportGapsOver25Ms, 1);
  assert.equal(result.maxGapMs, 33.333);
  assert.equal(result.longest60HzIntervals, 29);
});

test("counts long holds on each clock separately, excluding the 25 ms boundary", () => {
  const source = [
    [1, 0],
    [2, 25_000],
    [3, 50_001],
  ];
  const reports = [header, "0,0,1,100000000,0,0", "25000,0,1,125000000,0,0", "50001,0,1,141667000,0,0"];
  const result = cadence(source, reports.join("\n"));
  assert.equal(result.sourceGapsOver25Ms, 1);
  assert.equal(result.reportGapsOver25Ms, 0);
  reports[2] = "25000,0,1,125000001,0,0";
  source[2][1] = 50_000;
  reports[3] = "50000,0,1,141667000,0,0";
  const delayed = cadence(source, reports.join("\n"));
  assert.equal(delayed.sourceGapsOver25Ms, 0);
  assert.equal(delayed.reportGapsOver25Ms, 1);
});

test("separates missed source IDs, unmatched draws, merged presentations and repeated pictures", () => {
  const source = [
    [1, 10],
    [2, 20],
    [2, 21],
    [4, 40],
    [5, 50],
    [6, 60],
    [7, 70],
    [8, 80],
  ];
  const csv = [
    header,
    "1,0,1,1,0,0",
    "10,1,1,100,0,0",
    "20,2,1,100,0,0",
    "21,3,1,16667100,0,0",
    "30,4,1,33334100,0,0",
    '40,5,2,"[NULL]",0,0',
    "50,6,1,50001100,0,0",
    "60,7,1,66668100,0,0",
    "70,8,1,100002100,0,0",
    "80,9,1,116669100,0,0",
    "81,10,1,133336100,0,0",
  ].join("\r\n");
  const result = cadence(source, csv);
  assert.equal(result.published, 7);
  assert.ok(result.observedFps < result.sourceFps);
  assert.equal(result.sourceMaxGapMs, 0.02);
  assert.equal(result.unobserved, 1);
  assert.equal(result.merged, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.unmatched, 1);
  assert.equal(result.reported, 5);
  assert.equal(result.missing, 2);
  assert.equal(result.longest60HzIntervals, 1);
  assert.equal(result.maxGapMs, 50.001);
});

test("separates missing draw evidence, unconfirmed draws and pictures superseded on the same refresh", () => {
  const source = [
    [0, 10],
    [1, 20],
    [1, 21],
    [2, 30],
    [3, 40],
    [4, 50],
    [4, 51],
  ];
  const rows = [
    '10,0,0,"[NULL]",0,0',
    '20,1,2,"[NULL]",0,0',
    "21,2,1,10000,0,0",
    "30,3,1,12000,0,0",
    "50,4,1,14000,0,0",
    "51,5,1,16676667,0,0",
  ];
  const result = cadence(source, [header, ...rows].join("\n"));
  assert.equal(result.withoutDraw, 1);
  assert.equal(result.drawnWithoutReport, 1);
  assert.equal(result.mergedOnly, 2);
  assert.equal(result.reported, 1);
  assert.equal(result.missing, result.withoutDraw + result.drawnWithoutReport + result.mergedOnly);
});

test("counts the last draw once across near-coincident reports in either order", () => {
  const source = Array.from({ length: 5 }, (_, i) => [i, i * 10]);
  const rows = [10000, 14000, 9000, 16676667, 33343333].map((ns, i) => `${i * 10},0,1,${ns},0,0`);
  const result = cadence(source, [header, ...rows].join("\n"));
  assert.equal(result.merged, 2);
  assert.equal(result.reported, 3);
  assert.equal(result.longest60HzIntervals, 2);
});

test("does not credit either ID when two pictures share a capture stamp", () => {
  const source = [
    [1, 10],
    [2, 20],
    [3, 20],
    [3, 20],
    [4, 40],
  ];
  const csv = [header, "10,1,1,10000,0,0", "20,2,1,16676667,0,0", "40,3,1,33343333,0,0"].join("\n");
  const result = cadence(source, csv);
  assert.equal(result.published, 4);
  assert.equal(result.ambiguous, 1);
  assert.equal(result.withoutDraw, 2);
  assert.equal(result.drawnWithoutReport, 0);
  assert.equal(result.mergedOnly, 0);
  assert.equal(result.unknown, 1);
  assert.equal(result.reported, 2);
  assert.equal(result.longest60HzIntervals, 0);
  assert.throws(() => cadence(source.slice(1, 4), header), /distinct publication times/);
});

test("never infers motion from absent reports or accepts reversed source and presentation clocks", () => {
  const source = [
    [1, 10],
    [2, 20],
  ];
  const empty = cadence(source, header);
  assert.equal(empty.reportedFps, 0);
  assert.equal(empty.maxGapMs, null);
  assert.equal(empty.drawToReportP95Ms, null);
  assert.equal(empty.p95GapMs, null);
  assert.equal(empty.missing, 2);
  assert.throws(() => cadence(source.toReversed(), header), /Out-of-order source/);
  assert.throws(() => cadence(source, `${header}\n10,2,1,1,0,0`), /Invalid draw time/);
  assert.throws(() => cadence(source, `${header}\n10,1,1,10000,0,0\n20,2,1,99,0,0`), /Out-of-order presentation/);
});

function androidWaits(extra) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE process(upid INTEGER, pid INTEGER, name TEXT);
      CREATE TABLE thread(utid INTEGER, tid INTEGER, upid INTEGER);
      CREATE TABLE thread_track(id INTEGER, utid INTEGER);
      CREATE TABLE slice(id INTEGER PRIMARY KEY, track_id INTEGER, name TEXT, ts INTEGER, dur INTEGER);
      CREATE TABLE thread_state(utid INTEGER, state TEXT, ts INTEGER, dur INTEGER);
      INSERT INTO process VALUES (1, 10, 'test'), (2, 20, 'test');
      INSERT INTO thread VALUES (1, 10, 1), (2, 11, 1), (3, 12, 1), (4, 21, 2);
      INSERT INTO thread_track VALUES (11, 1), (12, 2), (13, 3), (14, 4);
      INSERT INTO slice VALUES
        (1, 11, 'postAndWait', 100, 20000000),
        (2, 11, 'postAndWait', 50000000, 16666666),
        (3, 12, 'postAndWait', 100, 40000000),
        (4, 14, 'DrawFrames 1', 0, 30000000),
        (5, 12, 'DrawFrames 2', 0, 100),
        (6, 12, 'DrawFrames 3', 101, 50000000);
      ${extra}
    `);
    return traceQuery(db, "./device-video-android.sql");
  } finally {
    db.close();
  }
}

test("clips Android scheduling and buffer waits independently to the previous draw", () => {
  const rows = androidWaits(`
    INSERT INTO slice VALUES
      (7, 12, 'DrawFrames 4', 25, 1075),
      (8, 12, 'dequeueBuffer - surface', 50, 2000),
      (9, 12, 'dequeueBuffer', 50, 300),
      (10, 12, 'dequeueBuffer', 1000, 200),
      (11, 13, 'dequeueBuffer', 0, 2000);
    INSERT INTO thread_state VALUES
      (2, 'Running', 50, 100), (2, 'R+', 150, 50), (2, 'S', 200, 800),
      (2, 'D', 1000, 300), (3, 'S', 0, 2000), (2, 'S', 300, -1);
  `);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { ...rows[0] },
    {
      app: "test",
      upid: 1,
      wait_start_ns: 100,
      wait_ns: 20000000,
      matches: 1,
      overlap_ns: 1000,
      sampled_ns: 1000,
      running_ns: 50,
      runnable_ns: 50,
      sleeping_ns: 800,
      uninterruptible_ns: 100,
      dequeue_ns: 350,
    },
  );
});

test("keeps unmatched, ambiguous and unsampled Android render waits distinct", () => {
  const [missing] = androidWaits("");
  assert.equal(missing.matches, 0);
  assert.equal(missing.overlap_ns, null);
  const draw = "INSERT INTO slice VALUES (7, 12, 'DrawFrames 4', 50, 25000000);";
  const [untraced] = androidWaits(draw);
  assert.equal(untraced.overlap_ns, untraced.wait_ns);
  assert.equal(untraced.sampled_ns, null);
  assert.equal(untraced.sleeping_ns, null);
  const [ambiguous] = androidWaits(`${draw}
    INSERT INTO slice VALUES (8, 13, 'DrawFrames 5', 90, 2000);
    INSERT INTO thread_state VALUES (2, 'Running', 50, 200);
  `);
  assert.equal(ambiguous.matches, 2);
  assert.equal(ambiguous.overlap_ns, null);
  assert.equal(ambiguous.running_ns, null);
});
