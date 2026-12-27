import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { evaluatePresets, evaluateSharing, parseStyle, presetTrial, shareTrial } from "./collaboration.mjs";
import { frameCount, height, rect, sample, width } from "./fixture.mjs";
import { chart, evaluateDevice, measurePixels, shell, verifyTags } from "./media.mjs";
import { cameraView, errors, evaluatePrivacy, exposed, preview, reviewed } from "./privacy.mjs";
import { propose, review, scenario } from "./review.mjs";
import { run } from "./run.mjs";

const frames = Array.from({ length: frameCount }, (_, index) => sample(index));

test("A31 labels span six seconds without gaps and both masks cover every marked pixel", () => {
  let cursor = 0;
  for (const frame of frames) {
    const { label } = frame;
    assert.equal(label.fromMs, cursor);
    assert.ok(label.toMs > cursor);
    cursor = label.toMs;
    assert.equal(!!frame.pcm, !label.audioMissing);
    const output = preview(frame, reviewed);
    assert.equal(output.status, "verified");
    for (const [layer, box] of [
      ["screen", label.text],
      ["camera", label.face],
    ]) {
      assert.equal(exposed(frame[layer], box), box ? box.w * box.h : 0);
      assert.equal(exposed(output[layer], box), 0);
      assert.ok(output[layer].includes(0));
      assert.ok(output[layer].some(Boolean));
    }
  }
  assert.equal(cursor, 6000);
  assert.equal(frames[59].label.scene, "scroll");
  assert.equal(frames[60].label.scene, "move");
});

test("A31 missed and excess cover are independent, even on empty or clipped frames", () => {
  const box = rect(-2, 0, 5, 3);
  assert.deepEqual(errors(box, rect(2, 2, 2, 2)), { missed: 8, extra: 3 });
  assert.deepEqual(errors(null, box), { missed: 0, extra: 9 });
  assert.deepEqual(errors(box, rect(3, 0, 2, 2)), { missed: 9, extra: 4 });
  assert.deepEqual(errors(box, null), { missed: 9, extra: 0 });
});

test("A31 calibrated misses and distractions survive tracking, independently of following and silence", () => {
  const report = evaluatePrivacy(frames, () => {});
  assert.deepEqual([report.text.missedFrames, report.trackedText.missedFrames], [8, 4]);
  assert.deepEqual([report.face.missedFrames, report.trackedFace.missedFrames], [22, 18]);
  assert.deepEqual([report.trackedText.extraFrames, report.trackedFace.extraFrames], [15, 21]);
  assert.equal(report.follow.measured + report.follow.lost, report.face.positiveFrames);
  assert.equal(report.follow.cropped, 6);
  assert.equal(report.follow.falseTargets, 16);
  assert.deepEqual(report.silence, { silentFrames: 60, missedHides: 1, falseHides: 7, unknownAudio: 1 });
  assert.equal(report.manual.withheld, 3);
  assert.equal(report.manual.fallbackLeaks, 0);
  assert.deepEqual(
    report.manual.replay.map((step) => step.result),
    ["review_required", "verified", "review_required", "verified"],
  );
});

test("A31 interrupted rendering and incomplete edits return only placeholders", () => {
  for (const failure of ["decoder_lost", "tracker_stopped", "draw_failed", undefined]) {
    const output = preview(frames[91], { text: null, face: null }, failure);
    assert.equal(output.status, failure ?? "review_required");
    assert.equal(output.screen.some(Boolean) || output.camera.some(Boolean), false);
  }
});

test("A31 a camera edit cannot restore failed or unavailable inputs or bypass source cover", () => {
  const frame = frames[80];
  const safe = preview(frame, reviewed);
  const edit = { crop: rect(100, 10, 60, 54), hideCamera: false, rms: 60 };
  assert.equal(cameraView(safe, { ...edit, hideCamera: true }), null);
  assert.equal(cameraView(safe, { ...edit, rms: null }), null);
  assert.equal(cameraView(preview(frame, reviewed, "draw_failed"), edit), null);
  const visible = cameraView(safe, edit);
  assert.equal(visible.length, 60 * 54);
  assert.equal(visible.subarray(10 * 60, 43 * 60).some(Boolean), false);
  assert.equal(cameraView(safe, { ...edit, crop: null }), safe.camera);
});

