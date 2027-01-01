import { fps, height, paint, pgm, rect, width } from "./fixture.mjs";

const area = width * height;
const clamp = (value, limit) => Math.max(0, Math.min(limit, value));

// Deliberately modest baselines, operating only on the pixels and PCM samples.
// No OCR, person identification, learned features or access to the label stream.
export function locate(pixels, face = false) {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let i = 0; i < area; i++) {
    if (face ? pixels[i] < 210 : pixels[i] > 45) continue;
    const x = i % width;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, Math.floor(i / width));
    bottom = Math.floor(i / width);
  }
  if (right < 0) return null;
  const pad = face ? 0 : 1;
  return rect(left, top - pad, right - left + 1, bottom - top + 1 + 2 * pad);
}

function tracker() {
  let previous;
  let last;
  let gaps = 0;
  return (observation) => {
    if (observation) {
      previous = gaps ? null : last;
      last = observation;
      gaps = 0;
      return last;
    }
    gaps++;
    if (!last || !previous || gaps > 2) return null;
    const x = last.x + gaps * (last.x - previous.x);
    const y = last.y + gaps * (last.y - previous.y);
    return rect(x, y, last.w, last.h);
  };
}

function cropAround({ x, y, w, h }) {
  return rect(clamp(Math.round(x + w / 2 - 35), width - 70), clamp(Math.round(y + h / 2 - 27), height - 54), 70, 54);
}

function cover(pixels, box) {
  const output = Buffer.from(pixels);
  paint(output, box, 0);
  return output;
}

function analyze() {
  const textTrack = tracker();
  const faceTrack = tracker();
  let crop;
  return ({ screen, camera, pcm }) => {
    const text = locate(screen);
    const face = locate(camera, true);
    const trackedText = textTrack(text);
    const trackedFace = faceTrack(face);
    const target = trackedFace && cropAround(trackedFace);
    // Framing uses a smoothed crop. Privacy always operates on the source layer.
    crop =
      target && crop ? rect(Math.round((crop.x + target.x) / 2), Math.round((crop.y + target.y) / 2), 70, 54) : target;
    let power = 0;
    if (pcm) {
      for (const value of pcm) power += value * value;
    }
    const rms = pcm ? Math.sqrt(power / pcm.length) : null;
    return {
      text,
      face,
      trackedText,
      trackedFace,
      crop,
      rms,
      hideCamera: rms === null || rms < 150,
      maskedScreen: cover(screen, trackedText),
      maskedCamera: cover(camera, trackedFace),
    };
  };
}

function size(box) {
  return box ? box.w * box.h : 0;
}

export function errors(truth, prediction) {
  let intersection = 0;
  if (truth && prediction) {
    const x = Math.max(truth.x, prediction.x);
    const y = Math.max(truth.y, prediction.y);
    const w = Math.min(truth.x + truth.w, prediction.x + prediction.w) - x;
    const h = Math.min(truth.y + truth.h, prediction.y + prediction.h) - y;
    intersection = Math.max(0, w) * Math.max(0, h);
  }
  return { missed: size(truth) - intersection, extra: size(prediction) - intersection };
}

// Count actual leaks after rasterizing, independently of the intersection calculation.
// Every source sample in a labelled region is nonzero. Opaque cover is exactly zero.
export function exposed(pixels, label) {
  if (!label) return 0;
  let count = 0;
  for (let y = label.y; y < label.y + label.h; y++) {
    for (let x = label.x; x < label.x + label.w; x++) if (pixels[width * y + x] !== 0) count++;
  }
  return count;
}

// Scripted operator edits, independent of the tracker. Only the screened, reviewed
// signal may enter the A32 simulation. The camera is excluded from that input.
export const reviewed = { text: rect(8, 1, 111, 66), face: rect(0, 20, width, 33) };

export function preview(frame, plan, failure) {
  // Synthetic oracle for testing an edit before admission. Never substitute a detector's
  // own confidence for this independent check in an actual review workflow.
  if (!failure || failure === "draw_failed") {
    const screen = cover(frame.screen, failure ? null : plan.text);
    const camera = cover(frame.camera, plan.face);
    const leaked = exposed(screen, frame.label.text) + exposed(camera, frame.label.face);
    if (!failure && !leaked) {
      return { screen, camera, status: "verified" };
    }
  }
  return { screen: Buffer.alloc(area), camera: Buffer.alloc(area), status: failure ?? "review_required" };
}

// Apply reframing only to the separately protected camera. A lost track
// falls back to the full camera, and missing audio always requires review.
export function cameraView(safe, { crop, hideCamera, rms }) {
  if (safe.status !== "verified" || rms === null || hideCamera) return null;
  if (!crop) return safe.camera;
  const output = Buffer.alloc(crop.w * crop.h);
  for (let y = 0; y < crop.h; y++) {
    const start = (crop.y + y) * width + crop.x;
    safe.camera.copy(output, y * crop.w, start, start + crop.w);
  }
  return output;
}

function summarize(rows, kind, metric) {
  let positiveFrames = 0;
  let missedFrames = 0;
  let extraFrames = 0;
  let missedPixels = 0;
  let extraPixels = 0;
  let positives = 0;
  for (const { label, scores } of rows) {
    positives += size(label[kind]);
    if (label[kind]) positiveFrames++;
    const { missed, extra } = scores[metric];
    if (missed) missedFrames++;
    if (extra) extraFrames++;
    missedPixels += missed;
    extraPixels += extra;
  }
  return {
    positiveFrames,
    missedFrames,
    extraFrames,
    positives,
    missedPixels,
    negatives: area * rows.length - positives,
    extraPixels,
  };
}

