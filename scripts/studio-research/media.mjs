import { spawnSync } from "node:child_process";
import { fps, frameMs, height, pgm, width } from "./fixture.mjs";

const border = 4;
const deviceWidth = height + 2 * border;
const deviceHeight = width + 2 * border;

// A synthetic remote display switches between portrait and a rotated buffer.
// Normalize to a stable portrait take and add a frame outside the capture.
export function shell(pixels, orientation) {
  if (![0, 90].includes(orientation) || pixels.length !== width * height) throw Error("unsupported_display");
  const out = Buffer.alloc(deviceWidth * deviceHeight, 42);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < height; x++) {
      const source = orientation === 0 ? y * height + x : (height - 1 - x) * width + y;
      out[(y + border) * deviceWidth + border + x] = pixels[source];
    }
  }
  return out;
}

function deviceStream() {
  const frames = [];
  let authorized = false;
  return {
    frames,
    permit(operator, protectedTarget) {
      authorized = operator === "local-operator" && protectedTarget === false;
      return authorized;
    },
    push(index, pixels, orientation) {
      if (!authorized) return "denied";
      if (index !== frames.length) return index < frames.length ? "duplicate" : "gap";
      frames.push(shell(pixels, orientation));
      return "accepted";
    },
  };
}

export function evaluateDevice(save) {
  const stream = deviceStream();
  const audit = [];
  const raw = Buffer.alloc(width * height);
  audit.push(stream.push(0, raw, 0));
  stream.permit("agent", false);
  audit.push(stream.push(0, raw, 0));
  stream.permit("local-operator", true);
  audit.push(stream.push(0, raw, 0));
  stream.permit("local-operator", false);
  let mismatch = 0;
  for (let i = 0; i < fps; i++) {
    const portrait = Buffer.alloc(width * height, 224);
    for (let row = 0; row < width; row++) {
      const start = row * height;
      if (row < 15) portrait.fill(64, start, start + height);
      if (row >= 36 && row < 46) portrait.fill(110, start + 7, start + 61);
      if (row >= 60 + i && row < 72 + i) portrait.fill(32, start + 8, start + 82);
    }
    const angle = i < 15 ? 0 : 90;
    if (angle === 90) {
      for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) raw[row * width + col] = portrait[col * height + height - 1 - row];
      }
    }
    if (i === 15) {
      stream.permit(null, false);
      audit.push(stream.push(i, raw, angle));
      stream.permit("local-operator", false);
      audit.push(stream.push(i + 1, raw, angle));
      audit.push(stream.push(i - 1, raw, angle));
    }
    if (stream.push(i, angle ? raw : portrait, angle) !== "accepted") throw Error("capture_interrupted");
    const output = stream.frames[i];
    for (let y = 0; y < width; y++) {
      const offset = (y + border) * deviceWidth + border;
      for (let x = 0; x < height; x++) if (output[offset + x] !== portrait[y * height + x]) mismatch++;
    }
  }
  save("portrait.pgm", pgm(stream.frames[15], deviceWidth, deviceHeight));
  const media = Buffer.concat(stream.frames);
  return {
    media,
    report: {
      mode: "synthetic_display",
      audit,
      size: [deviceWidth, deviceHeight],
      frames: stream.frames.length,
      bytes: media.length,
      mismatchedPixels: mismatch,
      interruptedAtMs: frameMs(15),
      recoveredMs: frameMs(stream.frames.length),
    },
  };
}

// One second of moving legal-range 10-bit ramps and chroma bars, planar 4:2:2.
// Generate the code values directly, avoiding any implicit RGB conversion.
export function chart() {
  const plane = width * height;
  const data = Buffer.alloc(4 * plane * fps);
  let seed = 73;
  for (let i = 0; i < fps; i++) {
    for (let y = 0; y < height; y++) {
      const start = i * plane * 2;
      for (let x = 0; x < width; x++) {
        // Use an additional textured strip to expose quantization on fine detail.
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const value = 64 + (y < 24 ? seed % 877 : Math.round((876 * ((x + i) % width)) / (width - 1)));
        data.writeUInt16LE(value, 2 * (start + y * width + x));
      }
      for (let x = 0; x < width / 2; x++) {
        const offset = start + plane + (y * width) / 2 + x;
        const chroma = [64, 288, 512, 736, 960][Math.floor(x / 16)];
        data.writeUInt16LE(chroma, 2 * offset);
        data.writeUInt16LE(1024 - chroma, 2 * (offset + plane / 2));
      }
    }
  }
  return data;
}