test("A32 only covered luma frames and sample times reach the local stand-in", () => {
  const state = scenario();
  const original = structuredClone(state);
  const inputs = [];
  const batch = review(state, (input) => {
    assert.deepEqual(Object.keys(input), ["atMs", "pixels"]);
    const { atMs, pixels } = input;
    inputs.push(atMs);
    const frame = frames[(atMs * 30) / 1000];
    assert.equal(pixels.length, 3600);
    for (let i = 0; i < pixels.length; i++) {
      const x = (i % 80) * 2;
      const y = Math.floor(i / 80) * 2;
      const protectedPixel = x >= 8 && x < 119 && y >= 1 && y < 67;
      assert.equal(pixels[i], protectedPixel ? 0 : frame.screen[y * width + x]);
    }
    return propose(input);
  });
  assert.deepEqual(inputs, [2500, 3500]);
  assert.equal(batch.bytes, 7200);
  assert.equal(batch.offers.length, 2);
  for (const { after, input, preview: image } of batch.offers) {
    assert.ok(after.startMs >= 2000 && after.endMs <= 4000);
    assert.notDeepEqual(input, image);
    assert.ok(image.filter((v) => v === 246).length > input.filter((v) => v === 246).length);
  }
  assert.deepEqual(state, original);
});

test("A32 fails closed before transfer if scope, approval or availability changes", () => {
  const cases = [
    (s) => {
      s.grant = null;
    },
    (s) => {
      s.grant.actor = "other";
    },
    (s) => {
      s.grant.fromMs--;
    },
    (s) => {
      s.grant.processing = "remote";
    },
    (s) => {
      s.nowMs = s.grant.expiresMs;
    },
    (s) => {
      s.project.host = "other";
    },
    (s) => {
      s.project.workspace = "other";
    },
    (s) => {
      s.project.id = "other";
    },
    (s) => {
      s.project.clip = "other";
    },
    (s) => {
      s.project.version++;
    },
    (s) => {
      s.project.locked = true;
    },
    (s) => {
      s.project.zoom = { locked: true };
    },
    (s) => {
      s.project.restricted = true;
    },
    (s) => {
      s.project.verified = false;
    },
    (s) => {
      s.project.masks.text.w--;
    },
    (s) => {
      s.available = false;
    },
  ];
  let calls = 0;
  for (const change of cases) {
    const state = scenario();
    change(state);
    const original = structuredClone(state);
    const batch = review(state, () => calls++);
    assert.equal(batch.bytes, 0);
    assert.deepEqual(batch.offers, []);
    assert.deepEqual(state, original);
  }
  assert.equal(calls, 0);
});

test("A32 revocation and inference failure discard in-flight suggestions", () => {
  const state = scenario();
  const stopped = review(state, (input) => {
    state.grant = null;
    return propose(input);
  });
  assert.equal(stopped.status, "scope_denied");
  assert.equal(stopped.bytes, 3600);
  assert.deepEqual(stopped.offers, []);
  const failed = review(scenario(), () => {
    throw Error("simulated");
  });
  assert.equal(failed.status, "model_failed");
  assert.equal(failed.bytes, 3600);
});

test("A32 rejects untrusted patch fields, out-of-scope timestamps and protected focus", () => {
  for (const patch of [{ kind: "render" }, { masks: [] }, { atMs: 4000 }, { x: NaN }, { x: 0.3, y: 0.3 }]) {
    const batch = review(scenario(), (input) => ({ ...propose(input), ...patch }));
    assert.equal(batch.status, "refused");
    assert.deepEqual(batch.offers, []);
  }
});

test("A32 rejects one, accepts one once and undoes only the original edit", () => {
  const state = scenario();
  const { offers, decide } = review(state);
  const [first, second] = offers;
  const expected = structuredClone(first.after);
  first.after.scale = 9;
  assert.equal(decide(second.id, "reject"), "rejected");
  assert.equal(decide(second.id, "accept"), "unknown_item");
  assert.equal(decide(first.id, "accept"), "accepted");
  assert.equal(decide(first.id, "accept"), "unknown_item");
  assert.deepEqual(state.project.zoom, expected);
  assert.equal(decide(second.id, "undo"), "studio_version_conflict");
  assert.equal(decide(first.id, "undo"), "undone");
  assert.equal(state.project.zoom, null);
  assert.equal(state.project.version, 9);
  assert.deepEqual(state.project.masks, reviewed);
});

test("A32 every accept rechecks revision, grant, lock and protection", () => {
  for (const change of [
    (s) => {
      s.project.version++;
    },
    (s) => {
      s.grant = null;
    },
    (s) => {
      s.project.locked = true;
    },
    (s) => {
      s.project.restricted = true;
    },
    (s) => {
      s.project.masks.face.x++;
    },
  ]) {
    const state = scenario();
    const { offers, decide } = review(state);
    change(state);
    const original = structuredClone(state);
    assert.notEqual(decide(offers[0].id, "accept"), "accepted");
    assert.deepEqual(state, original);
  }
});

