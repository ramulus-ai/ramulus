import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// On the fixed 60 Hz panel multiple acknowledgements of one refresh can
// differ by a few microseconds, including a small reversal in draw order.
const REPORT_SKEW_NS = 5_000n;
const DISPLAY_HZ = 60;
const INTERVAL_NS = 1e9 / DISPLAY_HZ;

// P95 can hide infrequent holds. Count them independently on each clock
// without attributing a late report to a particular source gap.
function gapsOver25Ms(gaps) {
  return gaps.reduce((count, gap) => count + Number(gap > 25), 0);
}

function timing(values) {
  if (!values.length) return { p50: null, p95: null, max: null };
  values.sort((a, b) => a - b);
  return {
    p50: values[Math.ceil(values.length * 0.5) - 1],
    p95: values[Math.ceil(values.length * 0.95) - 1],
    max: values.at(-1),
  };
}

// A draw that lost its refresh still has useful pipeline timings. Keep it
// separate from the final draw and use each draw's own acknowledgement.
function presentationTimes(rows) {
  const durations = (start, end, sample = rows) => timing(sample.map((row) => Number(row[end] - row[start]) / 1e6));
  const waits = rows.filter((row) => row.wait !== undefined);
  return {
    count: rows.length,
    drawToSubmit: durations("draw", "submit"),
    submitToDrawSwap: durations("submit", "swap"),
    drawSwapToReport: durations("swap", "report"),
    submitToReport: durations("submit", "report"),
    waitCount: waits.length,
    drawSwapToWait: durations("swap", "wait", waits),
    waitToReport: durations("wait", "report", waits),
  };
}

