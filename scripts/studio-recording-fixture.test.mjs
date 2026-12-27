import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const script = join(import.meta.dirname, "studio-recording-fixture.mjs");
const dir = mkdtempSync(join(tmpdir(), "studio-f5-"));
const source = join(dir, "F5.mp4");
const movie = join(dir, "composite.mp4");
const screen = "152,82,16,16";
const inset = "48,48,8,8";
const late = "88,48,8,8";
const ffmpeg = (args) =>
  execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-n", "-filter_threads", "1", "-threads", "2", ...args], {
    timeout: 30_000,
  });

after(() => rmSync(dir, { recursive: true }));
before(() => {
  execFileSync(process.execPath, [script, "generate", source], { timeout: 60_000 });
  // Three independent patches simulate a one-frame lag, a six-frame lag
  // and a camera with a missing middle signal and two competing end signals.
  const filter = [
    "scale=320:180",
    "drawbox=44:44:16:16:white:fill:enable='between(mod(n,120),31,36)'",
    "drawbox=84:44:16:16:white:fill:enable='between(mod(n,120),36,41)'",
    "drawbox=124:44:16:16:white:fill:enable='between(n,30,35)+between(n,270,275)+between(n,282,287)'",
  ].join(",");
  const inputs = ["-i", source, "-itsoffset", "0.08", "-threads", "1", "-i", source, "-map", "0:v", "-map", "1:a"];
  const video = ["-vf", filter, "-c:v", "libx264", "-preset", "ultrafast", "-threads:v", "2", "-g", "30"];
  ffmpeg([...inputs, ...video, "-c:a", "copy", "-output_ts_offset", "3", movie]);
});

function inspect(file, picture, camera, passed) {
  const args = [script, "inspect", file, picture, camera, "1.017,5.017,9.017"];
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, passed ? 0 : 1, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, passed);
  assert.equal(report.samples.length, 3);
  return report.samples;
}

test("the loop has three aligned flashes and tones but no camera evidence", () => {
  for (const [i, s] of inspect(source, "912,492,96,96", "-", false).entries()) {
    assert.equal(s.screen.atMs, 1000 + 4000 * i);
    assert.equal(s.screen.durationMs, 200);
    assert.equal(s.audioMinusScreenMs, 0);
    assert.equal(s.camera.status, "not_provided");
    assert.equal(s.cameraMinusScreenMs, null);
  }
});

test("fractional seeks preserve the movie clock, track delay and inclusive 80 ms limit", () => {
  for (const s of inspect(movie, screen, inset, true)) {
    assert.equal(s.screen.offsetMs, -17);
    assert.equal(s.audioMinusScreenMs, 80);
    assert.equal(s.cameraMinusScreenMs, 33.333);
    assert.deepEqual(s.over80ms, []);
  }
});

test("signed offsets use the measured screen flash even when the hint is early", () => {
  for (const s of inspect(movie, late, inset, false)) {
    assert.equal(s.audioMinusScreenMs, -120);
    assert.equal(s.cameraMinusScreenMs, -166.667);
    assert.deepEqual(s.over80ms, ["audio", "camera"]);
  }
});

test("seeking in 44.1 kHz audio does not accumulate drift", () => {
  const resampled = join(dir, "44100.mp4");
  ffmpeg(["-i", movie, "-c:v", "copy", "-c:a", "aac", "-threads:a", "1", "-ar", "44100", resampled]);
  for (const s of inspect(resampled, screen, inset, true)) assert.equal(s.audioMinusScreenMs, 80);
});

test("one good sample cannot hide missing or ambiguous flashes", () => {
  const samples = inspect(movie, screen, "128,48,8,8", false);
  assert.deepEqual(
    samples.map((s) => s.camera.status),
    ["detected", "missing", "ambiguous"],
  );
  assert.deepEqual(
    samples.map((s) => s.passed),
    [true, false, false],
  );
});

test("a missing audio track leaves visual measurements available", () => {
  const silent = join(dir, "silent.mp4");
  ffmpeg(["-i", movie, "-an", "-c:v", "copy", silent]);
  for (const s of inspect(silent, screen, inset, false)) {
    assert.equal(s.audio.status, "missing");
    assert.equal(s.audioMinusScreenMs, null);
    assert.equal(s.cameraMinusScreenMs, 33.333);
  }
});

test("a flat screen patch and silent samples cannot produce zero offsets", () => {
  const muted = join(dir, "muted.mp4");
  ffmpeg(["-i", movie, "-c:v", "copy", "-af", "volume=0", "-c:a", "aac", "-threads:a", "1", muted]);
  for (const s of inspect(muted, "240,100,8,8", inset, false)) {
    assert.equal(s.screen.status, "missing");
    assert.equal(s.audio.status, "missing");
    assert.equal(s.audioMinusScreenMs, null);
    assert.equal(s.cameraMinusScreenMs, null);
  }
});