test("A33 portrait border preserves the entire active region through rotation and recovery", () => {
  const { report, media } = evaluateDevice(() => {});
  assert.deepEqual(report.audit, ["denied", "denied", "denied", "denied", "gap", "duplicate"]);
  assert.equal(report.mismatchedPixels, 0);
  assert.equal(report.recoveredMs, 1000);
  assert.equal(media.length, 98 * 168 * 30);
  const source = Buffer.alloc(width * height, 201);
  const result = shell(source, 90);
  assert.equal(result.filter((value) => value === 201).length, source.length);
  assert.equal(result[0], 42);
  assert.throws(() => shell(source, 180), /unsupported_display/);
});

test("A33 counts 10-bit error and rejects missing color metadata and short streams", () => {
  const input = chart();
  const decoded = Buffer.from(input);
  decoded.writeUInt16LE(input.readUInt16LE(0) + 2);
  assert.deepEqual(measurePixels(input, decoded), { mean: 4 / input.length, max: 2 });
  assert.throws(() => measurePixels(input, decoded.subarray(2)), /truncated/);
  const info = {
    pix_fmt: "yuv422p10le",
    color_range: "tv",
    color_space: "bt709",
    color_primaries: "bt709",
    color_transfer: "bt709",
  };
  assert.equal(verifyTags(info), true);
  for (const key of Object.keys(info)) assert.equal(verifyTags({ ...info, [key]: undefined }), false);
});

test("A33 no implicit share, stale access, rights escalation or recall of a delivered copy", () => {
  const trial = shareTrial();
  const choice = { recipient: "guest", content: "covered-v7", right: "comment", expiresMs: 1000 };
  assert.equal(trial.issue("guest", choice, 0), null);
  for (const key of Object.keys(choice)) assert.equal(trial.issue("owner", { ...choice, [key]: undefined }, 0), null);
  assert.equal(trial.issue("owner", { ...choice, includeProject: true }, 0), null);
  const report = evaluateSharing();
  const denied = [
    "defaultBytes",
    "oldLinkBytes",
    "strangerBytes",
    "oldRevisionBytes",
    "expiryBytes",
    "afterRevokeBytes",
  ];
  for (const key of denied) {
    assert.equal(report[key], 0);
  }
  assert.equal(report.viewerComment, "denied");
  assert.equal(report.comment, "added");
  assert.equal(report.pastEnd, "invalid_time");
  assert.equal(report.revokedComment, "denied");
  assert.equal(report.retainedBytes, 864000);
});

test("A33 style-only apply, withdrawal, rollback and compare-and-swap", () => {
  const style = { backdrop: "mint", motion: "smooth", cursorStyle: "classic", padding: 0.1, radius: 24 };
  for (const key of ["masks", "clips", "path", "device", "grant", "media", "atMs"]) {
    assert.equal(parseStyle({ formatVersion: 1, style: { ...style, [key]: "private" } }), null);
  }
  const trial = presetTrial();
  assert.equal(trial.publish("owner", 0, { formatVersion: 1, style }), "saved");
  style.padding = -1;
  assert.equal(trial.publish("owner", 1, { formatVersion: 1, style }), "invalid");
  assert.equal(trial.get("member").style.padding, 0.1);
  assert.equal(trial.withdraw("member"), "denied");
  const report = evaluatePresets();
  assert.equal(report.readerWrite, "denied");
  assert.equal(report.stale, "conflict");
  assert.equal(report.clipsPreserved, true);
  assert.equal(report.stranger, null);
  assert.equal(report.afterWithdraw, null);
  assert.equal(report.retained, "mint");
  assert.equal(report.undo, "dusk");
});

test("offline run writes a complete private evidence set and refuses overwrite", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "studio-research-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const out = join(scratch, "receipt");
  run({ out });
  const result = JSON.parse(readFileSync(join(out, "receipt.json")));
  assert.equal(result.fixture.sha256, "45abcbdc542b49cc8d1935a9c6cabe53307466eb480e8ae1b13e91983d102bc9");
  assert.equal(result.A31.performance.frames, 900);
  assert.equal(result.A31.performance.processMilliJoules, null);
  assert.equal(result.A32.realModel, "unrun");
  assert.equal(result.A33.codecs.status, "unrun");
  assert.equal(result.A32.audit.find((item) => item.name === "manual").status, "accepted");
  for (const [name, { sha256, bytes }] of Object.entries(result.files)) {
    const data = readFileSync(join(out, name));
    assert.equal(data.length, bytes);
    assert.equal(createHash("sha256").update(data).digest("hex"), sha256);
  }
  const labels = readFileSync(join(out, "labels.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(
    labels.map((row) => JSON.parse(row).label),
    frames.map((frame) => frame.label),
  );
  assert.throws(() => run({ out }), /EEXIST/);
  assert.throws(() => run({ out: "relative" }), /absolute_output_required/);
});
