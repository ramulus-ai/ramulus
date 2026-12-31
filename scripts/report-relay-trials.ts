/** Read local JSONL only. Print numeric aggregates, never the original rows.
 * pnpm exec node scripts/report-relay-trials.ts fairness < traced-downloads.jsonl
 * pnpm exec node scripts/report-relay-trials.ts shared < trials.jsonl
 * pnpm exec node scripts/report-relay-trials.ts duplex < trials.jsonl
 * pnpm exec node scripts/report-relay-trials.ts uploads < trials.jsonl
 * pnpm exec node scripts/report-relay-trials.ts quota --quota-units=100 < exercise.jsonl
 * pnpm exec node scripts/report-relay-trials.ts costs --budget-micros=1000000 < daily.jsonl
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Row = Record<string, unknown>;
function numeric(n: unknown) {
  assert(typeof n === "number" && Number.isFinite(n) && n >= 0, "Expected a nonnegative finite measurement");
  return n;
}
function integer(n: unknown) {
  const v = numeric(n);
  assert(Number.isSafeInteger(v));
  return v;
}
function positive(n: unknown) {
  const v = numeric(n);
  assert(v > 0);
  return v;
}
function samples(raw: unknown): number[] {
  assert(Array.isArray(raw) && raw.length > 0, "Missing samples");
  return raw.map(numeric);
}
function rank(values: number[], p: number) {
  assert(values.length > 0);
  return numeric(values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1]);
}
function stats(values: number[]) {
  return { count: values.length, p50: rank(values, 0.5), p95: rank(values, 0.95), max: rank(values, 1) };
}
function rows(source: number | string = 0) {
  const lines = readFileSync(source, "utf8").trim().split("\n");
  assert(lines.length > 0 && lines.length <= 10000);
  return lines.map((line, i) => {
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== "object" || Array.isArray(row) || row.failed === true) throw new Error();
      return row as Row;
    } catch {
      throw new Error(`Invalid or failed trial on line ${i + 1}`);
    }
  });
}
function hostUsage(row: Row, samples: number) {
  const workspace = row.workspaceHost === true;
  assert(workspace || (row.workspaceHost === undefined && row.pairedDevices === undefined));
  if (workspace) {
    assert(row.hostUsage && row.negotiate === true && row.upload === false && typeof row.metered === "boolean");
    assert(integer(row.pairedDevices) === integer(row.deviceConnections));
    assert(integer(row.deviceSockets) === row.deviceConnections);
    assert(
      integer(row.discoverySockets) <= 1 &&
        integer(row.hostSockets) === integer(row.hostConnections) + integer(row.discoverySockets),
    );
  }
  if (row.hostUsage === undefined) return null;
  assert(row.nodeUsage && row.mode !== "rust" && !row.upload);
  const active = row.hostUsage as Row;
  const files = integer(row.files);
  assert(active.phase === "active" && active.queries === samples + files);
  assert(active.bodyBytes === integer(row.bytes) * files);
  const idle = integer(row.idleMs) ? ((row.idleWindow as Row).hostUsage as Row) : undefined;
  if (row.idleMs) assert(idle?.phase === "idle" && idle.queries === 0 && idle.bodyBytes === 0);
  if (workspace) {
    assert(active.pulls === null && active.grantResponses === samples && active.fileResponses === files);
    if (idle) assert(idle.pulls === null && idle.grantResponses === 0 && idle.fileResponses === 0);
  } else {
    assert(active.fileResponses === undefined && active.grantResponses === undefined);
    assert(integer(active.pulls) === (Math.ceil(integer(row.bytes) / 65536) + 1) * files, "Unexpected source reads");
    if (idle) assert(idle.pulls === 0 && idle.fileResponses === undefined && idle.grantResponses === undefined);
  }
  const thread = active.threadCpuMs !== undefined;
  if (idle) assert((idle.threadCpuMs !== undefined) === thread);
  return {
    cpuMs: positive(active.cpuMs),
    threadCpuMs: thread ? positive(active.threadCpuMs) : null,
    idleThreadCpuMs: idle && thread ? numeric(idle.threadCpuMs) : null,
    ms: positive(active.ms),
    rss: integer(active.rss),
    pulls: workspace ? null : integer(active.pulls),
    ...(workspace
      ? {
          pairedDevices: integer(row.pairedDevices),
          discoverySockets: integer(row.discoverySockets),
          hostSockets: integer(row.hostSockets),
          fileResponses: files,
          grantResponses: samples,
        }
      : {}),
    queries: integer(active.queries),
    idleCpuMs: idle ? numeric(idle.cpuMs) : null,
    idleMs: idle ? positive(idle.ms) : null,
  };
}
function resources(row: Row) {
  const node = row.nodeUsage as Row;
  if (!node) return null;
  const traffic = (counters: unknown) => {
    const source = counters as Row;
    return {
      messages: integer(source.fromDeviceMessages) + integer(source.fromHostMessages),
      bytes: integer(source.fromDeviceBytes) + integer(source.fromHostBytes),
    };
  };
  const active = traffic(row.traffic);
  const egress = row.egress as Row | undefined;
  if (row.mode === "observe") {
    assert(egress && egress.timer === false && egress.timerFires === 0 && egress.grants === 0);
  }
  const idleMs = integer(row.idleMs);
  let idle: { ms: number; cpuMs: number; messages: number; bytes: number; schedulerWakes: number | null } | undefined;
  if (idleMs) {
    const window = row.idleWindow as Row;
    const usage = window.usage as Row;
    const total = traffic(window.traffic);
    if (row.mode === "observe") assert(window.schedulerTimer === false && window.schedulerWakes === 0);
    idle = {
      ms: positive(usage.ms),
      cpuMs: numeric(usage.cpuMs),
      messages: integer(total.messages - active.messages),
      bytes: integer(total.bytes - active.bytes),
      schedulerWakes: egress ? integer(window.schedulerWakes) : null,
    };
  }
  return {
    ms: positive(node.ms),
    cpuMs: numeric(node.cpuMs),
    endRss: integer(node.rss),
    ...active,
    schedulerWakes: egress ? integer(egress.timerFires) : null,
    idle,
  };
}
// Compute from the per-file bins independently of the benchmark's summary.
// The first and last partial seconds do not belong to the common interval.
function traceShare(row: Row, times: number[]) {
  const n = integer(row.deviceConnections) - 1;
  const files = times.length;
  const shared = integer(row.sharedSessions);
  assert(n > 0 && n <= 31 && shared <= n && (!row.sameKey || shared === n));
  const { layout, fileSeconds, seconds, buckets } = row;
  assert(layout === "same" || layout === "other" || layout === "split" || layout === "fanout");
  if (layout === "fanout") assert(n === 2 && files >= 3 && !shared);
  assert(files <= 32 && Array.isArray(fileSeconds) && fileSeconds.length === files);
  assert(Array.isArray(row.firstAt) && row.firstAt.length === files);
  assert(Array.isArray(seconds) && Array.isArray(buckets));
  const first = row.firstAt.map(numeric);
  const start = Math.ceil(Math.max(...first) / 1000);
  const end = Math.floor(Math.min(...times) / 1000);
  const duration = files ? Math.max(0, end - start) : 0;
  assert(row.commonSeconds === duration, "Incorrect common interval");
  const byKey: number[] = [];
  const totals: number[] = [];
  const bytes = integer(row.bytes);
  assert(bytes > 0 && bytes <= 64 * 1024 * 1024);
  const perFile = fileSeconds.map((raw, i) => {
    assert(Array.isArray(raw) && raw.length > 0);
    const bins = raw.map(integer);
    const initial = numeric(first[i]);
    const finish = positive(times[i]);
    assert(initial <= finish && bins.length - 1 <= Math.floor(finish / 1000));
    assert(bins.findIndex((v) => v > 0) === Math.floor(initial / 1000), "First byte differs from trace");
    let total = 0,
      common = 0;
    for (const [s, value] of bins.entries()) {
      total += value;
      totals[s] = (totals[s] ?? 0) + value;
      if (s >= start && s < end) common += value;
    }
    assert(total === bytes, "Incomplete file bins");
    const session = layout === "fanout" ? Number(i === files - 1) : layout === "split" ? i % n : 0;
    const key = Math.max(0, session - Math.max(0, shared - 1));
    byKey[key] = (byKey[key] ?? 0) + common;
    return common;
  });
  // Sparse aggregate arrays have JSON nulls for completely idle seconds.
  assert(
    seconds.length === totals.length && seconds.every((v, s) => (v === null ? 0 : integer(v)) === totals[s]),
    "Invalid aggregate bins",
  );
  assert(byKey.length === buckets.length && byKey.every((v, i) => v === buckets[i]), "Incorrect device grouping");
  return {
    files,
    keys: byKey.length,
    bytesByKey: byKey,
    minFileBytes: files ? Math.min(...perFile) : null,
    minMbps: duration ? (Math.min(...byKey) * 8) / duration / 1e6 : null,
    maxMbps: duration ? (Math.max(...byKey) * 8) / duration / 1e6 : null,
  };
}

function probeOffset(row: Row) {
  if (row.probeOffsetMs === undefined) return 0;
  const offset = integer(row.probeOffsetMs);
  assert(row.probeIntervalMs !== undefined && offset <= 300_000);
  return offset;
}

// Use one clock for transfer overlap and the phases of a link change.
function probeTimes(row: Row, slip: number[], offset: number) {
  if (row.probeIntervalMs === undefined) return;
  const interval = integer(row.probeIntervalMs);
  assert(interval > 0);
  const sent = slip.map((s, i) => offset + numeric(interval * (i + 1) + s));
  assert(
    sent.every((t, i) => i === 0 || t >= numeric(sent[i - 1])),
    "Probe times run backwards",
  );
  return sent;
}

// Retain every latency. Distinguish the requested workload from the
// portion that actually ran while the files were still being transferred.
function probeCoverage(row: Row, times: number[], sent: number[]) {
  if (!times.length) return;
  const first = samples(row.firstAt);
  assert(first.length === times.length && first.every((t, i) => t <= numeric(times[i])));
  const started = Math.max(...first);
  const firstEnd = Math.min(...times);
  const lastStart = row.paused ? positive((row.paused as Row).requestedAt) : 0;
  const byPendingFiles = new Array<number>(times.length + 1).fill(0);
  for (const t of sent) {
    let pending = 0;
    for (const [i, end] of times.entries()) {
      if (t < end && (i !== times.length - 1 || t >= lastStart)) pending++;
    }
    byPendingFiles[pending] = numeric(byPendingFiles[pending]) + 1;
  }
  return { byPendingFiles, duringCommonInterval: sent.filter((t) => t >= started && t < firstEnd).length };
}

function recoveryWindows(bytes: number[], rate: number) {
  const windows = Array.from({ length: 5 }, (_, i) => ((bytes[i + 1] ?? 0) * 8) / 1e6);
  const sufficient = (mbps: number) => mbps >= rate * 0.85;
  const index = windows.findIndex((v, i) => i > 0 && sufficient(v) && sufficient(windows[i - 1] ?? 0));
  return { stableMbps: rate, windowsMbps: windows, recoveredBySecond: index < 0 ? null : index + 1 };
}

// Index zero covers the entire period before restoration. Require
// actual payload in every full second and again past the ten-second
// boundary. A late receipt or a single tail after a stall is insufficient.
function sustainedDelivery(bytes: number[]) {
  return bytes.slice(1, 11).every((n) => n > 0) && bytes.slice(11).some((n) => n > 0);
}

// Cross-check the two sets of counters even when the switch falls
// between whole seconds. At each boundary the cumulative count lies
// between the two adjacent totals on the original clock.
function sharedWindows(
  row: Row,
  times: number[],
  sent: number[] | undefined,
  latencies: number[],
  stableMbps?: number,
) {
  if (row.payloadBins === undefined) return {};
  const body = row.payloadBins as Row;
  assert(body && !row.upload && times.length && body.up === undefined);
  const down = samples(body.down);
  const dip = numeric(row.dip);
  const restored = dip ? positive(row.until) : 0;
  const end = rank(times, 1);
  const expected = integer(row.bytes) * times.length;
  assert(row.completion === end && Array.isArray(row.seconds));
  const prefix = [0];
  let total = 0;
  for (const bytes of row.seconds) {
    total += bytes === null ? 0 : integer(bytes);
    prefix.push(total);
  }
  assert(total === expected && row.seconds.length - 1 <= Math.floor(end / 1000));
  let sum = 0;
  for (const [i, n] of down.entries()) {
    sum += integer(n);
    const edge = (restored + i * 1000) / 1000;
    assert(
      sum >= (prefix[Math.floor(edge)] ?? total) && sum <= (prefix[Math.ceil(edge)] ?? total),
      "Inconsistent recovery boundary",
    );
    if (i && n) assert(restored + (i - 1) * 1000 <= end);
  }
  assert(sum === expected, "Payload total mismatch");
  if (!dip) return {};
  const from = numeric(row.from);
  assert(from < restored);
  assert(sent);
  const phase = (start: number, stop: number) => {
    const values = latencies.filter((_, i) => {
      const at = numeric(sent[i]);
      return at >= start && at < stop;
    });
    return values.length ? stats(values) : null;
  };
  const firstSecond = phase(from, Math.min(from + 1000, restored));
  const remainingMs = end - restored;
  const download = stableMbps === undefined ? undefined : recoveryWindows(down, stableMbps);
  const extended = remainingMs >= 10000 && sustainedDelivery(down);
  return {
    before: phase(0, from),
    firstSecond,
    firstSecondMax: firstSecond?.max ?? null,
    low: phase(from + 1000, restored),
    recovered: phase(restored, Infinity),
    remainingMs,
    ...(download
      ? { recovery: { download, extended, meetsWindowTarget: extended && download.recoveredBySecond !== null } }
      : {}),
  };
}

function measureShared(row: Row, stableMbps?: number) {
  assert(row.hostConnections === 1 && integer(row.deviceConnections) >= 2);
  if (row.sessionEnds !== undefined) {
    const counts = (row.sessionEnds as Row)?.counts;
    assert(counts && typeof counts === "object" && !Array.isArray(counts));
    const values = Object.values(counts);
    assert(values.length && values.every((n) => n === 0), "Session ended during a shared trial");
  }
  const latencies = samples(row.samples);
  const idle = row.files === 0;
  const times = idle && Array.isArray(row.times) && !row.times.length ? [] : samples(row.times);
  assert(times.length === row.files);
  const parsed = stats(latencies);
  assert(parsed.p95 === row.p95);
  assert(Array.isArray(row.slip) && row.slip.length === latencies.length);
  // Monotonic delays can wake a fractional millisecond early.
  const slip = row.slip.map((value) => {
    assert(typeof value === "number" && Number.isFinite(value));
    return value;
  });
  const offset = probeOffset(row);
  const sent = probeTimes(row, slip, offset);
  const coverage = sent && probeCoverage(row, times, sent);
  if (idle) {
    assert(row.goodputMbps === null && row.completion === null && row.commonSeconds === 0 && row.jain === null);
  } else {
    const throughput = (positive(row.bytes) * times.length * 8) / (1000 * positive(rank(times, 1)));
    assert(Math.abs(throughput - positive(row.goodputMbps)) < 1e-8);
  }
  const trace = row.fileSeconds === undefined ? null : traceShare(row, times);
  let isolation = null;
  if (row.holdMs !== undefined || row.paused !== undefined || row.lateMs !== undefined) {
    const paused = row.paused as Row;
    const last = times.length - 1;
    const hold = integer(row.holdMs);
    const delay = integer(row.lateMs);
    assert(trace && trace.keys === 2 && !row.upload && !row.pauseMs && hold > delay && paused && paused.count === last);
    assert(
      row.layout === "fanout" ||
        (row.layout === "split" && row.sharedSessions === last && row.deviceConnections === times.length + 1),
    );
    const allAt = numeric(paused.allAt);
    const requested = positive(paused.requestedAt);
    const resumed = positive(paused.resumedAt);
    const first = samples(row.firstAt);
    // A timer may fire one millisecond before its nominal deadline.
    assert(requested >= allAt && requested + 1 >= allAt + delay && requested < resumed);
    assert(first.slice(0, last).every((t) => t >= resumed) && numeric(first[last]) >= requested);
    const finished = positive(times[last]);
    isolation = {
      heldFiles: last,
      lateReadMs: finished - requested,
      marginMs: resumed - finished,
      completedBeforeResume: finished < resumed,
    };
  }
  if (trace) assert(row.completion === (idle ? null : rank(times, 1)));
  const seconds = integer(row.commonSeconds);
  const jain = row.jain === null ? null : numeric(row.jain);
  assert(jain === null || jain <= 1);
  let fair: boolean | null = null;
  if (Array.isArray(row.buckets)) {
    const buckets = row.buckets.map(integer);
    const total = buckets.reduce((sum, n) => sum + n, 0);
    const expected = total ? total ** 2 / (buckets.length * buckets.reduce((sum, n) => sum + n * n, 0)) : null;
    assert(
      expected === null ? jain === null : jain !== null && Math.abs(expected - jain) < 1e-9,
      "Inconsistent per-key fairness",
    );
    if (seconds >= 30 && buckets.length > 1 && !row.pauseMs && !isolation)
      fair = expected !== null && expected >= 0.9 && buckets.every((n) => n > 0);
  }
  return {
    latencies,
    summary: {
      ...parsed,
      ...sharedWindows(row, times, sent, latencies, stableMbps),
      ...(offset ? { probeOffsetMs: offset } : {}),
      slipMs: rank(slip.map(Math.abs), 1),
      ...(coverage ? { probeCoverage: coverage } : {}),
      uploadMbps: !idle && row.upload ? positive(row.goodputMbps) : null,
      downloadMbps: idle || row.upload ? null : positive(row.goodputMbps),
      slowestMs: idle ? null : rank(times, 1),
      node: resources(row),
      host: hostUsage(row, latencies.length),
      ...(trace ? { trace } : {}),
      ...(isolation ? { isolation } : {}),
      commonSeconds: seconds,
      jain,
      fair,
    },
  };
}

function fairness(row: Row) {
  const mode = row.mode;
  assert(typeof mode === "string" && ["off", "observe", "fair", "pace", "adaptive", "known", "rust"].includes(mode));
  assert(
    row.upload === false && integer(row.files) > 0 && row.fileSeconds !== undefined && row.sessionEnds,
    "Expected traced downloads",
  );
  const { summary } = measureShared(row);
  return { run: integer(row.run), mode, layout: row.layout, connections: integer(row.deviceConnections), ...summary };
}

function perf(data: Row[], duplex: boolean, stable?: Row[]) {
  const fields = duplex
    ? [
        "parallel",
        "round",
        "delayMs",
        "limitMbps",
        "downMbps",
        "pathLeg",
        "hostMbps",
        "hostDownMbps",
        "hostDelay",
        "jitter",
        "jitterSeed",
        "stallMs",
        "dipLocation",
        "dipDurationMs",
        "dipSawCount",
        "dipMbps",
        "dipAtMs",
        "restoredAtMs",
        "dipLeg",
        "verifiedBytes",
        "downloadBytes",
        "metered",
      ]
    : [
        "layout",
        "workspaceHost",
        "probeIntervalMs",
        "pairedDevices",
        "upload",
        "metered",
        "sameKey",
        "sharedSessions",
        "negotiate",
        "idleMs",
        "pauseMs",
        "pauseAfter",
        "pauseIndex",
        "holdMs",
        "lateMs",
        "dipLocation",
        "deviceConnections",
        "fairIngress",
        "ingressMbps",
        "bytes",
        "files",
        "delay",
        "deviceDelay",
        "deviceMbps",
        "down",
        "up",
        "dip",
        "from",
        "until",
        "dipLeg",
        "jitter",
        "seed",
      ];
  function config(row: Row, omitDip = false) {
    return JSON.stringify([
      row.payloadBins !== undefined,
      row.fileSeconds !== undefined,
      row.delivery !== undefined,
      row.nodeUsage !== undefined,
      row.hostUsage !== undefined,
      row.sessionEnds !== undefined,
      (row.hostUsage as Row | undefined)?.threadCpuMs !== undefined,
      duplex ? null : probeOffset(row),
      !duplex && row.payloadBins !== undefined ? samples(row.samples).length : null,
      ...fields
        .filter((f) => !omitDip || (!f.startsWith("dip") && !["restoredAtMs", "from", "until"].includes(f)))
        .map((f) => row[f]),
    ]);
  }
  assert(data[0]);
  const baseline = config(data[0]);
  const groups = new Map<string, ReturnType<typeof measure>[]>();
  const reference = new Map<unknown, { up: number; down: number }>();
  if (stable) {
    const first = data[0];
    if (duplex) assert(first.dipMbps && first.payloadBins, "Recovery requires instrumented duplex trials with a drop");
    else {
      assert(first.payloadBins && first.upload === false && !first.holdMs && !first.pauseMs && positive(first.dip));
      assert(first.dipLeg === "down" || first.dipLeg === "both");
      assert(first.dipLocation === "host" || first.dipLocation === "device" || first.dipLocation === "both");
      if (first.dipLocation !== "device") assert(positive(first.down) > positive(first.dip));
      if (first.dipLocation !== "host" && first.deviceMbps !== 0)
        assert(positive(first.deviceMbps) > positive(first.dip));
    }
    assert(
      stable.every(
        (r) =>
          (duplex
            ? r.dipMbps === undefined &&
              r.dipAtMs === undefined &&
              r.restoredAtMs === undefined &&
              r.dipLeg === undefined
            : r.dip === 0) && config(first, true) === config(r, true),
      ),
      "Mismatched stable workload",
    );
    const reports: { mode: string; rounds: { uploadMbps: number | null; downloadMbps: number | null }[] }[] = perf(
      stable,
      duplex,
    );
    for (const { mode, rounds } of reports) {
      reference.set(mode, {
        up: duplex
          ? rank(
              rounds.map((r) => positive(r.uploadMbps)),
              0.5,
            )
          : 0,
        down: rank(
          rounds.map((r) => positive(r.downloadMbps)),
          0.5,
        ),
      });
    }
  }
  function payloadWindows(row: Row, restored: number, uploadEnd: number, downloadEnd: number) {
    if (row.payloadBins === undefined) return {};
    assert(row.payloadBins && typeof row.payloadBins === "object");
    const bins = row.payloadBins as Row;
    const up = samples(bins.up),
      down = samples(bins.down);
    // The receive clock starts during armDip. The file clock starts
    // immediately afterwards and reports rounded completion times.
    const tolerance = (row.armMs === undefined ? 0 : integer(row.armMs)) + 0.5;
    for (const [list, expected, end] of [
      [up, row.verifiedBytes, uploadEnd],
      [down, row.downloadBytes, downloadEnd],
    ] as const) {
      let total = 0;
      for (const [i, bytes] of list.entries()) {
        total += integer(bytes);
        if (i && bytes) assert(restored + (i - 1) * 1000 <= end + tolerance, "Payload after transfer completion");
      }
      assert(total === expected, "Payload total mismatch");
      if (row.dipAtMs === undefined) assert.equal(list[0], 0);
    }
    if (!stable) return {};
    const rates = reference.get(row.egress);
    assert(rates, "Missing same-mode stable reference");
    const upload = recoveryWindows(up, rates.up),
      download = recoveryWindows(down, rates.down);
    const extended =
      Math.min(uploadEnd, downloadEnd) - restored >= 10000 && sustainedDelivery(up) && sustainedDelivery(down);
    return {
      recovery: {
        upload,
        download,
        extended,
        meetsWindowTarget: extended && upload.recoveredBySecond !== null && download.recoveredBySecond !== null,
      },
    };
  }
  function measure(row: Row) {
    assert(config(row) === baseline, "Split unrelated topologies or workloads into separate inputs");
    if (duplex) {
      assert(row.duplex === true && Array.isArray(row.probes));
      const probes = row.probes.map(samples);
      if (row.stallMs !== undefined) {
        const interrupted = samples(row.interruptions);
        assert(
          positive(row.stallMs) <= 100 &&
            interrupted.length === 4 &&
            interrupted.every((t, i) => t >= 600 * (i + 1) - 2 && t < positive(row.totalMs)),
        );
      } else assert(row.interruptions === undefined);
      assert(probes.length > 0 && probes.length === row.echoes && probes.every((p) => p.length === 3));
      const latencies = probes.map((p) => numeric(p[1]));
      const from = row.dipAtMs === undefined ? undefined : numeric(row.dipAtMs);
      const teeth = row.dipSawCount === undefined ? 0 : integer(row.dipSawCount);
      if (teeth) {
        assert(teeth <= 8 && from !== undefined && positive(row.dipDurationMs) >= 1000);
        assert(from + teeth * positive(row.dipDurationMs) === row.restoredAtMs);
      }
      const first =
        from === undefined
          ? null
          : probes
              .filter((p) => numeric(p[0]) >= from && numeric(p[0]) < Math.min(from + 1000, numeric(row.restoredAtMs)))
              .map((p) => numeric(p[1]));
      const restored = from === undefined ? undefined : numeric(row.restoredAtMs);
      const phase = (start: number, end: number) => {
        const times = probes.filter((p) => numeric(p[0]) >= start && numeric(p[0]) < end).map((p) => numeric(p[1]));
        return times.length ? stats(times) : null;
      };
      let legPeaks: Record<string, { up: number; down: number }> | undefined;
      if (row.pathLeg !== undefined) {
        assert(row.pathLeg === "host" || row.pathLeg === "device" || row.pathLeg === "both");
        const both = row.pathLeg === "both";
        if (both) assert(positive(row.hostMbps) && positive(row.hostDownMbps));
        legPeaks = {};
        for (const name of both ? ["device", "host"] : [row.pathLeg]) {
          const bins = (both && name === "host" ? row.hostWireBytesPerSecond : row.wireBytesPerSecond) as Row;
          const peak = (row.legPeaks as Row)?.[name] as Row;
          assert(bins && peak);
          for (const dir of ["up", "down"]) {
            const values = bins[dir];
            assert(Array.isArray(values) && values.length > 0 && values.some((n) => n !== null && integer(n) > 0));
            assert(values.every((n) => n === null || integer(n) >= 0));
          }
          legPeaks[name] = { up: numeric(peak.up), down: numeric(peak.down) };
        }
      }
      const up = samples(row.ended),
        down = samples(row.downloaded);
      assert(up.length === row.parallel && down.length === row.parallel);
      const uploadEnd = positive(rank(up, 1)),
        downloadEnd = positive(rank(down, 1));
      return {
        latencies,
        summary: {
          ...stats(latencies),
          slipMs: numeric(row.maxCadenceSlipMs),
          ...payloadWindows(row, restored ?? 0, uploadEnd, downloadEnd),
          ...(legPeaks ? { legPeaks } : {}),
          firstSecondMax: first === null ? null : rank(first, 1),
          ...(from !== undefined && restored !== undefined
            ? {
                before: phase(0, from),
                firstSecond: phase(from, Math.min(from + 1000, restored)),
                ...(teeth
                  ? {
                      ramps: Array.from({ length: teeth }, (_, n) =>
                        phase(from + n * positive(row.dipDurationMs), from + (n + 1) * positive(row.dipDurationMs)),
                      ),
                    }
                  : { low: phase(from + 1000, restored) }),
                recovered: phase(restored, Infinity),
                remainingMs: Math.min(uploadEnd, downloadEnd) - restored,
              }
            : {}),
          slowestUploadMs: uploadEnd,
          slowestDownloadMs: downloadEnd,
          uploadMbps: (positive(row.verifiedBytes) * 8) / 1000 / uploadEnd,
          downloadMbps: (positive(row.downloadBytes) * 8) / 1000 / downloadEnd,
        },
      };
    }
    const rates = reference.get(row.mode);
    if (stable) assert(rates, "Missing same-mode stable reference");
    return measureShared(row, rates?.down);
  }
  for (const row of data) {
    const mode = duplex ? row.egress : row.mode;
    assert(
      typeof mode === "string" &&
        (["off", "observe", "fair", "pace", "adaptive", "known"].includes(mode) || (!duplex && mode === "rust")),
    );
    if (mode === "rust") {
      const stats = row.nativeEgress as Row;
      assert(stats && stats.sessions === row.deviceConnections && stats.overflowedSessions === 0 && !row.upload);
      for (const k of [
        "activeStreams",
        "activeReaders",
        "queuedFrames",
        "queuedBytes",
        "reservedBulkBytes",
        "bulkInFlight",
      ])
        assert.equal(stats[k], 0);
    }
    const group = groups.get(mode) ?? [];
    const sample = measure(row);
    if (!duplex) assert(row.run === group.length + 1, "Invalid pairing order");
    group.push(sample);
    groups.set(mode, group);
  }
  const control = groups.get("off");
  assert(control && groups.size > 1, "Missing control or comparison");
  const report = [];
  for (const [mode, group] of groups) {
    assert(group.length === control.length, "Incomplete pairs");
    if (!duplex) assert(group.every((item, i) => item.latencies.length === control[i]?.latencies.length));
    const ratios = (key: "uploadMbps" | "downloadMbps") =>
      group.every((item) => item.summary[key] !== null)
        ? group.map((item, i) => positive(item.summary[key]) / positive(control[i]?.summary[key]))
        : null;
    function pairedHostCpu(key: "cpuMs" | "threadCpuMs") {
      return group.map(({ summary }, index) => {
        const base = control?.[index]?.summary;
        assert("host" in summary && summary.host && base && "host" in base && base.host);
        return positive(summary.host[key]) / positive(base.host[key]);
      });
    }
    const uploads = ratios("uploadMbps");
    const downloads = ratios("downloadMbps");
    const activeHost = !duplex && data[0]?.hostUsage !== undefined;
    const hostCpu = activeHost ? pairedHostCpu("cpuMs") : null;
    const threadCpu =
      activeHost && (data[0]?.hostUsage as Row | undefined)?.threadCpuMs !== undefined
        ? pairedHostCpu("threadCpuMs")
        : null;
    const hostCpuRatio = hostCpu ? rank(hostCpu, 0.5) : null;
    const p95s = group.map((item) => item.summary.p95);
    const shocks = group.flatMap(({ summary }) =>
      "firstSecondMax" in summary && typeof summary.firstSecondMax === "number" ? [summary.firstSecondMax] : [],
    );
    const limit = duplex ? (shocks.length && !data[0].dipSawCount ? 500 : null) : data[0].files === 0 ? null : 300;
    report.push({
      mode,
      ...(!duplex && data[0]?.workspaceHost === true ? { workspaceHost: true } : {}),
      pairs: group.length,
      rounds: group.map((item) => item.summary),
      pooled: stats(group.flatMap((item) => item.latencies)),
      medianP95: rank(p95s, 0.5),
      withinFivePercent: group.filter((item, i) => item.summary.p95 <= numeric(control[i]?.summary.p95) * 1.05).length,
      firstSecondMedianMax: shocks.length ? rank(shocks, 0.5) : null,
      belowTarget: limit === null ? null : p95s.filter((x) => x < limit).length,
      targetMs: limit,
      ...(hostCpuRatio !== null ? { hostCpuRatio, reviewCpu: hostCpuRatio > 1.1 } : {}),
      ...(threadCpu ? { threadCpuRatio: rank(threadCpu, 0.5) } : {}),
      uploadRatio: uploads ? rank(uploads, 0.5) : null,
      downloadRatio: downloads ? rank(downloads, 0.5) : null,
      // Keep the median and expose individual misses without removing
      // outliers or treating an unmeasured direction as a successful one.
      pairsOutsideTarget: {
        hostCpuAbove110Pct: hostCpu?.filter((r) => r > 1.1).length ?? null,
        threadCpuAbove110Pct: threadCpu?.filter((r) => r > 1.1).length ?? null,
        uploadBelow90Pct: uploads?.filter((r) => r < 0.9).length ?? null,
        downloadBelow90Pct: downloads?.filter((r) => r < 0.9).length ?? null,
      },
    });
  }
  return report;
}
// A sender can own several streams. Exclude partial seconds at either
// end of the overlap. A late command receipt cannot extend the interval.
function uploadShare(row: Row, streams: number, n: number, bytes: number) {
  if (row.receivedByStream === undefined) return null;
  assert(Array.isArray(row.receivedByStream) && row.receivedByStream.length === streams);
  const bins = row.receivedByStream.map((raw) => {
    const counts = samples(raw).map(integer);
    assert(
      counts.reduce((sum, v) => sum + v, 0) === bytes / streams && (counts.at(-1) ?? 0) > 0,
      "Upload payload mismatch",
    );
    return counts;
  });
  if (integer(row.pauseUploadMs) > 0) assert(integer(row.pausedStream) < streams);
  else assert(row.pausedStream === null);
  const first = 1 + Math.max(...bins.map((counts) => counts.findIndex((x) => x > 0)));
  const last = Math.min(...bins.map((counts) => counts.length - 1));
  const seconds = Math.max(last - first, 0);
  if (!seconds) return { seconds, receivedBytes: null, jain: null, qualified: false };
  const receivedBytes = Array<number>(n).fill(0);
  for (const [i, counts] of bins.entries()) {
    const device = i % n;
    receivedBytes[device] = (receivedBytes[device] ?? 0) + counts.slice(first, last).reduce((a, b) => a + b, 0);
  }
  const sum = receivedBytes.reduce((a, b) => a + b, 0);
  assert(sum > 0, "No progress in shared window");
  const jain = sum ** 2 / (n * receivedBytes.reduce((a, b) => a + b ** 2, 0));
  return {
    seconds,
    receivedBytes,
    jain,
    qualified: seconds >= 30 && n > 1 && !row.pauseUploadMs && receivedBytes.every((x) => x > 0) && jain >= 0.9,
  };
}

// The PTY always uses a separate connection. Never combine device
// bottlenecks with a shared Host leg or mix instrumented and legacy rows.
function uploads(data: Row[]) {
  const fields = [
    "leg",
    "parallel",
    "uploadDevices",
    "metered",
    "delayMs",
    "limitMbps",
    "downMbps",
    "verifiedBytes",
    "pauseUploadMs",
    "fairIngress",
    "ingressMbps",
    "egress",
  ];
  const config = (r: Row) =>
    JSON.stringify([r.ingressRollback !== undefined, r.receivedByStream !== undefined, ...fields.map((k) => r[k])]);
  const first = data[0];
  assert(first && (first.leg === "device" || first.leg === "host"));
  assert(typeof first.fairIngress === "boolean" && typeof first.metered === "boolean");
  assert(integer(first.delayMs) <= 250 && numeric(first.limitMbps) <= 1000 && integer(first.pauseUploadMs) <= 15000);
  if (first.downMbps !== undefined) assert(numeric(first.downMbps) <= 1000);
  assert(numeric(first.ingressMbps) <= 1000 && (!first.ingressMbps || first.fairIngress));
  assert(typeof first.egress === "string" && ["off", "observe", "fair", "pace", "adaptive"].includes(first.egress));
  const pool: number[] = [];
  const rounds = data.map((r) => {
    assert(r.upload === true && r.duplex === true && config(r) === config(first), "Mismatched upload workload");
    const rollback = r.ingressRollback as Row | undefined;
    if (rollback !== undefined) {
      assert(
        r.sessionPreserved === true && r.fairIngress && r.ingressMbps && Array.isArray(r.ingress) && !r.ingress.length,
      );
      assert(
        positive(rollback.queuedBytes) > 0 &&
          positive(rollback.atMs) < positive(r.totalMs) &&
          numeric(rollback.elapsedMs) <= 3000,
      );
    }
    const n = integer(r.uploadDevices);
    const count = integer(r.parallel);
    assert(n >= 1 && n <= count && count <= 8 && r.connections === n + 1);
    const files = samples(r.completedByStream);
    assert(files.length === count && files.every((v) => v > 0));
    assert.equal(Math.max(...files), positive(r.totalMs));
    const parts = samples(r.ended);
    assert.deepEqual(
      files.toSorted((a, b) => a - b),
      parts,
    );
    const bytes = integer(r.verifiedBytes);
    assert(bytes > 0 && bytes % count === 0);
    assert(Array.isArray(r.uploadStats) && r.uploadStats.length === n);
    const senders = r.uploadStats.map((s, i) => {
      const times = files.filter((_, j) => j % n === i);
      const lastMs = Math.max(...times);
      const payload = (times.length * bytes) / count;
      const credit = integer(s.grantBytes);
      // Mux credits include multipart framing. Final tails might never
      // receive a grant. Never use grants as the goodput denominator.
      assert(integer(s.grants) > 0 && credit > 0 && credit <= payload + times.length * 65536);
      return { lastMs, payload, grants: integer(s.grants), grantBytes: credit, creditWaitMs: numeric(s.creditWaitMs) };
    });
    assert(Array.isArray(r.probes) && r.probes.length === r.echoes && r.reads === r.echoes);
    const pty: number[] = [];
    const reads: number[] = [];
    let last = 0,
      slip = 0;
    for (const probe of r.probes) {
      const values = samples(probe);
      const [at, echo, read] = values;
      assert(values.length === 3 && at !== undefined && echo !== undefined && read !== undefined && at >= last);
      last = at;
      pty.push(echo);
      reads.push(read);
      slip = Math.max(slip, at - pty.length * 250);
    }
    assert(pty.length >= Math.floor(positive(r.totalMs) / 250) * 0.9 && slip === r.maxCadenceSlipMs);
    const terminal = stats(pty);
    assert(
      terminal.p95 === (r.terminal as Row).p95 && rank(reads, 0.95) === (r.grants as Row).p95,
      "Invalid probe summary",
    );
    pool.push(...pty);
    return {
      terminal,
      slip,
      grantReadP95: rank(reads, 0.95),
      commandMs: numeric(r.commandMs),
      eventMs: numeric(r.eventMs),
      goodputMbps: (8 * bytes) / 1000 / positive(r.totalMs),
      senders,
      share: uploadShare(r, count, n, bytes),
      ...(rollback ? { withdrawMs: numeric(rollback.elapsedMs), withdrawBytes: integer(rollback.queuedBytes) } : {}),
    };
  });
  return {
    runs: rounds.length,
    pooled: stats(pool),
    rounds,
    medianP95: rank(
      rounds.map((x) => x.terminal.p95),
      0.5,
    ),
    medianGoodputMbps: rank(
      rounds.map((x) => x.goodputMbps),
      0.5,
    ),
  };
}

// Offline reconciliation of a synthetic two-region exercise, on one clock.
// No route identifiers, credentials, ledger writes or network access.
function quota(data: Row[]) {
  const flags = process.argv.filter((x) => x.startsWith("--quota-units="));
  const flag = flags[0];
  assert(flags.length === 1 && flag && /^--quota-units=\d+$/.test(flag));
  const limit = integer(Number(flag.split("=")[1]));
  assert(limit > 0);
  const offline = new Set<number>();
  type Allocation = { region: number; until: number; units: number; spent: number; reported: number; closed: boolean };
  const allocations = new Map<number, Allocation>();
  let at = 0,
    reserved = 0,
    settled = 0,
    peak = 0,
    reported = 0,
    spent = 0,
    disconnectedUse = 0,
    duplicates = 0;
  const byRegion = [0, 0];
  for (const row of data) {
    const { action } = row;
    const time = integer(row.at),
      region = integer(row.region);
    assert(time >= at && region <= 1, "Invalid exercise time or region");
    at = time;
    const status = action === "offline" || action === "online";
    const extra = status ? [] : action === "issue" ? ["lease", "units", "until"] : ["lease", "units"];
    const allowed = ["at", "region", "action", ...extra];
    assert(
      Object.keys(row).every((k) => allowed.includes(k)),
      "Unexpected exercise column",
    );
    if (status) {
      assert(offline.has(region) === (action === "online"), "Unexpected regional status transition");
      if (action === "offline") offline.add(region);
      else offline.delete(region);
      continue;
    }
    assert(action === "issue" || action === "spend" || action === "report" || action === "close");
    const id = integer(row.lease),
      units = integer(row.units);
    if (action === "issue") {
      const until = integer(row.until);
      assert(!offline.has(region) && until > at && units > 0 && !allocations.has(id), "Invalid allocation");
      assert(units <= limit - settled - reserved, "Outstanding allocations exceed the common limit");
      allocations.set(id, { region, until, units, spent: 0, reported: 0, closed: false });
      reserved += units;
      peak = Math.max(peak, settled + reserved);
      continue;
    }
    const lease = allocations.get(id);
    assert(lease && lease.region === region, "Unknown regional allocation");
    if (action === "spend") {
      assert(
        !lease.closed && at < lease.until && units > 0 && units <= lease.units - lease.spent,
        "Invalid regional spend",
      );
      lease.spent += units;
      spent += units;
      byRegion[region] = (byRegion[region] ?? 0) + units;
      if (offline.has(region)) disconnectedUse += units;
      continue;
    }
    assert(!offline.has(region) && units <= lease.spent, "Report has no matching consumption");
    // Cumulative reports can reach the authority twice or out of order.
    if (action === "report" && units <= lease.reported) duplicates++;
    if (units > lease.reported) {
      reported += units - lease.reported;
      lease.reported = units;
    }
    if (action === "close") {
      assert(at >= lease.until && units === lease.spent, "Unconfirmed regional balance");
      if (lease.closed) {
        duplicates++;
        continue;
      }
      lease.closed = true;
      reserved -= lease.units;
      settled += units;
    }
  }
  assert(
    !offline.size && !reserved && reported === spent && settled === spent && byRegion.every((x) => x > 0),
    "Incomplete two-region reconciliation",
  );
  return {
    limit,
    peak,
    spent,
    reported,
    available: limit - settled,
    byRegion,
    disconnectedUse,
    duplicates,
    leases: allocations.size,
  };
}

function costs(data: Row[]) {
  // One local aggregate per UTC day per arm. Inputs are integers, use
  // one currency and include idle and standby expenses in totalMicros.
  const arg = process.argv.filter((a) => a.startsWith("--budget-micros="));
  assert(arg.length === 1 && arg[0] && /^--budget-micros=\d+$/.test(arg[0]), "Supply one absolute budget in micros");
  const budget = integer(Number(arg[0].split("=")[1]));
  const fields = [
    "day",
    "arm",
    "activeSeconds",
    "eligibleSeconds",
    "hotSeconds",
    "messages",
    "billableUnits",
    "totalMicros",
  ];
  const groups = new Map<string, Map<number, Row>>();
  for (const row of data) {
    assert(
      Object.keys(row).every((k) => fields.includes(k)),
      "Unexpected cost column",
    );
    const { day, arm } = row;
    assert(arm === "control" || arm === "trial");
    assert(typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day));
    const utc = Date.parse(`${day}T00:00:00Z`);
    assert(Number.isFinite(utc) && new Date(utc).toISOString().slice(0, 10) === day);
    assert(utc + 86400000 <= Date.now(), "Only completed UTC days are comparable");
    const group = groups.get(arm) ?? new Map<number, Row>();
    assert(!group.has(utc), "Duplicate day");
    assert(
      integer(row.hotSeconds) <= integer(row.eligibleSeconds) &&
        integer(row.eligibleSeconds) <= integer(row.activeSeconds),
    );
    group.set(utc, row);
    groups.set(arm, group);
  }
  const days = Array.from(groups.get("control")?.keys() ?? []).sort((a, b) => a - b);
  assert(days.length >= 7 && days.length === groups.get("trial")?.size, "At least seven paired UTC days required");
  for (const [i, day] of days.entries())
    assert(day === numeric(days[0]) + 86400000 * i && groups.get("trial")?.has(day), "Missing day");
  function aggregate(arm: string) {
    const group = groups.get(arm);
    assert(group);
    const entries = Array.from(group.values());
    const total = (key: string) => integer(entries.reduce((sum, row) => sum + integer(row[key]), 0));
    const hours = total("activeSeconds") / 3600;
    const eligible = total("eligibleSeconds");
    const micros = total("totalMicros");
    return {
      hours,
      micros,
      messages: total("messages"),
      billableUnits: total("billableUnits"),
      coverage: eligible > 0 ? total("hotSeconds") / eligible : null,
      unitMicros: hours > 0 ? micros / hours : null,
    };
  }
  const control = aggregate("control"),
    trial = aggregate("trial");
  const unitRatio = control.unitMicros && trial.unitMicros !== null ? trial.unitMicros / control.unitMicros : null;
  return {
    days: days.length,
    control,
    trial,
    unitRatio,
    budget,
    overBudget: trial.micros > budget,
    stopExpansion:
      trial.micros > budget ||
      unitRatio === null ||
      unitRatio > 1.1 ||
      (trial.coverage !== null && trial.coverage < 0.9),
  };
}
const kind = process.argv[2];
assert(["shared", "fairness", "duplex", "uploads", "costs", "quota"].includes(kind ?? ""));
const comparison = process.argv.filter((arg) => arg.startsWith("--stable="));
assert(comparison.length === 0 || ((kind === "duplex" || kind === "shared") && comparison.length === 1));
const stableFile = comparison[0]?.slice("--stable=".length);
if (comparison.length) assert(stableFile);
console.log(
  JSON.stringify(
    kind === "fairness"
      ? rows().map(fairness)
      : kind === "quota"
        ? quota(rows())
        : kind === "costs"
          ? costs(rows())
          : kind === "uploads"
            ? uploads(rows())
            : perf(rows(), kind === "duplex", stableFile ? rows(stableFile) : undefined),
  ),
);
