// Local synthetic inputs and an independent ffprobe/PCM oracle for Video Studio.
// node scripts/studio-fixtures.mjs generate <new-directory>
// node scripts/studio-fixtures.mjs inspect <file> [F1|A01|A03|A04|A06|A12]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [action, dest, check] = process.argv.slice(2);
const clicks = [
  [500, 0.2, 0.1],
  [2400, 0.75, 0.65],
  [2650, 0.76, 0.65],
  [4800, 0.3, 0.8],
].map(([ms, x, y]) => ({ kind: "down", ms, x, y }));
const groups = [
  [50, 1800],
  [1950, 3950],
  [4350, 6000],
];
const run = (command, args, input) =>
  execFileSync(command, ["-v", "error", ...args], { input, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
const ffmpeg = (args, input) => run("ffmpeg", ["-xerror", "-nostdin", "-n", "-filter_threads", "2", ...args], input);

// Three authored screen states using a small bitmap alphabet keep results
// independent of the installed fonts, drawtext and external image libraries.
function garden(step) {
  const pixels = Buffer.alloc(1280 * 720 * 3);
  function box(x, y, w, h, color) {
    const rgb = Buffer.from(color, "hex");
    for (let i = y; i < y + h; i++) {
      const start = (1280 * i + x) * 3;
      pixels.fill(rgb, start, start + w * 3);
    }
  }
  const letters = {
    A: "25755",
    B: "65656",
    C: "34443",
    D: "65556",
    E: "74647",
    G: "34753",
    I: "72227",
    J: "71152",
    M: "57755",
    N: "57775",
    O: "25552",
    P: "65644",
    R: "65655",
    S: "34216",
    T: "72222",
    U: "55557",
    W: "55775",
  };
  function label(text, x, y, unit, color) {
    for (const ch of text) {
      if (ch !== " ") {
        for (const [row, bits] of [...letters[ch]].entries()) {
          for (let col = 0; col < 3; col++)
            if (Number(bits) & (4 >> col)) box(x + unit * col, y + unit * row, unit, unit, color);
        }
      }
      x += unit * 4;
    }
  }
  box(0, 0, 1280, 720, "f2f5ef");
  box(0, 0, 1280, 128, "dce8dd");
  label("GARDEN", 28, 52, 7, "264734");
  box(222, 38, 296, 68, "23563d");
  label("NEW PROJECT", 238, 56, 6, "ffffff");
  for (let i = 0; i < 4; i++) {
    box(88, 184 + i * 116, 1104, 94, "ffffff");
    box(112, 205 + i * 116, 52, 52, "a3cf9d");
    box(214, 220 + i * 116, 275 + i * 47, 18, "cbd6cc");
  }
  if (step > 0) {
    box(384, 151, 660, 387, "adc2b7");
    box(378, 145, 660, 387, "ffffff");
    label("NEW PROJECT", 413, 182, 8, "264734");
    label("NAME", 413, 320, 5, "264734");
    box(506, 299, 510, 80, "266649");
    box(510, 303, 502, 72, "f3f8f4");
    if (step === 2) label("NIMBUS", 536, 318, 8, "264734");
    box(846, 436, 164, 64, "23563d");
    label("CREATE", 857, 453, 6, "ffffff");
  }
  return pixels;
}

function generate(dir) {
  mkdirSync(dir, { mode: 0o700 });
  const screen = join(dir, "F1.mp4");
  const marked = join(dir, "F1-marked.mp4");
  const video = ["-threads", "2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "15", "-pix_fmt", "yuv420p"];
  ffmpeg(
    [
      "-f",
      "rawvideo",
      "-pixel_format",
      "rgb24",
      "-video_size",
      "1280x720",
      "-framerate",
      "1/2",
      "-i",
      "pipe:0",
      "-vf",
      "fps=30",
      ...video,
      screen,
      "-vf",
      "fps=30,drawbox=x=916:y=308:w=56:h=56:color=magenta:t=fill:enable='gte(n,60)',drawbox=x=916:y=308:w=56:h=56:color=lime:t=fill:enable='gte(n,60)*mod(n,2)'",
      ...video,
      marked,
    ],
    Buffer.concat([0, 1, 2].map(garden)),
  );
  writeFileSync(join(dir, "F2.ndjson"), `${clicks.map((click) => JSON.stringify(click)).join("\n")}\n`);
  const readings = {};
  for (const path of [screen, marked]) {
    const measured = inspect(path);
    verify("F1", measured);
    readings[path === screen ? "F1" : "F1-marked"] = measured;
  }
  for (const [track, frequency] of [
    ["mic", 500],
    ["system", 1200],
  ]) {
    const file = join(dir, `F3-${track}.wav`);
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:sample_rate=48000:duration=6`,
      "-c:a",
      "pcm_s16le",
      file,
    ]);
    const value = inspect(file);
    assert.equal(value.durationMs, 6000);
    assert.equal(value.sampleRate, 48000);
    assert.ok(Math.abs(value.amplitudes[frequency] - 0.125) < 0.001);
    readings[track] = value;
  }
  const manifest = {
    version: 1,
    readings,
    marker: { x: 916, y: 308, width: 56, height: 56, startFrame: 60, endFrameExclusive: 180 },
    clicks,
    expectedZoomRangesMs: groups,
    baseline: {
      revision: "6c95f7df",
      A01: "Preview mixed at unity. Target the measured -12.4 dB mix in both paths.",
      A03: "GIF used the intermediate MP4 review. Inspect the final 72 delays and 800 by 450 canvas.",
      A06: "Only one zoom fit a clip. Expect two independent 2x zooms on one clip.",
      A12: "Only the middle group survived. Expect three suggestions.",
    },
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function tones(file) {
  const pcm = ffmpeg([
    "-ss",
    "1",
    "-i",
    file,
    "-t",
    "3",
    "-map",
    "0:a:0",
    "-af",
    "pan=mono|c0=c0",
    "-ar",
    "48000",
    "-f",
    "f32le",
    "-",
  ]);
  const n = pcm.length / 4;
  const amplitude = (hz) => {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const angle = (2 * Math.PI * hz * i) / 48000;
      const sample = pcm.readFloatLE(4 * i);
      re += sample * Math.cos(angle);
      im += sample * Math.sin(angle);
    }
    return (2 * Math.hypot(re, im)) / n;
  };
  const mic = amplitude(500);
  const system = amplitude(1200);
  return { samples: n, amplitudes: { 500: mic, 1200: system }, relativeDb: 20 * Math.log10(system / mic) };
}

function inspect(file) {
  const { streams, format } = JSON.parse(
    run("ffprobe", [
      "-count_frames",
      "-show_entries",
      "stream=codec_type,codec_name,nb_read_frames,width,height,sample_rate:format=duration",
      "-of",
      "json",
      file,
    ]).toString(),
  );
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const frames = Number(video?.nb_read_frames ?? 0);
  let durationMs = Math.round(Number(format.duration) * 1000);
  let delays;
  let loop;
  if (video?.codec_name === "gif") {
    const header = Buffer.alloc(1024);
    const handle = openSync(file, "r");
    try {
      readSync(handle, header);
    } finally {
      closeSync(handle);
    }
    loop = header.includes(Buffer.from("NETSCAPE2.0\x03\x01\x00\x00\x00", "binary"));
    const packets = JSON.parse(
      run("ffprobe", [
        "-min_delay",
        "0",
        "-show_packets",
        "-show_entries",
        "packet=duration_time",
        "-of",
        "json",
        file,
      ]).toString(),
    );
    delays = packets.packets.map((packet) => Math.round(Number(packet.duration_time) * 1000));
    durationMs = delays.reduce((a, b) => a + b, 0);
    assert.equal(delays.length, frames);
  }
  return {
    video: video?.codec_name,
    audio: audio?.codec_name ?? null,
    width: video?.width,
    height: video?.height,
    bytes: statSync(file).size,
    frames,
    durationMs,
    fps: (1000 * frames) / durationMs,
    loop,
    delays,
    ...(audio ? { sampleRate: Number(audio.sample_rate), ...(durationMs >= 4000 ? tones(file) : {}) } : {}),
  };
}

function verify(name, value) {
  if (name === "A01") {
    assert.equal(value.samples, 3 * 48000);
    assert.ok(Math.abs(value.relativeDb + 12.4) <= 0.5, `Measured ${value.relativeDb} dB`);
  } else if (name === "A06" || name === "A12") {
    const timeline = value.timeline ?? value;
    assert.equal(timeline.clips.length, 1);
    const zooms = timeline.effects.filter((effect) => effect.kind === "zoom");
    assert.equal(zooms.length, name === "A06" ? 2 : 3);
    assert.ok(zooms.every((zoom) => zoom.scale === (name === "A06" ? 2 : 1.45)));
    if (name === "A12")
      assert.deepEqual(
        zooms.map(({ parts }) => [parts[0].fromMs, parts[0].toMs]),
        groups,
      );
  } else {
    const expected = {
      F1: ["h264", null, 1280, 720, 180, 30],
      A03: ["gif", null, 800, 450, 72, 12],
      A04: ["h264", "aac", 1920, 1080, 180, 30],
    }[name];
    assert.ok(expected, "Unknown inspection profile");
    assert.deepEqual([value.video, value.audio, value.width, value.height, value.frames, value.fps], expected);
    assert.equal(value.durationMs, 6000);
    if (name === "A03") {
      assert.equal(value.loop, true);
      let elapsed = 0;
      for (const [i, delay] of value.delays.entries()) {
        elapsed += delay;
        assert.equal(elapsed, Math.round(((i + 1) * 100) / 12) * 10);
      }
    }
  }
}

if (!dest || !["generate", "inspect"].includes(action))
  throw Error("Use generate <new-directory> or inspect <file> [F1|A01|A03|A04|A06|A12]");
const path = resolve(dest);
if (action === "generate") console.log(JSON.stringify(generate(path), null, 2));
else {
  const timeline = check === "A06" || check === "A12";
  const value = timeline ? JSON.parse(readFileSync(path, "utf8")) : inspect(path);
  if (check) verify(check, value);
  console.log(JSON.stringify(timeline ? { check, passed: true } : value, null, 2));
}
