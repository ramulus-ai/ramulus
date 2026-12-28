// F5 synthetic calibration loop and timing measurements on the final composite.
// node scripts/studio-recording-fixture.mjs generate <new.mp4>
// node scripts/studio-recording-fixture.mjs inspect <file> <screen x,y,w,h> <camera x,y,w,h|-> <start,middle,end seconds>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const run = (command, args) =>
  execFileSync(command, ["-v", "error", ...args], { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
const ffmpeg = (args) => run("ffmpeg", ["-nostdin", "-n", "-xerror", "-filter_threads", "1", "-threads", "2", ...args]);
const local = ["-protocol_whitelist", "file"];
const limitMs = 80;

function generate(file) {
  const targets = [
    [96, 96],
    [1824, 96],
    [96, 984],
    [1824, 984],
  ];
  const filters = [];
  for (const [x, y] of targets) {
    filters.push(
      `drawbox=${x - 40}:${y - 40}:80:80:0x87d6b1:4`,
      `drawbox=${x - 26}:${y - 2}:52:4:white:fill`,
      `drawbox=${x - 2}:${y - 26}:4:52:white:fill`,
    );
  }
  // Nine bits, most significant first, encode frames 0..359 without fonts.
  for (let bit = 8; bit >= 0; bit--) {
    const x = 1192 - bit * 64;
    filters.push(
      `drawbox=${x}:732:48:48:0x87d6b1:2`,
      `drawbox=${x}:732:48:48:0x87d6b1:fill:enable='bitand(n,${2 ** bit})'`,
    );
  }
  filters.push(
    "drawbox=852:432:216:216:0x87d6b1:4",
    "drawbox=864:444:192:192:white:fill:enable='between(mod(n,120),30,35)'",
  );
  const color = "color=c=0x172b27:s=1920x1080:r=30:d=12";
  const beep = "aevalsrc='0.05*sin(2*PI*1000*t)*between(mod(n,192000),48000,57599)':s=48000:d=12";
  const sources = ["-f", "lavfi", "-i", color, "-f", "lavfi", "-i", beep];
  const video = ["-c:v", "libx264", "-preset", "veryfast", "-threads:v", "2", "-g", "30", "-pix_fmt", "yuv420p"];
  const audio = ["-c:a", "aac", "-b:a", "96k", "-threads:a", "1"];
  ffmpeg([...sources, "-vf", filters.join(","), ...video, ...audio, "-movflags", "+faststart", "-f", "mp4", file]);
  return { file, targets, screen: "912,492,96,96", seconds: [1, 5, 9], pulseMs: 200, toneHz: 1000 };
}

function rectangle(value, { width, height }) {
  assert.match(value, /^\d+,\d+,\d+,\d+$/, "Expected x,y,width,height in output pixels");
  const [x, y, w, h] = value.split(",").map(Number);
  assert.ok(w > 0 && h > 0 && x + w <= width && y + h <= height, "Rectangle outside frame");
  return { x, y, w, h };
}

// Keep presentation timestamps on the zero-based movie clock. In particular,
// the first frame after a fractional seek can be almost a full frame late.
function brightness(input, { x, y, w, h }) {
  const filter = `crop=${w}:${h}:${x}:${y}:exact=1,settb=AVTB,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`;
  const data = ffmpeg([...input, "-map", "0:v:0", "-vf", filter, "-f", "null", "-"]).toString();
  return Array.from(data.matchAll(/pts:\s*(-?\d+).*\r?\nlavfi\.signalstats\.YAVG=([\d.]+)/g), ([, pts, level]) => [
    Number(pts) / 1000,
    Number(level),
  ]);
}

function tone(input, start) {
  // Rebase by time before resampling. first_pts uses input-rate samples.
  const filter = `asetpts=PTS-${start}/1000/TB,aresample=48000:async=1:first_pts=0`;
  const pcm = ffmpeg([...input, "-map", "0:a:0", "-af", filter, "-ac", "1", "-f", "f32le", "-"]);
  // Sliding 10 ms projection at 1 kHz, sampled every millisecond at its midpoint.
  const points = [];
  let re = 0;
  let im = 0;
  for (let i = 0; i < pcm.length / 4; i++) {
    const delta = pcm.readFloatLE(i * 4) - (i >= 480 ? pcm.readFloatLE((i - 480) * 4) : 0);
    const angle = (2 * Math.PI * (i % 48)) / 48;
    re += delta * Math.cos(angle);
    im += delta * Math.sin(angle);
    // Sample at half-millisecond boundaries to round the crossing to the nearest ms.
    if (i >= 479 && (i + 1) % 48 === 24) points.push([start + Math.floor((i + 1) / 48) - 5, Math.hypot(re, im) / 240]);
  }
  return points;
}

const ms = (value) => Math.round(value * 1000) / 1000;

function pulse(points, minContrast, expected) {
  const levels = points.map(([, level]) => level).sort((a, b) => a - b);
  const base = levels[Math.floor(levels.length / 2)];
  const peak = levels.at(-1);
  if (!levels.length || peak - base < minContrast) return { status: "missing" };
  const high = points.map(([, level]) => level >= (base + peak) / 2);
  const rises = high.flatMap((on, i) => (on && !high[i - 1] ? [i] : []));
  if (rises.length !== 1 || high[0] || high.at(-1)) return { status: "ambiguous" };
  const [rise] = rises;
  const fall = high.lastIndexOf(true) + 1;
  // A gap across the edge can conceal a delay larger than the sync budget.
  if (points[rise][0] - points[rise - 1][0] > limitMs) return { status: "ambiguous" };
  const durationMs = ms(points[fall][0] - points[rise][0]);
  if (durationMs < 100 || durationMs > 320) return { status: "ambiguous", durationMs };
  const atMs = points[rise][0];
  return { status: "detected", atMs, offsetMs: ms(atMs - expected), durationMs };
}

function inspect(file, screenBox, cameraBox, times) {
  const entries = ["-show_entries", "stream=codec_type,width,height", "-of", "json"];
  const { streams } = JSON.parse(run("ffprobe", [...local, "-threads", "1", ...entries, file]));
  const videos = streams.filter((s) => s.codec_type === "video");
  const audios = streams.filter((s) => s.codec_type === "audio");
  assert.equal(videos.length, 1, "Expected one composited video track");
  const screen = rectangle(screenBox, videos[0]);
  const camera = cameraBox === "-" ? null : rectangle(cameraBox, videos[0]);
  if (camera) {
    assert.ok(
      screen.x + screen.w <= camera.x ||
        camera.x + camera.w <= screen.x ||
        screen.y + screen.h <= camera.y ||
        camera.y + camera.h <= screen.y,
      "Screen and camera rectangles must be separate",
    );
  }
  assert.match(times, /^\d+(?:\.\d+)?(?:,\d+(?:\.\d+)?){2}$/, "Expected three pulse times in seconds");
  const anchors = times.split(",").map((t) => ms(Number(t) * 1000));
  assert.ok(
    anchors.every((t, i) => Number.isFinite(t) && (!i || t - anchors[i - 1] >= 2000)),
    "Supply three distinct pulse times in seconds, at least two seconds apart",
  );
  const samples = anchors.map((expectedMs) => {
    const start = Math.max(0, Math.round(expectedMs) - 1000);
    const duration = (Math.round(expectedMs) + 1000 - start) / 1000;
    const seek = ["-copyts", "-start_at_zero", "-ss", String(start / 1000), "-t", String(duration)];
    const input = [...seek, ...local, "-i", file];
    const flash = (box) => pulse(brightness(input, box), 32, expectedMs);
    const picture = flash(screen);
    const inset = camera ? flash(camera) : { status: "not_provided" };
    const audio =
      audios.length === 1
        ? pulse(tone(input, start), 0.001, expectedMs)
        : { status: audios.length ? "ambiguous" : "missing" };
    const offset = (signal) => (signal.atMs != null && picture.atMs != null ? ms(signal.atMs - picture.atMs) : null);
    const audioMinusScreenMs = offset(audio);
    const cameraMinusScreenMs = offset(inset);
    const over80ms = [];
    if (audioMinusScreenMs !== null && Math.abs(audioMinusScreenMs) > limitMs) over80ms.push("audio");
    if (cameraMinusScreenMs !== null && Math.abs(cameraMinusScreenMs) > limitMs) over80ms.push("camera");
    const passed = audioMinusScreenMs !== null && cameraMinusScreenMs !== null && !over80ms.length;
    return {
      expectedMs,
      screen: picture,
      audio,
      camera: inset,
      audioMinusScreenMs,
      cameraMinusScreenMs,
      over80ms,
      passed,
    };
  });
  return { file, screenBox, cameraBox, limitMs, samples, passed: samples.every((s) => s.passed) };
}

const [action, dest, screen, camera, ...times] = process.argv.slice(2);
if (action === "generate" && dest && !screen) console.log(JSON.stringify(generate(resolve(dest)), null, 2));
else if (action === "inspect" && dest && screen && camera && times.length) {
  const report = inspect(resolve(dest), screen, camera, times.join(","));
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
} else
  throw Error(
    "Use generate <new.mp4> or inspect <file> <screen x,y,w,h> <camera x,y,w,h|-> <start,middle,end seconds>",
  );