export function measurePixels(input, decoded) {
  if (decoded.length !== input.length) throw Error("truncated");
  let sum = 0;
  let max = 0;
  for (let i = 0; i < input.length; i += 2) {
    const delta = Math.abs(decoded.readUInt16LE(i) - input.readUInt16LE(i));
    sum += delta;
    max = Math.max(max, delta);
  }
  return { max, mean: sum / (input.length / 2) };
}

function command(program, args, input) {
  const result = spawnSync(program, args, {
    input,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LC_ALL: "C" },
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
    killSignal: "SIGKILL",
  });
  if (result.error || result.status !== 0) throw Error(result.error?.code ?? "codec_failed");
  return result.stdout;
}

function ffmpeg(args, input) {
  const flags = ["-v", "error", "-nostdin", "-xerror", "-filter_threads", "1", "-protocol_whitelist", "pipe"];
  return command("ffmpeg", [...flags, "-threads", "1", ...args, "-threads", "1", "pipe:1"], input);
}

export function verifyTags(info) {
  return (
    info.pix_fmt === "yuv422p10le" &&
    info.color_space === "bt709" &&
    info.color_transfer === "bt709" &&
    info.color_primaries === "bt709" &&
    info.color_range === "tv"
  );
}

function roundTrip(input, codec, expected, muxer, options, phone = false) {
  const w = phone ? deviceWidth : width;
  const h = phone ? deviceHeight : height;
  const inputFormat = phone ? "gray" : "yuv422p10le";
  const color = phone
    ? []
    : ["-color_range", "tv", "-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709"];
  const start = performance.now();
  const raw = ["-f", "rawvideo", "-pix_fmt", inputFormat, "-s", `${w}x${h}`, "-framerate", String(fps)];
  const encoding = ["-an", "-c:v", codec, ...options, ...color, "-f", muxer];
  const encoded = ffmpeg([...raw, ...color, "-i", "pipe:0", ...encoding], input);
  const encodeMs = performance.now() - start;
  const tags = "color_range,color_space,color_transfer,color_primaries";
  const entries = `stream=codec_name,profile,width,height,nb_read_frames,pix_fmt,${tags}`;
  const probe = ["-v", "error", "-protocol_whitelist", "pipe", "-threads", "1", "-count_frames", "-show_entries"];
  const metadata = command("ffprobe", [...probe, entries, "-of", "json", "-i", "pipe:0"], encoded);
  const [info] = JSON.parse(metadata).streams;
  if (info?.codec_name !== expected || info.width !== w || info.height !== h || Number(info.nb_read_frames) !== fps) {
    throw Error("stream_mismatch");
  }
  const decoded = ffmpeg(["-i", "pipe:0", "-pix_fmt", inputFormat, "-f", "rawvideo"], encoded);
  if (decoded.length !== input.length) throw Error("truncated");
  let truncated = "accepted";
  try {
    const broken = encoded.subarray(0, Math.floor(encoded.length / 2));
    const partial = ffmpeg(["-i", "pipe:0", "-pix_fmt", inputFormat, "-f", "rawvideo"], broken);
    if (partial.length !== input.length) truncated = "size_mismatch";
  } catch {
    truncated = "decode_failed";
  }
  const pixels = phone ? null : measurePixels(input, decoded);
  return {
    status: phone || verifyTags(info) ? "decoded" : "color_unverified",
    bytes: encoded.length,
    encodeMs,
    truncated,
    info,
    pixels,
  };
}

export function evaluateCodecs(portrait) {
  const input = chart();
  const fragmented = ["-movflags", "+empty_moov+frag_keyframe+write_colr"];
  const h264 = ["-pix_fmt", "yuv420p", "-crf", "18", ...fragmented];
  const report = { rawChartBytes: input.length };
  for (const tool of ["ffmpeg", "ffprobe"]) {
    try {
      report[tool] = command(tool, ["-version"]).toString().split(" ")[2];
    } catch {
      report[tool] = "unavailable";
    }
  }
  for (const [codec, run] of [
    ["libx264", () => roundTrip(portrait, "libx264", "h264", "mp4", h264, true)],
    ["prores_ks", () => roundTrip(input, "prores_ks", "prores", "mov", ["-profile:v", "3", ...fragmented])],
    ["ffv1", () => roundTrip(input, "ffv1", "ffv1", "matroska", ["-level", "3"])],
  ]) {
    try {
      report[codec] = run();
    } catch (error) {
      report[codec] = { status: "unavailable_or_failed", reason: error.message };
    }
  }
  return report;
}