function percentile(values, fraction) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1] ?? null;
}

export function benchmark(frames, readEnergy = () => null) {
  const warm = analyze();
  for (const frame of frames) warm(frame);
  const latencies = [];
  const startEnergy = readEnergy();
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let pass = 0; pass < 5; pass++) {
    const next = analyze();
    for (const frame of frames) {
      const then = performance.now();
      next(frame);
      latencies.push(performance.now() - then);
    }
  }
  const elapsedMs = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  const endEnergy = readEnergy();
  // Replay measured service times at a fixed cadence with no pending queue.
  let freeAt = 0;
  let dropped = 0;
  for (const [i, duration] of latencies.entries()) {
    const at = (i * 1000) / fps;
    if (at < freeAt) dropped++;
    else freeAt = at + duration;
  }
  return {
    frames: latencies.length,
    estimatedDrops: dropped,
    elapsedMs,
    cpuMs: (user + system) / 1000,
    processMilliJoules: startEnergy !== null && endEnergy > startEnergy ? (endEnergy - startEnergy) / 1e6 : null,
    p95Ms: percentile(latencies, 0.95),
    overBudgetFrames: latencies.filter((ms) => ms > 1000 / fps).length,
  };
}

export function evaluatePrivacy(frames, save) {
  const next = analyze();
  const rows = [];
  const followErrors = [];
  const interruptions = new Map([
    [0, "decoder_lost"],
    [90, "tracker_stopped"],
    [91, "draw_failed"],
  ]);
  let cropped = 0;
  let lost = 0;
  let falseTargets = 0;
  let falseHides = 0;
  let missedHides = 0;
  let silentFrames = 0;
  let unknownAudio = 0;
  let fallbackLeaks = 0;
  let withheld = 0;
  for (const frame of frames) {
    const { index, label } = frame;
    const { maskedScreen, maskedCamera, ...candidate } = next(frame);
    const scores = {
      text: errors(label.text, candidate.text),
      face: errors(label.face, candidate.face),
      trackedText: errors(label.text, candidate.trackedText),
      trackedFace: errors(label.face, candidate.trackedFace),
      editedText: errors(label.text, reviewed.text),
      editedFace: errors(label.face, reviewed.face),
    };
    if (
      scores.trackedText.missed !== exposed(maskedScreen, label.text) ||
      scores.trackedFace.missed !== exposed(maskedCamera, label.face)
    )
      throw Error("raster_mismatch");

    const { crop, hideCamera } = candidate;
    if (label.face && crop) {
      const goal = cropAround(label.face);
      scores.followErrorPx = Math.hypot(goal.x - crop.x, goal.y - crop.y);
      followErrors.push(scores.followErrorPx);
      if (errors(label.face, crop).missed) cropped++;
    } else if (label.face) lost++;
    else if (crop) falseTargets++;
    if (label.audioMissing) unknownAudio++;
    else if (label.silent) {
      silentFrames++;
      if (!hideCamera) missedHides++;
    } else if (hideCamera) falseHides++;

    const safe = preview(frame, reviewed, interruptions.get(index));
    if (safe.status !== "verified") withheld++;
    fallbackLeaks += exposed(safe.screen, label.text) + exposed(safe.camera, label.face);
    const view = cameraView(safe, candidate);
    const camera = !view ? "hidden" : crop ? "follow" : "static";
    rows.push({ index, label, candidate, scores, status: safe.status, camera });
    if (index === 80) {
      // The quiet signal is a false hide. Preview the operator's correction.
      const visible = cameraView(safe, { ...candidate, hideCamera: false });
      save("camera-corrected.pgm", pgm(visible, crop.w, crop.h));
    }
    if (index === 91) {
      // A diagnostic map contains geometry only, never the leaked glyphs.
      const map = Buffer.alloc(area);
      paint(map, label.text, 255);
      paint(map, candidate.trackedText, 96);
      save("missed.pgm", pgm(map));
      save("interrupted.pgm", pgm(safe.screen));
      save("corrected.pgm", pgm(preview(frame, reviewed).screen));
    }
  }
  save("labels.jsonl", `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const demo = frames[91];
  const narrowed = { ...reviewed, text: rect(8, 1, 15, 66) };
  const replay = [
    { action: "narrow", box: narrowed.text, result: preview(demo, narrowed).status },
    { action: "expand", box: reviewed.text, result: preview(demo, reviewed).status },
    { action: "undo", box: narrowed.text, result: preview(demo, narrowed).status },
    { action: "restore", box: reviewed.text, result: preview(demo, reviewed).status },
  ];
  return {
    frames: rows.length,
    text: summarize(rows, "text", "text"),
    trackedText: summarize(rows, "text", "trackedText"),
    face: summarize(rows, "face", "face"),
    trackedFace: summarize(rows, "face", "trackedFace"),
    follow: { measured: followErrors.length, p95Px: percentile(followErrors, 0.95), cropped, lost, falseTargets },
    silence: { silentFrames, falseHides, missedHides, unknownAudio },
    manual: {
      masks: reviewed,
      text: summarize(rows, "text", "editedText"),
      face: summarize(rows, "face", "editedFace"),
      withheld,
      fallbackLeaks,
      replay,
    },
  };
}