// Source IDs come from the numbered pictures, unwrapped before selecting the
// measurement window. Capture timestamps and trace clocks have different epochs.
export function cadence(source, csv) {
  const ids = new Map();
  let ambiguous = 0;
  const sourceGaps = [];
  let lastChange;
  let last;
  let minPhase = 0;
  let maxPhase = 0;
  for (const [id, capture] of source) {
    assert(Number.isSafeInteger(id) && Number.isSafeInteger(capture), "Expected integer ID and capture time");
    assert(!last || (id >= last.id && capture >= last.capture), "Out-of-order source");
    // The phase range is independent of either clock's origin. Keep the
    // scaled microseconds integral until the final comparison so a full
    // interval of drift cannot round down. Include trailing repeats.
    const phase = (capture - source[0][1]) * DISPLAY_HZ - (id - source[0][0]) * 1e6;
    minPhase = Math.min(minPhase, phase);
    maxPhase = Math.max(maxPhase, phase);
    // Repeated copies of one picture cannot end a visible hold.
    if (last?.id !== id) {
      if (lastChange !== undefined) sourceGaps.push((capture - lastChange) / 1000);
      lastChange = capture;
    }
    // Distinct publications can carry the same microsecond stamp. A
    // timestamp alone cannot identify which of those pictures was drawn.
    const key = String(capture);
    if (!ids.has(key)) ids.set(key, id);
    else if (ids.get(key) !== undefined && ids.get(key) !== id) {
      ids.set(key, undefined);
      ambiguous++;
    }
    last = { id, capture };
  }
  assert(ids.size > 1, "Need at least two distinct publication times");
  const [firstId, firstCapture] = source[0];
  const [header, ...rows] = csv.trim().replaceAll('"', "").split(/\r?\n/);
  assert(header.startsWith("capture_us,draw_ns,matches,report_ns,"), "Expected device-video-presentation.sql output");
  const columns = header.split(",");
  const submitColumn = columns.indexOf("submit_ns");
  const swapColumn = columns.indexOf("draw_swap_ns");
  const waitColumn = columns.indexOf("wait_ns");
  const staged = submitColumn >= 0;
  assert(staged ? swapColumn >= 0 : swapColumn < 0 && waitColumn < 0, "Expected submission and draw-and-swap columns");
  const superseded = [];
  const replacements = [];
  const confirmed = [];
  const reports = new Map();
  // A repeated picture may get its only confirmation on a later draw.
  // Track distinct IDs at each step before assigning missing pictures.
  const drawn = new Set();
  const matched = new Set();
  let unmatched = 0;
  let merged = 0;
  let previous;
  for (const line of rows) {
    const cells = line.split(",");
    const [capture, draw, matches, report] = cells;
    assert(/^\d+$/.test(capture) && /^\d+$/.test(matches), "Malformed draw");
    if (+capture < firstCapture || +capture > last.capture) continue;
    const id = ids.get(capture);
    if (id !== undefined) drawn.add(id);
    if (matches !== "1") {
      unmatched++;
      continue;
    }
    assert(/^\d+$/.test(report), "Missing display report");
    if (id !== undefined) matched.add(id);
    const time = BigInt(report);
    assert(/^\d+$/.test(draw) && BigInt(draw) <= time, "Invalid draw time");
    const frame = { id, capture: +capture, draw: BigInt(draw), report: time, shared: false };
    if (staged) {
      assert(/^\d+$/.test(cells[submitColumn]) && /^\d+$/.test(cells[swapColumn]), "Missing presentation stage");
      frame.submit = BigInt(cells[submitColumn]);
      frame.swap = BigInt(cells[swapColumn]);
      assert(
        frame.draw <= frame.submit && frame.submit <= frame.swap && frame.swap <= time,
        "Invalid presentation order",
      );
      const wait = cells[waitColumn];
      if (wait && wait !== "[NULL]") {
        assert(/^\d+$/.test(wait), "Invalid presentation wait");
        frame.wait = BigInt(wait);
        assert(frame.swap <= frame.wait && frame.wait <= time, "Invalid presentation wait");
      }
    }
    // Anchor the group at its first timestamp so skew cannot accumulate.
    if (previous === undefined || time > previous + REPORT_SKEW_NS) {
      previous = time;
    } else {
      assert(time >= previous - REPORT_SKEW_NS, "Out-of-order presentation");
      merged++;
      frame.shared = true;
      const earlier = reports.get(previous);
      if (staged && earlier.id !== undefined) superseded.push(earlier);
    }
    // Keep the winning draw's own report time. The first timestamp in a
    // group is only a cadence anchor and can belong to a superseded draw.
    reports.set(previous, frame);
  }

  const visible = new Set();
  let unknown = 0;
  let run = 0;
  let longest = 0;
  let breaks = 0;
  let firstBreak = null;
  const reportGaps = [];
  const drawDelays = [];
  let interrupted = false;
  let prior;
  for (const [time, frame] of reports) {
    const { id, capture, draw, report } = frame;
    if (id === undefined) {
      unknown++;
      interrupted = true;
      continue;
    }
    if (staged && frame.shared) replacements.push(frame);
    if (visible.has(id)) {
      interrupted = true;
      continue;
    }
    if (prior) {
      const gap = Number(time - prior.time);
      reportGaps.push(gap / 1e6);
      // The benchmark display reports a fixed 60 Hz cadence, rounded to
      // microseconds. A missed number or missed refresh ends the run.
      if (!interrupted && id === prior.id + 1 && Math.abs(gap - INTERVAL_NS) <= 3000) {
        run++;
      } else {
        run = 0;
        breaks++;
        // Compare intervals within each clock. A late presentation can
        // add a refresh of latency even when every picture was delivered.
        firstBreak ??= {
          previousId: prior.id,
          id,
          interveningReport: interrupted,
          captureGapMs: (capture - prior.capture) / 1000,
          drawGapMs: Number(draw - prior.draw) / 1e6,
          reportGapMs: gap / 1e6,
        };
      }
      longest = Math.max(longest, run);
    }
    visible.add(id);
    drawDelays.push(Number(report - draw) / 1e6);
    if (staged) confirmed.push(frame);
    interrupted = false;
    prior = { id, time, capture, draw };
  }
  const seconds = (last.capture - firstCapture) / 1e6;
  const published = sourceGaps.length + 1;
  const sourceTiming = timing(sourceGaps);
  const reportTiming = timing(reportGaps);
  const drawTiming = timing(drawDelays);
  return {
    seconds,
    sourceFps: (last.id - firstId) / seconds,
    observedFps: (published - 1) / seconds,
    ambiguous,
    sourceP95GapMs: sourceTiming.p95,
    sourceMaxGapMs: sourceTiming.max,
    sourceGapsOver25Ms: gapsOver25Ms(sourceGaps),
    sourcePhaseRangeMs: (maxPhase - minPhase) / DISPLAY_HZ / 1000,
    published,
    unobserved: last.id - firstId + 1 - published,
    unmatched,
    merged,
    unknown,
    reported: visible.size,
    missing: published - visible.size,
    withoutDraw: published - drawn.size,
    drawnWithoutReport: drawn.size - matched.size,
    mergedOnly: matched.size - visible.size,
    reportedFps: Math.max(0, visible.size - 1) / seconds,
    p95GapMs: reportTiming.p95,
    maxGapMs: reportTiming.max,
    reportGapsOver25Ms: gapsOver25Ms(reportGaps),
    drawToReportP50Ms: drawTiming.p50,
    drawToReportP95Ms: drawTiming.p95,
    drawToReportMaxMs: drawTiming.max,
    presentationMs: staged
      ? {
          confirmed: presentationTimes(confirmed),
          superseded: presentationTimes(superseded),
          replacements: presentationTimes(replacements),
        }
      : null,
    longest60HzIntervals: longest,
    breaks60Hz: breaks,
    firstBreak,
    // Require the whole scored interval, including both edges. Do not
    // let one long clean stretch mask a missing first or last picture.
    continuous60Hz:
      longest >= 120 * DISPLAY_HZ &&
      longest === last.id - firstId &&
      maxPhase - minPhase < 1e6 &&
      !ambiguous &&
      !unmatched &&
      !merged &&
      reports.size === visible.size,
  };
}

if (import.meta.main) {
  const [, , input, trace, flag, ...extra] = process.argv;
  assert(!extra.length && (flag === undefined || flag === "--require-60hz"), "Expected [--require-60hz]");
  const result = cadence(JSON.parse(readFileSync(input, "utf8")), readFileSync(trace, "utf8"));
  console.log(JSON.stringify(result, null, 2));
  if (flag && !result.continuous60Hz) process.exitCode = 1;
}
